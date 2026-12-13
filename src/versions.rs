//! `node-x versions <package>`: a package's published versions, newest first.
//! The TypeScript plugin runs it in the background to suggest versions after
//! `npm:name@`, and reads the copy it leaves in `<cache>/versions/`.
//! The file name and layout are mirrored in the plugin, keep both in sync.

use crate::node::{self, npm_cli, parse_version};
use crate::paths;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub struct Versions {
    /// Newest first.
    pub versions: Vec<String>,
    /// dist-tag -> version
    pub tags: BTreeMap<String, String>,
    /// The registry says there's no such package.
    pub missing: bool,
}

pub fn valid_name(name: &str) -> bool {
    let part = |s: &str| {
        !s.is_empty()
            && s.len() <= 214
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._~".contains(c))
    };
    match name.strip_prefix('@') {
        Some(rest) => rest
            .split_once('/')
            .is_some_and(|(scope, pkg)| part(scope) && part(pkg)),
        None => part(name),
    }
}

/// `<cache>/versions/<name>.json`, with the scope's slash as `+`.
pub fn cache_file(name: &str) -> PathBuf {
    paths::cache_root()
        .join("versions")
        .join(format!("{}.json", name.replace('/', "+")))
}

fn npmrc_value(key: &str) -> Option<String> {
    let text = fs::read_to_string(paths::home().join(".npmrc")).ok()?;
    text.lines().find_map(|l| {
        let (k, v) = l.split_once('=')?;
        (k.trim() == key).then(|| v.trim().trim_matches('"').to_string())
    })
}

/// The registry npm would use for this package: npm_config_* env, then
/// ~/.npmrc, then the public registry.
fn registry(name: &str) -> String {
    let scoped_key = name
        .strip_prefix('@')
        .and_then(|r| r.split_once('/'))
        .map(|(scope, _)| format!("@{scope}:registry"));
    let from_env = |k: &str| {
        env::var(format!("npm_config_{k}"))
            .or_else(|_| env::var(format!("NPM_CONFIG_{}", k.to_uppercase())))
            .ok()
            .filter(|v| !v.is_empty())
    };
    scoped_key
        .as_deref()
        .and_then(|k| from_env(k).or_else(|| npmrc_value(k)))
        .or_else(|| from_env("registry"))
        .or_else(|| npmrc_value("registry"))
        .unwrap_or_else(|| "https://registry.npmjs.org/".into())
}

fn from_json(doc: &serde_json::Value) -> Versions {
    let mut versions: Vec<String> = match &doc["versions"] {
        // The registry's own document: { "1.0.0": {...}, ... }
        serde_json::Value::Object(m) => m.keys().cloned().collect(),
        // `npm view --json`: a list, or a bare string for a single version.
        serde_json::Value::Array(a) => a
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect(),
        serde_json::Value::String(s) => vec![s.clone()],
        _ => vec![],
    };
    versions.retain(|v| parse_version(v).is_some());
    versions.sort_by_key(|v| std::cmp::Reverse(parse_version(v)));
    let tags = doc["dist-tags"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    Versions {
        versions,
        tags,
        missing: false,
    }
}

enum Fetched {
    Found(Versions),
    Missing,
    Failed(String),
}

/// Straight from the registry: fast, and enough for public packages.
fn fetch_direct(name: &str) -> Fetched {
    let base = registry(name);
    let url = format!(
        "{}/{}",
        base.trim_end_matches('/'),
        name.replace('/', "%2f")
    );
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(true)
        .timeout(Duration::from_secs(15))
        .build();
    let resp = agent
        .get(&url)
        // The abbreviated document: versions and dist-tags without readmes.
        .set("Accept", "application/vnd.npm.install-v1+json")
        .call();
    match resp {
        Ok(r) => {
            let mut buf = Vec::new();
            if let Err(e) = r.into_reader().take(64 << 20).read_to_end(&mut buf) {
                return Fetched::Failed(format!("GET {url}: {e}"));
            }
            match serde_json::from_slice::<serde_json::Value>(&buf) {
                Ok(doc) => Fetched::Found(from_json(&doc)),
                Err(e) => Fetched::Failed(format!("GET {url}: {e}")),
            }
        }
        Err(ureq::Error::Status(404, _)) => Fetched::Missing,
        Err(e) => Fetched::Failed(e.to_string()),
    }
}

/// Through npm itself, for registries that need its auth or config.
fn fetch_npm(name: &str) -> Fetched {
    // Only a lookup, so no Node download for it.
    let Some(node) = node::find_installed(None) else {
        return Fetched::Failed("no Node install found to run npm with".into());
    };
    let Some(cli) = npm_cli(&node) else {
        return Fetched::Failed("couldn't find npm".into());
    };
    let out = Command::new(&node.bin)
        .arg(cli)
        .args(["view", name, "versions", "dist-tags", "--json"])
        // A lookup, not an install: npm's default retries take about 70s to
        // give up when offline, and the editor waits on this.
        .args(["--loglevel=error", "--fetch-retries=0"])
        .env("npm_config_update_notifier", "false")
        .stdin(Stdio::null())
        .output();
    match out {
        Ok(o) if o.status.success() => match serde_json::from_slice(&o.stdout) {
            Ok(doc) => Fetched::Found(from_json(&doc)),
            Err(e) => Fetched::Failed(format!("npm view {name}: {e}")),
        },
        Ok(o) if String::from_utf8_lossy(&o.stdout).contains("E404") => Fetched::Missing,
        Ok(o) => Fetched::Failed(format!(
            "npm view {name} failed: {}",
            String::from_utf8_lossy(&o.stderr)
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("")
                .trim()
        )),
        Err(e) => Fetched::Failed(format!("running npm: {e}")),
    }
}

fn save(name: &str, v: &Versions) -> Result<(), String> {
    let file = cache_file(name);
    let dir = file.parent().unwrap();
    fs::create_dir_all(dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    let fetched = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let json = serde_json::json!({
        "name": name,
        "fetched": fetched,
        "missing": v.missing,
        "versions": v.versions,
        "tags": v.tags,
    });
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        name.replace('/', "+"),
        std::process::id()
    ));
    fs::write(&tmp, json.to_string()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &file).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("writing {}: {e}", file.display())
    })
}

/// The copy `fetch` left in the cache, with when it was fetched (ms since
/// the epoch). None if there isn't one.
pub fn cached(name: &str) -> Option<(Versions, u64)> {
    let text = fs::read_to_string(cache_file(name)).ok()?;
    let doc: serde_json::Value = serde_json::from_str(&text).ok()?;
    let mut v = from_json(&serde_json::json!({
        "versions": doc["versions"],
        "dist-tags": doc["tags"],
    }));
    v.missing = doc["missing"].as_bool() == Some(true);
    Some((v, doc["fetched"].as_u64().unwrap_or(0)))
}

pub fn fetch(name: &str) -> Result<Versions, String> {
    if !valid_name(name) {
        return Err(format!("\"{name}\" isn't a valid npm package name"));
    }
    let v = match fetch_direct(name) {
        Fetched::Found(v) => v,
        Fetched::Missing => Versions {
            versions: vec![],
            tags: BTreeMap::new(),
            missing: true,
        },
        Fetched::Failed(direct) => match fetch_npm(name) {
            Fetched::Found(v) => v,
            Fetched::Missing => Versions {
                versions: vec![],
                tags: BTreeMap::new(),
                missing: true,
            },
            Fetched::Failed(npm) => return Err(format!("{direct}; {npm}")),
        },
    };
    save(name, &v)?;
    Ok(v)
}

/// The exact version a tag or range points at today: `latest` -> 1.6.9,
/// `^1.6.0` -> the newest 1.x.
pub fn resolve(v: &Versions, spec: &str) -> Option<String> {
    if let Some(t) = v.tags.get(spec) {
        return Some(t.clone());
    }
    let req = semver::VersionReq::parse(spec).ok()?;
    v.versions
        .iter()
        .filter_map(|s| semver::Version::parse(s).ok())
        .filter(|ver| ver.pre.is_empty() && req.matches(ver))
        .max()
        .map(|ver| ver.to_string())
}

/// Latest first, then other releases newest first, then prereleases (only
/// the tagged ones unless `all`). The TypeScript plugin uses the same order.
fn display_order(v: &Versions, all: bool) -> Vec<&String> {
    let latest = v.tags.get("latest").filter(|l| v.versions.contains(l));
    let tagged = |ver: &String| v.tags.values().any(|t| t == ver);
    let not_latest = |ver: &&String| Some(*ver) != latest;
    latest
        .into_iter()
        .chain(
            v.versions
                .iter()
                .filter(not_latest)
                .filter(|x| !x.contains('-')),
        )
        .chain(
            v.versions
                .iter()
                .filter(not_latest)
                .filter(|x| x.contains('-') && (all || tagged(x))),
        )
        .collect()
}

pub fn cmd(args: &[String]) -> Result<std::process::ExitCode, String> {
    let quiet = args.iter().any(|a| a == "--quiet" || a == "-q");
    let all = args.iter().any(|a| a == "--all");
    let names: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    let [name] = names[..] else {
        return Err("usage: node-x versions [--all] [--quiet] <package>".into());
    };
    let v = fetch(name)?;
    if v.missing {
        return Err(format!("{name} isn't on the registry"));
    }
    if !quiet {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        for ver in display_order(&v, all) {
            let tags: Vec<&str> = v
                .tags
                .iter()
                .filter(|(_, t)| *t == ver)
                .map(|(k, _)| k.as_str())
                .collect();
            let line = if tags.is_empty() {
                writeln!(out, "{ver}")
            } else {
                writeln!(out, "{ver}  {}", tags.join(", "))
            };
            if line.is_err() {
                break; // e.g. piped into head
            }
        }
    }
    Ok(std::process::ExitCode::SUCCESS)
}

#[cfg(test)]
mod resolve_tests {
    #[test]
    fn tags_and_ranges_resolve_to_one_version() {
        let v = super::Versions {
            versions: ["1.5.0", "1.6.0", "1.6.9", "2.0.0-beta.1"]
                .map(String::from)
                .to_vec(),
            tags: [
                ("latest".to_string(), "1.6.9".to_string()),
                ("next".to_string(), "2.0.0-beta.1".to_string()),
            ]
            .into_iter()
            .collect(),
            missing: false,
        };
        assert_eq!(super::resolve(&v, "latest").as_deref(), Some("1.6.9"));
        assert_eq!(super::resolve(&v, "next").as_deref(), Some("2.0.0-beta.1"));
        assert_eq!(super::resolve(&v, "~1.5.0").as_deref(), Some("1.5.0"));
        assert_eq!(super::resolve(&v, "*").as_deref(), Some("1.6.9"));
        assert_eq!(super::resolve(&v, "^3").as_deref(), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(valid_name("slugify"));
        assert!(valid_name("@types/node"));
        assert!(!valid_name("@types"));
        assert!(!valid_name("a b"));
        assert!(!valid_name("../x"));
        assert!(!valid_name(""));
    }

    #[test]
    fn newest_first_from_either_shape() {
        let reg = serde_json::json!({
            "dist-tags": { "latest": "1.10.0" },
            "versions": { "1.2.0": {}, "1.10.0": {}, "1.9.0-beta.1": {}, "junk": {} }
        });
        let v = from_json(&reg);
        assert_eq!(v.versions, ["1.10.0", "1.9.0-beta.1", "1.2.0"]);
        assert_eq!(v.tags["latest"], "1.10.0");
        let npm = serde_json::json!({ "versions": "0.1.0", "dist-tags": {} });
        assert_eq!(from_json(&npm).versions, ["0.1.0"]);
    }

    #[test]
    fn latest_then_releases_then_tagged_prereleases() {
        let v = from_json(&serde_json::json!({
            "dist-tags": { "latest": "1.2.0", "next": "2.0.0-rc.1" },
            "versions": { "1.0.0": {}, "1.2.0": {}, "1.3.0": {}, "2.0.0-rc.1": {}, "2.0.0-alpha.0": {} }
        }));
        let order = |all| {
            display_order(&v, all)
                .into_iter()
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(order(false), ["1.2.0", "1.3.0", "1.0.0", "2.0.0-rc.1"]);
        assert_eq!(
            order(true),
            ["1.2.0", "1.3.0", "1.0.0", "2.0.0-rc.1", "2.0.0-alpha.0"]
        );
    }
}
