//! The TypeScript `node-x check` runs: the newest release, installed into
//! `<cache>/typescript/<version>` with the chosen Node's npm. The editor
//! keeps its own.

use crate::install;
use crate::node::{parse_version, NodeInstall};
use crate::paths;
use crate::versions;
use semver::Version;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// How long a looked-up version list counts as fresh.
const FRESH_MS: u64 = 24 * 60 * 60 * 1000;

const READY: &str = ".node-x-ok";

pub struct Ts {
    pub version: Version,
    /// `.../node_modules/typescript`
    pub dir: PathBuf,
}

impl Ts {
    /// The `tsc` script, run with node. Every TypeScript has it, the native
    /// one (7+) included, where it starts the binary for this platform.
    pub fn tsc(&self) -> PathBuf {
        self.dir.join("bin").join("tsc")
    }
}

fn root() -> PathBuf {
    paths::cache_root().join("typescript")
}

fn installed() -> Vec<Version> {
    let mut out: Vec<Version> = fs::read_dir(root())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().join(READY).is_file())
        .filter_map(|e| parse_version(&e.file_name().to_string_lossy()))
        .collect();
    out.sort();
    out
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn newest(list: &[String]) -> Option<Version> {
    list.iter()
        .filter_map(|s| parse_version(s))
        .filter(|v| v.pre.is_empty())
        .max()
}

/// The newest published TypeScript. Looks the list up at most once a day;
/// offline, falls back to the newest one installed.
fn pick() -> Result<Version, String> {
    let cached = versions::cached("typescript");
    if let Some((v, at)) = &cached {
        if now_ms().saturating_sub(*at) < FRESH_MS {
            if let Some(b) = newest(&v.versions) {
                return Ok(b);
            }
        }
    }
    let fetched = versions::fetch("typescript");
    if let Some(b) = fetched.as_ref().ok().and_then(|v| newest(&v.versions)) {
        return Ok(b);
    }
    if let Some(b) = installed().pop() {
        return Ok(b);
    }
    if let Some(b) = cached.as_ref().and_then(|(v, _)| newest(&v.versions)) {
        return Ok(b);
    }
    Err(match fetched {
        Err(e) => format!("couldn't look up TypeScript ({e}), and none is installed"),
        Ok(_) => "the registry lists no TypeScript release".into(),
    })
}

/// The newest TypeScript, installed.
pub fn ensure(node: &NodeInstall) -> Result<Ts, String> {
    let version = pick()?;
    let dir = root().join(version.to_string());
    if !dir.join(READY).is_file() {
        eprintln!("node-x: installing TypeScript {version}");
        let spec = version.to_string();
        install::install_into(
            &dir,
            "node-x-typescript",
            &[("typescript".to_string(), spec.clone())],
            node,
            &[format!("typescript@{spec}")],
        )?;
    }
    Ok(Ts {
        dir: dir.join("node_modules").join("typescript"),
        version,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn newest_skips_prereleases() {
        let list: Vec<String> = ["7.1.0-beta", "7.0.2", "6.0.3", "7.2.0-dev.1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(super::newest(&list).unwrap().to_string(), "7.0.2");
    }
}
