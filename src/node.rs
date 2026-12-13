//! Finding a Node binary that fits `--node=<range>`.
//!
//! Order: node on PATH, then installs from version managers (read only),
//! then builds node-x downloaded earlier, then a download of an official
//! build (the newest LTS when the script doesn't say).

use crate::paths;
use semver::{Version, VersionReq};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone)]
pub struct NodeInstall {
    pub bin: PathBuf,
    pub version: Version,
    pub source: String,
}

/// PATH with `node`'s own folder first, so whatever npm starts (install
/// scripts, node-gyp, prebuild-install) runs on the same Node and builds
/// native addons for it, not for the `node` that happens to be on PATH.
pub fn path_for(node: &NodeInstall) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = node
        .bin
        .parent()
        .map(Path::to_path_buf)
        .into_iter()
        .collect();
    if let Some(p) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&p));
    }
    env::join_paths(dirs).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// A range like `24`, `>=22.6`, `^20 || ^22`.
#[derive(Debug, Clone)]
pub struct NodeReq {
    pub raw: String,
    alts: Vec<VersionReq>,
}

impl NodeReq {
    pub fn parse(raw: &str) -> Result<NodeReq, String> {
        let mut alts = Vec::new();
        for part in raw.split("||") {
            let p = part.trim().trim_start_matches(['v', 'V']);
            let req =
                VersionReq::parse(p).map_err(|e| format!("bad --node range \"{raw}\": {e}"))?;
            alts.push(req);
        }
        Ok(NodeReq {
            raw: raw.to_string(),
            alts,
        })
    }

    pub fn matches(&self, v: &Version) -> bool {
        self.alts.iter().any(|r| r.matches(v))
    }
}

pub fn parse_version(s: &str) -> Option<Version> {
    Version::parse(s.trim().trim_start_matches(['v', 'V'])).ok()
}

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }
}

pub fn which(name: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".into())
            .split(';')
            .map(|s| s.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in env::split_paths(&path) {
        for ext in &exts {
            let p = dir.join(format!("{name}{ext}"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// Asks a node binary for its real path and version, remembering the answer
/// per (path, mtime) so we don't pay node's startup on every run.
fn probe(bin: &Path) -> Option<(PathBuf, Version)> {
    let mtime = fs::metadata(bin)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key = format!("{}\t{}", bin.display(), mtime);
    let memo_path = paths::cache_root().join("node-probe.txt");
    let memo = fs::read_to_string(&memo_path).unwrap_or_default();
    for line in memo.lines() {
        if let Some(rest) = line.strip_prefix(&key) {
            let mut parts = rest.trim_start_matches('\t').split('\t');
            if let (Some(exe), Some(ver)) = (parts.next(), parts.next()) {
                if let Some(v) = parse_version(ver) {
                    return Some((PathBuf::from(exe), v));
                }
            }
        }
    }
    let out = Command::new(bin)
        .args(["-p", "process.execPath + '\\n' + process.version"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let exe = PathBuf::from(lines.next()?.trim());
    let ver = parse_version(lines.next()?)?;
    let mut kept: Vec<&str> = memo
        .lines()
        .filter(|l| !l.starts_with(&format!("{}\t", bin.display())))
        .collect();
    let new_line = format!("{key}\t{}\t{}", exe.display(), ver);
    kept.push(&new_line);
    let _ = fs::create_dir_all(paths::cache_root());
    let _ = fs::write(&memo_path, kept.join("\n") + "\n");
    Some((exe, ver))
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// (versions dir, path from a version dir to the node binary, label)
fn manager_dirs() -> Vec<(PathBuf, PathBuf, &'static str)> {
    let home = paths::home();
    let mut out = Vec::new();
    let bin = PathBuf::from(if cfg!(windows) { "" } else { "bin" }).join(exe_name());
    let inst_bin = PathBuf::from("installation").join(&bin);

    // node-x's own downloads
    out.push((paths::node_dir(), bin.clone(), "node-x"));

    if cfg!(windows) {
        let appdata = env_path("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming"));
        let local = env_path("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local"));
        out.push((
            env_path("NVM_HOME").unwrap_or_else(|| appdata.join("nvm")),
            bin.clone(),
            "nvm",
        ));
        let fnm = env_path("FNM_DIR").unwrap_or_else(|| appdata.join("fnm"));
        out.push((fnm.join("node-versions"), inst_bin.clone(), "fnm"));
        let volta = env_path("VOLTA_HOME").unwrap_or_else(|| local.join("Volta"));
        out.push((
            volta.join("tools").join("image").join("node"),
            bin.clone(),
            "volta",
        ));
        return out;
    }

    let nvm = env_path("NVM_DIR").unwrap_or_else(|| home.join(".nvm"));
    out.push((nvm.join("versions").join("node"), bin.clone(), "nvm"));

    let mut fnm_dirs = vec![];
    if let Some(d) = env_path("FNM_DIR") {
        fnm_dirs.push(d);
    }
    if cfg!(target_os = "macos") {
        fnm_dirs.push(home.join("Library").join("Application Support").join("fnm"));
    }
    fnm_dirs.push(
        env_path("XDG_DATA_HOME")
            .unwrap_or_else(|| home.join(".local").join("share"))
            .join("fnm"),
    );
    fnm_dirs.push(home.join(".fnm"));
    for d in fnm_dirs {
        out.push((d.join("node-versions"), inst_bin.clone(), "fnm"));
    }

    let volta = env_path("VOLTA_HOME").unwrap_or_else(|| home.join(".volta"));
    out.push((
        volta.join("tools").join("image").join("node"),
        bin.clone(),
        "volta",
    ));

    let mise =
        env_path("MISE_DATA_DIR").unwrap_or_else(|| home.join(".local").join("share").join("mise"));
    out.push((mise.join("installs").join("node"), bin.clone(), "mise"));

    let asdf = env_path("ASDF_DATA_DIR").unwrap_or_else(|| home.join(".asdf"));
    out.push((asdf.join("installs").join("nodejs"), bin.clone(), "asdf"));

    let n_prefix = env_path("N_PREFIX").unwrap_or_else(|| PathBuf::from("/usr/local"));
    out.push((n_prefix.join("n").join("versions").join("node"), bin, "n"));
    out
}

/// Every Node we can see without running anything (version from folder names).
pub fn scan_installs() -> Vec<NodeInstall> {
    let mut found = Vec::new();
    for (dir, rel, label) in manager_dirs() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Some(version) = parse_version(&name) else {
                continue;
            };
            let bin = e.path().join(&rel);
            if bin.is_file() {
                found.push(NodeInstall {
                    bin,
                    version,
                    source: label.to_string(),
                });
            }
        }
    }
    found
}

pub fn path_node() -> Option<NodeInstall> {
    let bin = which("node")?;
    let (exe, version) = probe(&bin)?;
    Some(NodeInstall {
        bin: if exe.is_file() { exe } else { bin },
        version,
        source: "PATH".into(),
    })
}

/// An installed Node that fits `req`, without downloading anything.
pub fn find_installed(req: Option<&NodeReq>) -> Option<NodeInstall> {
    if let Some(n) = path_node() {
        if req.is_none_or(|r| r.matches(&n.version)) {
            return Some(n);
        }
    }
    let mut candidates: Vec<NodeInstall> = scan_installs()
        .into_iter()
        .filter(|n| req.is_none_or(|r| r.matches(&n.version)))
        .collect();
    candidates.sort_by(|a, b| b.version.cmp(&a.version));
    candidates.into_iter().next()
}

/// A Node that fits `req`, downloading an official build into the cache when
/// nothing installed does.
pub fn find(req: Option<&NodeReq>) -> Result<NodeInstall, String> {
    if let Some(n) = find_installed(req) {
        return Ok(n);
    }
    let got = match req {
        Some(r) => crate::download::install(
            crate::download::Want::Range(r),
            Some(&format!("nothing installed fits {}", r.raw)),
        ),
        None => crate::download::install(
            crate::download::Want::LatestLts,
            Some("no Node installed, so the latest LTS"),
        ),
    };
    got.map_err(|e| match req {
        Some(r) => format!(
            "this script wants Node {want}, nothing installed fits, and downloading it failed: {e}\n\
             Install it with your version manager (for example `nvm install {want}`) or put it on your PATH.",
            want = r.raw
        ),
        None => format!(
            "no Node is installed, and downloading the latest LTS failed: {e}\n\
             Install Node with your version manager or put it on your PATH."
        ),
    })
}

/// The npm that ships with this node, so installs match the runtime.
pub fn npm_cli(node: &NodeInstall) -> Option<PathBuf> {
    let mut dirs = vec![];
    if let Some(d) = node.bin.parent() {
        dirs.push(d.to_path_buf());
    }
    if let Ok(real) = fs::canonicalize(&node.bin) {
        if let Some(d) = real.parent() {
            dirs.push(d.to_path_buf());
        }
    }
    let rel: &[&str] = if cfg!(windows) {
        &["node_modules/npm/bin/npm-cli.js"]
    } else {
        &[
            "../lib/node_modules/npm/bin/npm-cli.js",
            "../libexec/lib/node_modules/npm/bin/npm-cli.js",
        ]
    };
    for d in &dirs {
        for r in rel {
            let p = d.join(r);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    // Last resort: whatever npm is on PATH, run by our node.
    let npm = which("npm")?;
    let real = fs::canonicalize(&npm).ok()?;
    if real.extension().and_then(|e| e.to_str()) == Some("js") {
        return Some(real);
    }
    let guess = real.parent()?.join("node_modules/npm/bin/npm-cli.js");
    guess.is_file().then_some(guess)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_sees_the_chosen_node_first() {
        let bin = PathBuf::from("/opt/node-x-test/v24/bin/node");
        let node = NodeInstall {
            bin,
            version: Version::new(24, 0, 0),
            source: "test".into(),
        };
        let first = env::split_paths(&path_for(&node)).next().unwrap();
        assert_eq!(first, PathBuf::from("/opt/node-x-test/v24/bin"));
    }

    #[test]
    fn ranges() {
        let v = |s| Version::parse(s).unwrap();
        let r = NodeReq::parse("24").unwrap();
        assert!(r.matches(&v("24.3.0")));
        assert!(!r.matches(&v("22.1.0")));
        assert!(!r.matches(&v("25.0.0")));
        let r = NodeReq::parse(">=22.6").unwrap();
        assert!(r.matches(&v("22.6.0")) && r.matches(&v("24.0.0")) && !r.matches(&v("22.5.9")));
        let r = NodeReq::parse("20 || 22").unwrap();
        assert!(r.matches(&v("20.1.0")) && r.matches(&v("22.1.0")) && !r.matches(&v("21.0.0")));
        assert!(NodeReq::parse("v24").unwrap().matches(&v("24.0.1")));
        assert!(NodeReq::parse("banana").is_err());
    }
}
