//! Which TypeScript node-x uses, in the editor and for `node-x check`.
//!
//! A script can pin one with `--ts=6` (newest 6.x), `--ts=6.0` or
//! `--ts=6.0.3`. Without a pin it gets the newest release that can still run
//! the node-x editor plugin. node-x installs it into
//! `<cache>/typescript/<version>` with the chosen Node's npm, and remembers
//! the default in `<cache>/typescript/editor.json` for the tsserver wrapper.
//! The layout is mirrored in tsdk/lib/tsserver.js, keep both in sync.

use crate::install;
use crate::node::{parse_version, NodeInstall};
use crate::paths;
use crate::versions;
use semver::Version;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// The newest TypeScript major that loads tsserver plugins. TypeScript 7 is
/// the native compiler and has no plugin host (or JS API) yet; bump this when
/// it gets one.
pub const PLUGIN_MAX_MAJOR: u64 = 6;

/// How long a looked-up version list counts as fresh.
const FRESH_MS: u64 = 24 * 60 * 60 * 1000;

const READY: &str = ".node-x-ok";

/// A `--ts` value: `6`, `6.0` or `6.0.3`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TsReq {
    pub raw: String,
    major: u64,
    minor: Option<u64>,
    patch: Option<u64>,
}

impl TsReq {
    pub fn parse(raw: &str) -> Result<TsReq, String> {
        let bad = || {
            format!("--ts={raw} isn't a TypeScript version, use a major like --ts=6 or an exact one like --ts=6.0.3")
        };
        let parts: Vec<&str> = raw.trim_start_matches('v').split('.').collect();
        if parts.is_empty() || parts.len() > 3 {
            return Err(bad());
        }
        let num = |s: &str| s.parse::<u64>().map_err(|_| bad());
        Ok(TsReq {
            raw: raw.to_string(),
            major: num(parts[0])?,
            minor: parts.get(1).map(|s| num(s)).transpose()?,
            patch: parts.get(2).map(|s| num(s)).transpose()?,
        })
    }

    fn matches(&self, v: &Version) -> bool {
        v.major == self.major
            && self.minor.is_none_or(|m| v.minor == m)
            && self.patch.is_none_or(|p| v.patch == p)
    }

    fn exact(&self) -> Option<Version> {
        Some(Version::new(self.major, self.minor?, self.patch?))
    }
}

/// What a script gets: no pin means the default.
fn wanted(req: Option<&TsReq>, v: &Version) -> bool {
    v.pre.is_empty()
        && match req {
            Some(r) => r.matches(v),
            None => v.major <= PLUGIN_MAX_MAJOR,
        }
}

pub struct Ts {
    pub version: Version,
    /// `.../node_modules/typescript`
    pub dir: PathBuf,
}

impl Ts {
    pub fn has_js_api(&self) -> bool {
        self.dir.join("lib").join("typescript.js").is_file()
    }
}

fn root() -> PathBuf {
    paths::cache_root().join("typescript")
}

fn package_dir(v: &Version) -> PathBuf {
    root()
        .join(v.to_string())
        .join("node_modules")
        .join("typescript")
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

/// The newest published TypeScript that fits. Looks the list up at most once
/// a day; offline, falls back to what's installed.
fn pick(req: Option<&TsReq>) -> Result<Version, String> {
    if let Some(v) = req.and_then(TsReq::exact) {
        return Ok(v);
    }
    let best = |list: &[String]| {
        list.iter()
            .filter_map(|s| parse_version(s))
            .filter(|v| wanted(req, v))
            .max()
    };
    let cached = versions::cached("typescript");
    if let Some((v, at)) = &cached {
        if now_ms().saturating_sub(*at) < FRESH_MS {
            if let Some(b) = best(&v.versions) {
                return Ok(b);
            }
        }
    }
    let fetched = versions::fetch("typescript");
    if let Ok(v) = &fetched {
        if let Some(b) = best(&v.versions) {
            return Ok(b);
        }
    }
    if let Some(b) = cached.as_ref().and_then(|(v, _)| best(&v.versions)) {
        return Ok(b);
    }
    if let Some(b) = installed().into_iter().filter(|v| wanted(req, v)).max() {
        return Ok(b);
    }
    let what = match req {
        Some(r) => format!("TypeScript {}", r.raw),
        None => format!("a TypeScript up to {PLUGIN_MAX_MAJOR}.x"),
    };
    Err(match fetched {
        Err(e) => format!("couldn't look up {what} ({e}), and none is installed"),
        Ok(_) => format!("there's no published {what}"),
    })
}

/// The TypeScript a script with this `--ts` value (or none) uses, installed.
pub fn ensure(req: Option<&TsReq>, node: &NodeInstall) -> Result<Ts, String> {
    let version = pick(req)?;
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
    let ts = Ts {
        dir: package_dir(&version),
        version,
    };
    if req.is_none() {
        remember_default(&ts);
    }
    Ok(ts)
}

/// Tells the tsserver wrapper which TypeScript to load.
fn remember_default(ts: &Ts) {
    let file = root().join("editor.json");
    let tsserver = ts.dir.join("lib").join("tsserver.js");
    let json = serde_json::json!({
        "version": ts.version.to_string(),
        "tsserver": tsserver,
        "checked": now_ms(),
    });
    let tmp = root().join(format!(".editor.json.{}.tmp", std::process::id()));
    if fs::write(&tmp, json.to_string() + "\n").is_ok() && fs::rename(&tmp, &file).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

/// The version the editor runs now, from `editor.json`.
pub fn editor_version() -> Option<String> {
    let text = fs::read_to_string(root().join("editor.json")).ok()?;
    let doc: serde_json::Value = serde_json::from_str(&text).ok()?;
    doc["version"].as_str().map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests() {
        let v = |s| Version::parse(s).unwrap();
        let r = TsReq::parse("6").unwrap();
        assert!(r.matches(&v("6.0.3")) && r.matches(&v("6.2.0")) && !r.matches(&v("5.9.3")));
        let r = TsReq::parse("5.9").unwrap();
        assert!(r.matches(&v("5.9.3")) && !r.matches(&v("5.8.2")));
        let r = TsReq::parse("6.0.3").unwrap();
        assert_eq!(r.exact(), Some(v("6.0.3")));
        assert!(TsReq::parse("latest").is_err());
        assert!(TsReq::parse("6.x").is_err());
        assert!(TsReq::parse("1.2.3.4").is_err());
    }

    #[test]
    fn default_stays_on_plugin_majors() {
        let v = |s| Version::parse(s).unwrap();
        assert!(wanted(None, &v("6.0.3")));
        assert!(wanted(None, &v("5.9.3")));
        assert!(!wanted(None, &v("7.0.2")));
        assert!(!wanted(None, &v("6.1.0-beta")));
        assert!(wanted(Some(&TsReq::parse("7").unwrap()), &v("7.0.2")));
    }
}
