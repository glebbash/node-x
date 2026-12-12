//! `node-x check <file|dir>...`: typechecks node-x scripts with the newest
//! TypeScript's own `tsc`. Each script gets a tsconfig in
//! `<cache>/check/<id>/` with the editor plugin's settings and a `paths`
//! entry per `npm:` import, pointing at the cached package. It's kept, and
//! rewritten only when it would change. A folder is scanned for files with a
//! node-x shebang.

use crate::{install, node, paths, script, typescript};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

const EXTS: &[&str] = &["ts", "mts", "cts", "js", "mjs", "cjs"];

fn has_node_x_shebang(p: &Path) -> bool {
    let Ok(mut f) = fs::File::open(p) else {
        return false;
    };
    let mut buf = [0u8; 512];
    let n = f.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    script::is_node_x_line(head.lines().next().unwrap_or(""))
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

fn types_name(pkg: &str) -> String {
    match pkg.strip_prefix('@').and_then(|s| s.split_once('/')) {
        Some((scope, name)) => format!("@types/{scope}__{name}"),
        None => format!("@types/{pkg}"),
    }
}

/// tsc wants forward slashes in tsconfig paths on every OS.
fn slash(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// The tsconfig for one script. Settings mirror the editor plugin
/// (tsdk/node_modules/node-x-ts-plugin), keep both in sync.
fn tsconfig(script: &Path, p: &crate::Prepared, node_types: &Path) -> serde_json::Value {
    let mut paths_map = serde_json::Map::new();
    if let Some(deps) = &p.deps {
        for pin in &p.pins {
            let pkg = deps.join("node_modules").join(&pin.name);
            let types = deps
                .join("types")
                .join("node_modules")
                .join(types_name(&pin.name));
            // @types first when there are some: the package itself is JS only.
            let mut dirs = vec![];
            if types.is_dir() {
                dirs.push(types);
            }
            dirs.push(pkg);
            let key = format!("npm:{}@{}", pin.name, pin.spec);
            paths_map.insert(
                key.clone(),
                dirs.iter().map(|d| slash(d)).collect::<Vec<_>>().into(),
            );
            paths_map.insert(
                format!("{key}/*"),
                dirs.iter()
                    .map(|d| format!("{}/*", slash(d)))
                    .collect::<Vec<_>>()
                    .into(),
            );
        }
    }
    // Anything else that isn't a path or a Node built-in would come from a
    // node_modules folder nearby, which node-x never loads. Built-ins still
    // resolve to Node's types.
    paths_map.insert("*".into(), vec!["./no-node-modules/*"].into());
    serde_json::json!({
        "//": "Written by node-x check. Safe to delete.",
        "compilerOptions": {
            "module": "esnext",
            "moduleResolution": "bundler",
            "target": "esnext",
            "moduleDetection": "force",
            "allowImportingTsExtensions": true,
            "allowJs": true,
            "noEmit": true,
            // What VS Code gives a loose file by default.
            "strict": false,
            "strictNullChecks": true,
            "strictFunctionTypes": true,
            "skipLibCheck": true,
            "erasableSyntaxOnly": true,
            "verbatimModuleSyntax": true,
            "typeRoots": [slash(&node_types.join("node_modules").join("@types"))],
            "types": ["node"],
            "paths": paths_map,
        },
        "files": [slash(script)],
    })
}

/// `<cache>/check/<id>/tsconfig.json`, written only if it changed.
fn write_tsconfig(script: &Path, config: &serde_json::Value) -> Result<PathBuf, String> {
    let id: String = Sha256::digest(script.to_string_lossy().as_bytes())
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect();
    let dir = paths::cache_root().join("check").join(id);
    let file = dir.join("tsconfig.json");
    let text = serde_json::to_string_pretty(config).unwrap() + "\n";
    if fs::read_to_string(&file).ok().as_deref() != Some(text.as_str()) {
        fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
        let tmp = dir.join(format!(".tsconfig.{}.tmp", std::process::id()));
        fs::write(&tmp, &text).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
        fs::rename(&tmp, &file).map_err(|e| format!("writing {}: {e}", file.display()))?;
    }
    Ok(file)
}

pub fn cmd(args: &[String]) -> Result<ExitCode, String> {
    let mut targets = vec![];
    for a in args {
        if a.starts_with('-') {
            return Err(format!("unknown flag {a} for check"));
        }
        targets.push(PathBuf::from(a));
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

    let mut configs = vec![];
    for f in &files {
        let p = crate::prepare(f, &script::Shebang::default(), false, false)?;
        let node_types = install::ensure_node_types(&p.node, p.node_range.as_deref(), false)?;
        if let Some(deps) = &p.deps {
            install::ensure_types(deps, &p.pins, &p.node, false)?;
        }
        let abs = fs::canonicalize(f).unwrap_or_else(|_| f.clone());
        let abs = PathBuf::from(abs.to_string_lossy().trim_start_matches(r"\\?\"));
        let config = write_tsconfig(&abs, &tsconfig(&abs, &p, &node_types))?;
        configs.push((f.clone(), config));
    }

    let runner = node::find(None)?;
    let ts = typescript::ensure(&runner)?;
    let pretty = std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none();
    let mut failed = vec![];
    for (script, config) in &configs {
        let status = Command::new(&runner.bin)
            .arg(ts.tsc())
            .arg("-p")
            .arg(config)
            .arg("--pretty")
            .arg(if pretty { "true" } else { "false" })
            .status()
            .map_err(|e| format!("couldn't start {}: {e}", runner.bin.display()))?;
        if !status.success() {
            failed.push(script.display().to_string());
        }
    }
    let n = files.len();
    let s = if n == 1 { "" } else { "s" };
    if failed.is_empty() {
        eprintln!(
            "node-x: {n} script{s} checked with TypeScript {}, no errors",
            ts.version
        );
        Ok(ExitCode::SUCCESS)
    } else {
        eprintln!(
            "node-x: {} of {n} script{s} had errors (TypeScript {}): {}",
            failed.len(),
            ts.version,
            failed.join(", ")
        );
        Ok(ExitCode::from(1))
    }
}
