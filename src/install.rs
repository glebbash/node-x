//! Installing a script's pins into a hidden project in the cache, with the
//! npm that belongs to the chosen node (so ~/.npmrc, auth and lockfiles behave
//! the way npm always does).

use crate::node::{npm_cli, path_for, NodeInstall};
use crate::paths;
use crate::script::Pin;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const READY: &str = ".node-x-ok";
/// Left in a deps dir that was installed with install scripts off. Lists the
/// packages whose scripts still have to run; the next run runs them.
const PENDING: &str = ".node-x-scripts";
/// Left in a deps dir whose install scripts ran, holding the Node major they
/// ran under. Native addons built there only load on that major, so a run on
/// another major gets its own `<hash>-node<major>` dir.
const ABI: &str = ".node-x-abi";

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

fn npm(node: &NodeInstall, dir: &Path, args: &[&str]) -> Result<(), String> {
    npm_to(node, dir, args, Stdio::from(io::stderr()))
}

fn npm_to(node: &NodeInstall, dir: &Path, args: &[&str], stdout: Stdio) -> Result<(), String> {
    let cli = npm_cli(node).ok_or_else(|| {
        format!(
            "couldn't find the npm that comes with {} (Node {})",
            node.bin.display(),
            node.version
        )
    })?;
    let out = Command::new(&node.bin)
        .arg(&cli)
        .args(args)
        .args(["--no-audit", "--no-fund", "--loglevel=error"])
        .current_dir(dir)
        .env("PATH", path_for(node))
        .env("npm_config_update_notifier", "false")
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("running npm: {e}"))?;
    let err = String::from_utf8_lossy(&out.stderr);
    if out.status.success() {
        eprint!("{err}");
        return Ok(());
    }
    if let Some(msg) = explain_npm_error(&err) {
        return Err(msg);
    }
    eprint!("{err}");
    Err(format!("npm {} failed ({})", args[0], out.status))
}

/// One line for the npm failures people actually hit, in place of npm's
/// own wall of text. None means show npm's output as is.
fn explain_npm_error(err: &str) -> Option<String> {
    let code = err
        .lines()
        .find_map(|l| l.strip_prefix("npm error code "))
        .map(str::trim)?;
    match code {
        "E404" => {
            // Older npm: "npm error 404  'slugifyy@1.6.6' is not in this registry."
            // Newer npm: "npm error 404  The requested resource 'slugifyy@1.6.6'
            // could not be found or you do not have permission to access it."
            let spec = err
                .lines()
                .find_map(|l| l.strip_prefix("npm error 404")?.split('\'').nth(1))?;
            let name = split_spec(spec).0;
            // Private scoped packages 404 too when npm isn't logged in.
            let private = if name.starts_with('@') {
                " If it's private, check your npm login or .npmrc."
            } else {
                ""
            };
            Some(format!(
                "there's no package called {name} on npm, is the name right? (\"npm:{spec}\"){private}"
            ))
        }
        "ETARGET" => {
            // npm error notarget No matching version found for slugify@9.9.9.
            let spec = err
                .lines()
                .find_map(|l| l.split("No matching version found for ").nth(1))?
                .trim_end_matches('.');
            let (name, version) = split_spec(spec);
            let mut msg = format!("{name} has no version {version}");
            if let Ok(v) = crate::versions::fetch(name) {
                if let Some(latest) = v.tags.get("latest") {
                    msg += &format!(", the latest is {latest}");
                }
            }
            msg += &format!(" (see `node-x versions {name}`)");
            Some(msg)
        }
        "ENOTFOUND" | "EAI_AGAIN" | "ECONNREFUSED" | "ECONNRESET" | "ETIMEDOUT" => Some(format!(
            "couldn't reach the npm registry ({code}), are you offline? Scripts that already ran once still work offline."
        )),
        _ => None,
    }
}

/// `@scope/name@1.2.3` -> (`@scope/name`, `1.2.3`)
fn split_spec(spec: &str) -> (&str, &str) {
    match spec[1..].find('@') {
        Some(i) => (&spec[..i + 1], &spec[i + 2..]),
        None => (spec, ""),
    }
}

fn npm_install(node: &NodeInstall, dir: &Path, scripts: bool) -> Result<(), String> {
    if scripts {
        npm(node, dir, &["install"])
    } else {
        npm(node, dir, &["install", "--ignore-scripts"])
    }
}

/// Packages in `dir` that have install scripts, from npm's lockfile.
fn with_install_scripts(dir: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(dir.join("package-lock.json")) else {
        return vec![];
    };
    let Ok(lock) = serde_json::from_str::<serde_json::Value>(&text) else {
        return vec![];
    };
    let mut out: Vec<String> = lock["packages"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, v)| v["hasInstallScript"].as_bool() == Some(true))
        .map(|(k, _)| k.rsplit("node_modules/").next().unwrap_or(k).to_string())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Runs the install scripts that `node-x cache` skipped, once.
fn run_pending(dir: &Path, node: &NodeInstall) -> Result<(), String> {
    let marker = dir.join(PENDING);
    if !marker.is_file() {
        return Ok(());
    }
    // Several first runs at once would run npm rebuild in the same dir at the
    // same time and break each other's native builds. One rebuilds, the
    // others wait for it and then find nothing left to do.
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(".node-x-lock"))
        .map_err(|e| format!("locking {}: {e}", dir.display()))?;
    lock.lock()
        .map_err(|e| format!("locking {}: {e}", dir.display()))?;
    let Ok(list) = fs::read_to_string(&marker) else {
        return Ok(());
    };
    let names: Vec<&str> = list.lines().filter(|l| !l.is_empty()).collect();
    eprintln!(
        "node-x: running install scripts for {} (skipped while caching)",
        names.join(", ")
    );
    // npm's "rebuilt dependencies successfully" only repeats the line above.
    npm_to(node, dir, &["rebuild"], Stdio::null())?;
    fs::write(dir.join(ABI), format!("{}\n", node.version.major)).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&marker);
    Ok(())
}

/// Where a run on `major` should use the pins installed in `base`: `base`
/// itself, unless its install scripts already ran under another Node major.
fn dir_for_major(base: &Path, major: u64) -> PathBuf {
    let built_for = fs::read_to_string(base.join(ABI)).ok();
    match built_for {
        Some(m) if m.trim() != major.to_string() && !base.join(PENDING).exists() => {
            let name = base.file_name().unwrap().to_string_lossy();
            base.with_file_name(format!("{name}-node{major}"))
        }
        _ => base.to_path_buf(),
    }
}

/// Makes sure `<cache>/deps/<hash>` has the pins installed. Returns that dir.
/// With `scripts` off, packages' install scripts are skipped and left for the
/// first call with `scripts` on (a run) to do.
pub fn ensure(
    pins: &[Pin],
    hash: &str,
    node: &NodeInstall,
    force: bool,
    scripts: bool,
) -> Result<PathBuf, String> {
    let base = paths::deps_dir(hash);
    // Only runs load native addons. The editor reads types from `base`.
    let dest = if scripts {
        dir_for_major(&base, node.version.major)
    } else {
        base
    };
    if !force && dest.join(READY).is_file() {
        if scripts {
            run_pending(&dest, node)?;
        }
        return Ok(dest);
    }
    let parent = dest.parent().unwrap();
    fs::create_dir_all(parent).map_err(|e| format!("creating {}: {e}", parent.display()))?;
    let dest_name = dest.file_name().unwrap().to_string_lossy().to_string();
    let tmp = parent.join(format!(".tmp-{dest_name}-{}", std::process::id()));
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
    if let Err(e) = npm_install(node, &tmp, scripts) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let with_scripts = with_install_scripts(&tmp);
    if !with_scripts.is_empty() {
        let (marker, text) = if scripts {
            (ABI, format!("{}\n", node.version.major))
        } else {
            (PENDING, with_scripts.join("\n") + "\n")
        };
        fs::write(tmp.join(marker), text).map_err(|e| e.to_string())?;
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

/// Editor-only extras: @types/<pkg> for pins that don't ship their own
/// types. Goes into `<deps>/types`, which the TypeScript plugin reads. Node's
/// own types are shared, see `ensure_node_types`.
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
    let mut deps = vec![];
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
    let list: Vec<String> = deps.iter().map(|(n, s)| format!("{n}@{s}")).collect();
    if !list.is_empty() {
        eprintln!("node-x: adding editor types {}", list.join(", "));
    }
    install_into(&dir, "node-x-types", &deps, node, &list)
}

/// Installs `deps` into a fresh `dir` next to it, then moves it in place.
pub fn install_into(
    dir: &Path,
    name: &str,
    deps: &[(String, String)],
    node: &NodeInstall,
    list: &[String],
) -> Result<(), String> {
    let parent = dir.parent().unwrap();
    fs::create_dir_all(parent).map_err(|e| format!("creating {}: {e}", parent.display()))?;
    let base = dir.file_name().unwrap().to_string_lossy();
    let tmp = parent.join(format!(".tmp-{base}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let res = (|| {
        fs::write(tmp.join("package.json"), package_json(name, deps)).map_err(|e| e.to_string())?;
        if !deps.is_empty() {
            npm_install(node, &tmp, false)?;
        }
        fs::write(tmp.join(READY), list.join("\n") + "\n").map_err(|e| e.to_string())
    })();
    if let Err(e) = res {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let _ = fs::remove_dir_all(dir);
    if fs::rename(&tmp, dir).is_err() {
        let _ = fs::remove_dir_all(&tmp);
        if !dir.join(READY).is_file() {
            return Err(format!("couldn't move types into {}", dir.display()));
        }
    }
    Ok(())
}

/// Cache key for a script's `--node` range (none is its own key). Mirrored in
/// the TypeScript plugin.
pub fn node_key(range: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"node-x-node-v1\n");
    h.update(range.unwrap_or("").as_bytes());
    h.finalize()
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// @types/node for this Node's major, shared by every script on it, in
/// `<cache>/types/node-<major>`. Also notes in `<cache>/types/for-<key>`
/// which major a `--node` range picked, so the editor knows where to look.
pub fn ensure_node_types(
    node: &NodeInstall,
    range: Option<&str>,
    force: bool,
) -> Result<PathBuf, String> {
    let major = node.version.major;
    let root = paths::types_dir();
    let dir = root.join(format!("node-{major}"));
    if force || !dir.join(READY).is_file() {
        let deps = vec![("@types/node".to_string(), format!("^{major}"))];
        eprintln!("node-x: adding Node {major} types (@types/node@^{major})");
        install_into(
            &dir,
            "node-x-node-types",
            &deps,
            node,
            &[format!("@types/node@^{major}")],
        )?;
    }
    let pointer = root.join(format!("for-{}", node_key(range)));
    if fs::read_to_string(&pointer).ok().as_deref() != Some(&format!("{major}\n")) {
        let tmp = root.join(format!(".tmp-for-{}", std::process::id()));
        fs::write(&tmp, format!("{major}\n")).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &pointer).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use std::fs;

    #[test]
    fn native_deps_get_a_dir_per_node_major() {
        let root = std::env::temp_dir().join(format!("node-x-abi-test-{}", std::process::id()));
        let base = root.join("0123456789abcdef");
        fs::create_dir_all(&base).unwrap();
        // No install scripts ran: any major shares the dir.
        assert_eq!(super::dir_for_major(&base, 22), base);
        // Scripts ran under 22: 22 keeps it, 24 gets its own.
        fs::write(base.join(super::ABI), "22\n").unwrap();
        assert_eq!(super::dir_for_major(&base, 22), base);
        assert_eq!(
            super::dir_for_major(&base, 24),
            root.join("0123456789abcdef-node24")
        );
        // Scripts still pending (rebuilt on the next run): reuse it.
        fs::write(base.join(super::PENDING), "better-sqlite3\n").unwrap();
        assert_eq!(super::dir_for_major(&base, 24), base);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn explains_common_npm_errors() {
        let e404 = "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/slugifyy - Not found\nnpm error 404\nnpm error 404  'slugifyy@1.6.6' is not in this registry.\n";
        assert_eq!(
            super::explain_npm_error(e404).unwrap(),
            "there's no package called slugifyy on npm, is the name right? (\"npm:slugifyy@1.6.6\")"
        );
        let e404_new = "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/slugifyy - Not found\nnpm error 404\nnpm error 404  The requested resource 'slugifyy@1.6.6' could not be found or you do not have permission to access it.\nnpm error 404\n";
        assert_eq!(
            super::explain_npm_error(e404_new).unwrap(),
            "there's no package called slugifyy on npm, is the name right? (\"npm:slugifyy@1.6.6\")"
        );
        let offline = "npm error code ENOTFOUND\nnpm error syscall getaddrinfo\n";
        assert!(super::explain_npm_error(offline)
            .unwrap()
            .contains("offline"));
        assert_eq!(super::explain_npm_error("npm error code EWEIRD\n"), None);
        assert_eq!(
            super::split_spec("@hono/node-server@2.1.11"),
            ("@hono/node-server", "2.1.11")
        );
        assert_eq!(super::split_spec("ms@2.1.3"), ("ms", "2.1.3"));
    }

    #[test]
    fn types_names() {
        assert_eq!(super::types_name("express"), "@types/express");
        assert_eq!(super::types_name("@babel/core"), "@types/babel__core");
    }

    #[test]
    fn node_keys() {
        // Same values as the TypeScript plugin's nodeKey.
        assert_eq!(super::node_key(None), "b3628b0fa121ca2a");
        assert_eq!(super::node_key(Some("24")), "9979855ef1d8882d");
    }
}
