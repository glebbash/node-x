//! Installing a script's pins into a hidden project in the cache, with the
//! npm that belongs to the chosen node (so ~/.npmrc, auth and lockfiles behave
//! the way npm always does).

use crate::node::{npm_cli, NodeInstall};
use crate::paths;
use crate::script::Pin;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const READY: &str = ".node-x-ok";

fn package_json(name: &str, deps: &[(String, String)]) -> String {
    let mut map = serde_json::Map::new();
    for (n, s) in deps {
        map.insert(n.clone(), serde_json::Value::String(s.clone()));
    }
    serde_json::to_string_pretty(&serde_json::json!({
        "name": name,
        "private": true,
        "description": "Managed by node-x. Safe to delete.",
        "dependencies": map,
    }))
    .unwrap()
        + "\n"
}

fn npm_install(node: &NodeInstall, dir: &Path) -> Result<(), String> {
    let cli = npm_cli(node).ok_or_else(|| {
        format!(
            "couldn't find the npm that comes with {} (Node {})",
            node.bin.display(),
            node.version
        )
    })?;
    let status = Command::new(&node.bin)
        .arg(&cli)
        .args(["install", "--no-audit", "--no-fund", "--loglevel=error"])
        .current_dir(dir)
        .env("npm_config_update_notifier", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::from(io::stderr()))
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| format!("running npm: {e}"))?;
    if !status.success() {
        return Err(format!("npm install failed ({status})"));
    }
    Ok(())
}

/// Makes sure `<cache>/deps/<hash>` has the pins installed. Returns that dir.
pub fn ensure(
    pins: &[Pin],
    hash: &str,
    node: &NodeInstall,
    force: bool,
) -> Result<PathBuf, String> {
    let dest = paths::deps_dir(hash);
    if !force && dest.join(READY).is_file() {
        return Ok(dest);
    }
    let parent = dest.parent().unwrap();
    fs::create_dir_all(parent).map_err(|e| format!("creating {}: {e}", parent.display()))?;
    let tmp = parent.join(format!(".tmp-{hash}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;

    let list: Vec<String> = pins
        .iter()
        .map(|p| format!("{}@{}", p.name, p.spec))
        .collect();
    eprintln!(
        "node-x: installing {} (Node {})",
        list.join(", "),
        node.version
    );
    let deps: Vec<(String, String)> = pins
        .iter()
        .map(|p| (p.name.clone(), p.spec.clone()))
        .collect();
    fs::write(tmp.join("package.json"), package_json("node-x-deps", &deps))
        .map_err(|e| e.to_string())?;
    if let Err(e) = npm_install(node, &tmp) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    fs::write(tmp.join(READY), list.join("\n") + "\n").map_err(|e| e.to_string())?;

    if force && dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| format!("removing old {}: {e}", dest.display()))?;
    }
    match fs::rename(&tmp, &dest) {
        Ok(()) => Ok(dest),
        Err(_) if dest.join(READY).is_file() => {
            // Another node-x got there first, use theirs.
            let _ = fs::remove_dir_all(&tmp);
            Ok(dest)
        }
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp);
            Err(format!("moving deps into {}: {e}", dest.display()))
        }
    }
}

fn has_bundled_types(pkg_dir: &Path) -> bool {
    if pkg_dir.join("index.d.ts").is_file() {
        return true;
    }
    let Ok(text) = fs::read_to_string(pkg_dir.join("package.json")) else {
        return false;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    json.get("types").is_some()
        || json.get("typings").is_some()
        || json
            .get("exports")
            .is_some_and(|e| e.to_string().contains("\"types\""))
}

fn installed_major(pkg_dir: &Path) -> Option<u64> {
    let text = fs::read_to_string(pkg_dir.join("package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    crate::node::parse_version(json["version"].as_str()?).map(|v| v.major)
}

fn types_name(pkg: &str) -> String {
    match pkg.strip_prefix('@').and_then(|s| s.split_once('/')) {
        Some((scope, name)) => format!("@types/{scope}__{name}"),
        None => format!("@types/{pkg}"),
    }
}

fn npm_has(node: &NodeInstall, spec: &str) -> bool {
    let Some(cli) = npm_cli(node) else {
        return false;
    };
    Command::new(&node.bin)
        .arg(cli)
        .args(["view", spec, "version", "--loglevel=error"])
        .env("npm_config_update_notifier", "false")
        .stdin(Stdio::null())
        .output()
        .map(|o| o.status.success() && !o.stdout.trim_ascii().is_empty())
        .unwrap_or(false)
}

/// Editor-only extras for `node-x cache`: @types/node for the chosen Node,
/// and @types/<pkg> for pins that don't ship their own types. Goes into
/// `<deps>/types`, which the TypeScript plugin reads.
pub fn ensure_types(
    deps_dir: &Path,
    pins: &[Pin],
    node: &NodeInstall,
    force: bool,
) -> Result<(), String> {
    let dir = deps_dir.join("types");
    if !force && dir.join(READY).is_file() {
        return Ok(());
    }
    let mut deps = vec![(
        "@types/node".to_string(),
        format!("^{}", node.version.major),
    )];
    for p in pins {
        if p.name.starts_with("@types/") {
            continue;
        }
        let pkg_dir = deps_dir.join("node_modules").join(&p.name);
        if has_bundled_types(&pkg_dir) {
            continue;
        }
        let tname = types_name(&p.name);
        if pins.iter().any(|q| q.name == tname) {
            continue;
        }
        let spec = installed_major(&pkg_dir)
            .map(|m| format!("^{m}"))
            .unwrap_or("*".into());
        if npm_has(node, &format!("{tname}@{spec}")) {
            deps.push((tname, spec));
        } else if spec != "*" && npm_has(node, &tname) {
            deps.push((tname, "*".into()));
        }
    }
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let list: Vec<String> = deps.iter().map(|(n, s)| format!("{n}@{s}")).collect();
    eprintln!("node-x: adding editor types {}", list.join(", "));
    fs::write(
        dir.join("package.json"),
        package_json("node-x-types", &deps),
    )
    .map_err(|e| e.to_string())?;
    npm_install(node, &dir)?;
    fs::write(dir.join(READY), list.join("\n") + "\n").map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn types_names() {
        assert_eq!(super::types_name("express"), "@types/express");
        assert_eq!(super::types_name("@babel/core"), "@types/babel__core");
    }
}
