//! `node-x check <file|dir>...`: typechecks node-x scripts with the settings
//! the editor uses. A folder is scanned for files with a node-x shebang.

use crate::typescript::{self, TsReq};
use crate::{install, node, script};
use std::collections::BTreeMap;
use std::fs;
use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

const CHECK: &str = include_str!("../js/check.cjs");
const PLUGIN: &str = include_str!("../tsdk/node_modules/node-x-ts-plugin/index.js");

const EXTS: &[&str] = &["ts", "mts", "cts", "js", "mjs", "cjs"];

fn has_node_x_shebang(p: &Path) -> bool {
    let Ok(mut f) = fs::File::open(p) else {
        return false;
    };
    let mut buf = [0u8; 512];
    let n = f.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    let first = head.lines().next().unwrap_or("");
    first.starts_with("#!") && script::is_node_x_line(first)
}

fn scan(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name();
        let name = name.to_string_lossy();
        let p = e.path();
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_dir() {
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            scan(&p, out);
        } else if kind.is_file()
            && p.extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| EXTS.contains(&x))
            && has_node_x_shebang(&p)
        {
            out.push(p);
        }
    }
}

pub fn cmd(args: &[String]) -> Result<ExitCode, String> {
    let mut cli = script::Shebang::default();
    let mut targets = vec![];
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--ts" | "--node" if i + 1 < args.len() => {
                i += 1;
                if a == "--ts" {
                    cli.ts = Some(args[i].clone());
                } else {
                    cli.node = Some(args[i].clone());
                }
            }
            a if a.starts_with("--ts=") => cli.ts = Some(a[5..].to_string()),
            a if a.starts_with("--node=") => cli.node = Some(a[7..].to_string()),
            a if a.starts_with('-') => return Err(format!("unknown flag {a} for check")),
            a => targets.push(PathBuf::from(a)),
        }
        i += 1;
    }
    if targets.is_empty() {
        targets.push(PathBuf::from("."));
    }
    let mut files = vec![];
    let mut skipped = 0;
    for t in &targets {
        if t.is_dir() {
            scan(t, &mut files);
        } else if t.is_file() {
            if has_node_x_shebang(t) {
                files.push(t.clone());
            } else {
                skipped += 1;
            }
        } else {
            return Err(format!("{} doesn't exist", t.display()));
        }
    }
    if skipped > 0 {
        eprintln!(
            "node-x: skipped {skipped} file{} without a node-x shebang",
            if skipped == 1 { "" } else { "s" }
        );
    }
    if files.is_empty() {
        return Err("no node-x scripts to check (they start with #!/usr/bin/env -S node-x)".into());
    }

    // TypeScript version -> scripts that use it.
    let mut groups: BTreeMap<String, (typescript::Ts, Vec<serde_json::Value>)> = BTreeMap::new();
    for f in &files {
        let source =
            fs::read_to_string(f).map_err(|e| format!("can't read {}: {e}", f.display()))?;
        let sb = script::parse_shebang(&source);
        let p = crate::prepare(f, &cli, false, false)?;
        let node_types = install::ensure_node_types(&p.node, p.node_range.as_deref(), false)?;
        if let Some(deps) = &p.deps {
            install::ensure_types(deps, &p.pins, &p.node, false)?;
        }
        let req = match cli.ts.as_ref().or(sb.ts.as_ref()) {
            Some(r) => Some(TsReq::parse(r)?),
            None => None,
        };
        let ts = typescript::ensure(req.as_ref(), &p.node)?;
        if !ts.has_js_api() {
            return Err(format!(
                "{}: TypeScript {} has no API node-x can check with yet (TypeScript 7 is the native compiler). Use --ts={} for now",
                f.display(),
                ts.version,
                typescript::PLUGIN_MAX_MAJOR
            ));
        }
        let abs = fs::canonicalize(f).unwrap_or_else(|_| f.clone());
        let entry = serde_json::json!({
            "file": abs,
            "depsDir": p.deps,
            "typesDir": p.deps.as_ref().map(|d| d.join("types")),
            "nodeTypes": node_types.join("node_modules").join("@types"),
        });
        groups
            .entry(ts.version.to_string())
            .or_insert_with(|| (ts, vec![]))
            .1
            .push(entry);
    }

    let runner = node::find(None)?;
    let dir = crate::runtime_dir("check", &[CHECK, PLUGIN])?;
    let (check_js, plugin_js) = (dir.join("check.cjs"), dir.join("plugin.cjs"));
    for (file, text) in [(&check_js, CHECK), (&plugin_js, PLUGIN)] {
        if !file.is_file() {
            fs::write(file, text).map_err(|e| format!("writing {}: {e}", file.display()))?;
        }
    }
    let color = std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none();
    let mut failed = false;
    for (ts, scripts) in groups.values() {
        let mut child = Command::new(&runner.bin)
            .arg(&check_js)
            .arg(&ts.dir)
            .arg(&plugin_js)
            .env("NODE_X_COLOR", if color { "1" } else { "0" })
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("couldn't start {}: {e}", runner.bin.display()))?;
        let input = serde_json::to_vec(scripts).unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&input)
            .map_err(|e| format!("talking to the checker: {e}"))?;
        let status = child.wait().map_err(|e| e.to_string())?;
        failed |= !status.success();
    }
    Ok(if failed {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    })
}
