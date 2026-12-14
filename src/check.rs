//! `node-x check <file|dir>...`: typechecks node-x scripts with the newest
//! TypeScript's own `tsc`. Each script gets a tsconfig in
//! `<cache>/check/<id>/` with the editor plugin's settings and a `paths`
//! entry per `npm:` import, pointing at the cached package. It's kept, and
//! rewritten only when it would change. A folder is scanned for files with a
//! node-x shebang. node-x scripts a script imports by path have their own
//! pins, so their `paths` entries go in too (keys carry the version, so two
//! scripts pinning different versions don't clash).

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

/// The `./` and `../` string literals in a script, like the pin scan: any
/// quoted string, not just import specifiers.
fn relative_literals(text: &str) -> Vec<&str> {
    let mut out = vec![];
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let q = b[i];
        i += 1;
        if !matches!(q, b'\'' | b'"' | b'`') || !text[i..].starts_with('.') {
            continue;
        }
        let rest = &text[i..];
        if !(rest.starts_with("./") || rest.starts_with("../")) {
            continue;
        }
        let Some(end) = rest.find([q as char, '\n']) else {
            break;
        };
        let lit = &rest[..end];
        if rest[end..].starts_with(q as char) && !lit.contains(['$', '\\']) {
            out.push(lit);
            i += end + 1;
        }
    }
    out
}

/// node-x scripts that `script` imports by path, directly or through plain
/// helper files. Dynamic imports count when the path is a plain string.
fn imported_scripts(script: &Path) -> Vec<PathBuf> {
    let mut seen = std::collections::BTreeSet::new();
    let mut todo = vec![script.to_path_buf()];
    let mut out = vec![];
    seen.insert(script.to_path_buf());
    while let Some(f) = todo.pop() {
        let Ok(text) = fs::read_to_string(&f) else {
            continue;
        };
        let dir = f.parent().unwrap_or(Path::new("."));
        for lit in relative_literals(&text) {
            let p = dir.join(lit);
            let Ok(p) = fs::canonicalize(&p) else {
                continue;
            };
            let p = PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"));
            let local = p.is_file()
                && p.extension()
                    .and_then(|x| x.to_str())
                    .is_some_and(|x| EXTS.contains(&x))
                && !p.components().any(|c| c.as_os_str() == "node_modules");
            if !local || !seen.insert(p.clone()) {
                continue;
            }
            if has_node_x_shebang(&p) {
                out.push(p.clone());
            }
            todo.push(p);
        }
    }
    out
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

/// `paths` entries for one package, keyed by the subpath after
/// `npm:name@version` ("" for the package itself). A `paths` target that's
/// a folder makes tsc read `types` and `main` but never `exports`, so for a
/// package with `exports` each entry point is mapped to its file, the way
/// Node and the editor see it. @types come first when there are some: the
/// package itself is JS only.
fn package_paths(pkg: &Path, types: Option<&PathBuf>) -> Vec<(String, Vec<String>)> {
    let exports = fs::read_to_string(pkg.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("exports").cloned());
    let mut out: Vec<(String, Vec<String>)> = vec![];
    let entries = match &exports {
        Some(e) => export_entries(e),
        None => vec![(".".into(), String::new()), ("./*".into(), "*".into())],
    };
    for (sub, target) in entries {
        let sub = sub.trim_start_matches('.').to_string();
        let mut targets = vec![];
        if let Some(t) = types {
            targets.push(if sub.is_empty() {
                slash(t)
            } else {
                format!("{}{sub}", slash(t))
            });
        }
        let target = target.trim_start_matches("./");
        // A JS entry point with its .d.ts next to it, like chalk 5's
        // `"exports": "./source/index.js"`: tsc would read the JS (allowJs)
        // and lose the types, so point it at the .d.ts first.
        if let Some(dts) = dts_beside(pkg, target) {
            targets.push(dts);
        }
        targets.push(if target.is_empty() {
            slash(pkg)
        } else {
            format!("{}/{target}", slash(pkg))
        });
        out.push((sub, targets));
    }
    out
}

/// `dir/x.d.ts` for `x.js` (and .mjs/.cjs), if it exists. Not for patterns.
fn dts_beside(pkg: &Path, target: &str) -> Option<String> {
    if target.contains('*') {
        return None;
    }
    let (stem, ext) = target.rsplit_once('.')?;
    let dts = match ext {
        "js" => "d.ts",
        "mjs" => "d.mts",
        "cjs" => "d.cts",
        _ => return None,
    };
    let rel = format!("{stem}.{dts}");
    pkg.join(&rel)
        .is_file()
        .then(|| format!("{}/{rel}", slash(pkg)))
}

/// The entry points in a package's `exports`, as (subpath, file) pairs like
/// (".", "./index.d.ts") or ("./*", "./lib/*.js"). Picks the condition a
/// type checker wants: types, then import, node, default.
fn export_entries(exports: &serde_json::Value) -> Vec<(String, String)> {
    let subpaths = exports
        .as_object()
        .is_some_and(|o| o.keys().any(|k| k.starts_with('.')));
    if !subpaths {
        return pick_target(exports)
            .map(|t| vec![(".".into(), t)])
            .unwrap_or_default();
    }
    let mut out = vec![];
    for (sub, value) in exports.as_object().into_iter().flatten() {
        if let Some(t) = pick_target(value) {
            out.push((sub.clone(), t));
        }
    }
    out
}

fn pick_target(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(a) => a.iter().find_map(pick_target),
        serde_json::Value::Object(o) => ["types", "import", "node", "default"]
            .iter()
            .find_map(|c| o.get(*c).and_then(pick_target)),
        _ => None,
    }
}

/// tsc wants forward slashes in tsconfig paths on every OS.
fn slash(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// The tsconfig for one script. Settings mirror the editor plugin
/// (tsdk/node_modules/node-x-ts-plugin), keep both in sync. `node_types` is
/// None for a `--web` script: browser types only, no Node.
fn tsconfig(
    script: &Path,
    preps: &[crate::Prepared],
    node_types: Option<&Path>,
) -> serde_json::Value {
    let mut paths_map = serde_json::Map::new();
    for p in preps {
        let Some(deps) = &p.deps else { continue };
        for pin in &p.pins {
            let pkg = deps.join("node_modules").join(&pin.name);
            let types = deps
                .join("types")
                .join("node_modules")
                .join(types_name(&pin.name));
            let key = format!("npm:{}@{}", pin.name, pin.spec);
            let types_dir = types.is_dir().then_some(&types);
            for (sub, targets) in package_paths(&pkg, types_dir) {
                paths_map.insert(format!("{key}{sub}"), targets.into());
            }
        }
    }
    // Anything else that isn't a path or a Node built-in would come from a
    // node_modules folder nearby, which node-x never loads. Built-ins still
    // resolve to Node's types.
    paths_map.insert("*".into(), vec!["./no-node-modules/*"].into());
    // The default libs have the DOM either way. A --web script just gets no
    // Node types, so `process` or `node:fs` is an error there.
    let (type_roots, types) = match node_types {
        Some(t) => (
            serde_json::json!([slash(&t.join("node_modules").join("@types"))]),
            serde_json::json!(["node"]),
        ),
        None => (serde_json::json!([]), serde_json::json!([])),
    };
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
            "typeRoots": type_roots,
            "types": types,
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
        let web = fs::read_to_string(f).is_ok_and(|s| script::parse_shebang(&s).web);
        let node_types = if web {
            None
        } else {
            Some(install::ensure_node_types(
                &p.node,
                p.node_range.as_deref(),
                false,
            )?)
        };
        let abs = fs::canonicalize(f).unwrap_or_else(|_| f.clone());
        let abs = PathBuf::from(abs.to_string_lossy().trim_start_matches(r"\\?\"));
        let mut preps = vec![p];
        for sub in imported_scripts(&abs) {
            preps.push(crate::prepare(
                &sub,
                &script::Shebang::default(),
                false,
                false,
            )?);
        }
        for p in &preps {
            if let Some(deps) = &p.deps {
                install::ensure_types(deps, &p.pins, &p.node, false)?;
            }
        }
        let config = write_tsconfig(&abs, &tsconfig(&abs, &preps, node_types.as_deref()))?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_relative_literals() {
        let text = "import a from './a.ts'\nawait import(\"../b/build.ts\")\nconst c = `./${x}.ts`\nconst d = 'x/./y'\nconst e = '.hidden'\n";
        assert_eq!(relative_literals(text), vec!["./a.ts", "../b/build.ts"]);
    }

    #[test]
    fn exports_only_package_maps_to_its_entry_file() {
        // chalk 6: no types or main, only exports.
        let e = json!({"types": "./source/index.d.ts", "default": "./source/index.js"});
        assert_eq!(
            export_entries(&e),
            vec![(".".to_string(), "./source/index.d.ts".to_string())]
        );
    }

    #[test]
    fn exports_subpaths_and_patterns() {
        let e = json!({
            ".": {"import": {"types": "./a.d.ts", "default": "./a.js"}, "require": "./a.cjs"},
            "./utils": "./lib/utils.js",
            "./features/*": ["./lib/features/*.js"],
            "./internal/*": null,
        });
        let mut got = export_entries(&e);
        got.sort();
        assert_eq!(
            got,
            vec![
                (".".to_string(), "./a.d.ts".to_string()),
                (
                    "./features/*".to_string(),
                    "./lib/features/*.js".to_string()
                ),
                ("./utils".to_string(), "./lib/utils.js".to_string()),
            ]
        );
    }

    #[test]
    fn package_paths_with_and_without_exports() {
        let dir = std::env::temp_dir().join(format!("node-x-check-test-{}", std::process::id()));
        let pkg = dir.join("pkg");
        fs::create_dir_all(&pkg).unwrap();
        fs::write(pkg.join("package.json"), r#"{"main": "index.js"}"#).unwrap();
        let p = slash(&pkg);
        assert_eq!(
            package_paths(&pkg, None),
            vec![
                (String::new(), vec![p.clone()]),
                ("/*".to_string(), vec![format!("{p}/*")]),
            ]
        );
        fs::write(pkg.join("package.json"), r#"{"exports": "./src/index.js"}"#).unwrap();
        let types = dir.join("types");
        assert_eq!(
            package_paths(&pkg, Some(&types)),
            vec![(
                String::new(),
                vec![slash(&types), format!("{p}/src/index.js")]
            )]
        );
        fs::remove_dir_all(&dir).unwrap();
    }
}
