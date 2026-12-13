//! Downloading an official Node build into node-x's own cache, when nothing
//! installed fits a script or `node-x node install` asks for one.
//! Nothing outside that cache is touched.

use crate::node::{parse_version, NodeInstall, NodeReq};
use crate::paths;
use semver::Version;
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::io::Read;
use std::path::Path;

fn mirror() -> String {
    env::var("NODE_X_NODE_MIRROR")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://nodejs.org/dist".into())
        .trim_end_matches('/')
        .to_string()
}

fn platform() -> Result<(&'static str, &'static str), String> {
    let os = match env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "win",
        o => return Err(format!("no official Node builds for {o}")),
    };
    let arch = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        a => return Err(format!("no official Node builds for {a}")),
    };
    Ok((os, arch))
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().try_proxy_from_env(true).build()
}

fn get(url: &str) -> Result<Vec<u8>, String> {
    let resp = agent()
        .get(url)
        .call()
        .map_err(|e| format!("GET {url}: {e}"))?;
    let mut buf = Vec::new();
    resp.into_reader()
        .read_to_end(&mut buf)
        .map_err(|e| format!("GET {url}: {e}"))?;
    Ok(buf)
}

/// What to download: the newest release in a range, or the newest LTS when
/// a script doesn't say which Node it wants.
pub enum Want<'a> {
    Range(&'a NodeReq),
    LatestLts,
}

/// The newest stable release in `index.json` that has a build for this
/// platform and fits `want`.
fn pick_version(index: &serde_json::Value, file_key: &str, want: &Want) -> Option<Version> {
    let mut best: Option<Version> = None;
    for rel in index.as_array().into_iter().flatten() {
        let Some(v) = rel["version"].as_str().and_then(parse_version) else {
            continue;
        };
        let has_file = rel["files"]
            .as_array()
            .is_some_and(|f| f.iter().any(|x| x.as_str() == Some(file_key)));
        let fits = match want {
            Want::Range(r) => r.matches(&v),
            Want::LatestLts => rel["lts"].is_string(),
        };
        if has_file && v.pre.is_empty() && fits && best.as_ref().is_none_or(|b| &v > b) {
            best = Some(v);
        }
    }
    best
}

/// Downloads a Node into the cache, or returns the one already there.
/// `why` goes on the "downloading" line, like "nothing installed fits 24".
pub fn install(want: Want, why: Option<&str>) -> Result<NodeInstall, String> {
    let (os, arch) = platform()?;
    let file_key = match os {
        "darwin" => format!("osx-{arch}-tar"),
        "win" => format!("win-{arch}-zip"),
        _ => format!("{os}-{arch}"),
    };
    let base = mirror();
    let index: serde_json::Value = serde_json::from_slice(&get(&format!("{base}/index.json"))?)
        .map_err(|e| format!("bad index.json: {e}"))?;
    let version = pick_version(&index, &file_key, &want).ok_or_else(|| match &want {
        Want::Range(r) => format!("no official Node release matches {}", r.raw),
        Want::LatestLts => "no official Node LTS release for this platform".to_string(),
    })?;
    let dest = paths::node_dir().join(format!("v{version}"));
    let bin = if os == "win" {
        dest.join("node.exe")
    } else {
        dest.join("bin").join("node")
    };
    if bin.is_file() {
        return Ok(NodeInstall {
            bin,
            version,
            source: "node-x".into(),
        });
    }

    let ext = if os == "win" { "zip" } else { "tar.gz" };
    let stem = format!("node-v{version}-{os}-{arch}");
    let name = format!("{stem}.{ext}");
    let why = why.map(|w| format!(" ({w})")).unwrap_or_default();
    eprintln!("node-x: downloading Node {version}{why}");
    let sums =
        String::from_utf8_lossy(&get(&format!("{base}/v{version}/SHASUMS256.txt"))?).to_string();
    let want = sums
        .lines()
        .find_map(|l| {
            l.strip_suffix(&format!("  {name}"))
                .map(|s| s.trim().to_string())
        })
        .ok_or_else(|| format!("{name} is not in SHASUMS256.txt"))?;
    let data = get(&format!("{base}/v{version}/{name}"))?;
    let got: String = Sha256::digest(&data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if got != want {
        return Err(format!("checksum mismatch for {name}"));
    }

    let root = paths::node_dir();
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let tmp = root.join(format!(".tmp-{}-{}", version, std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    extract(&data, ext, &tmp)?;
    let unpacked = tmp.join(&stem);
    match fs::rename(&unpacked, &dest) {
        Ok(()) => {}
        Err(_) if bin.is_file() => {} // someone else finished first
        Err(e) => return Err(format!("moving Node into {}: {e}", dest.display())),
    }
    let _ = fs::remove_dir_all(&tmp);
    eprintln!("node-x: Node {version} is in {}", dest.display());
    Ok(NodeInstall {
        bin,
        version,
        source: "node-x".into(),
    })
}

fn extract(data: &[u8], ext: &str, into: &Path) -> Result<(), String> {
    if ext == "tar.gz" {
        let gz = flate2::read::GzDecoder::new(data);
        let mut ar = tar::Archive::new(gz);
        ar.set_preserve_permissions(true);
        return ar.unpack(into).map_err(|e| format!("unpacking Node: {e}"));
    }
    #[cfg(windows)]
    {
        let mut zip =
            zip::ZipArchive::new(std::io::Cursor::new(data)).map_err(|e| e.to_string())?;
        return zip
            .extract(into)
            .map_err(|e| format!("unpacking Node: {e}"));
    }
    #[allow(unreachable_code)]
    Err("zip archives are only used on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::{pick_version, Want};
    use crate::node::NodeReq;

    #[test]
    fn picks_a_release_for_this_platform() {
        let index = serde_json::json!([
            { "version": "v25.1.0", "lts": false, "files": ["linux-x64"] },
            { "version": "v24.25.0-rc.1", "lts": "Krypton", "files": ["linux-x64"] },
            { "version": "v24.24.0", "lts": "Krypton", "files": ["linux-x64"] },
            { "version": "v24.23.0", "lts": "Krypton", "files": ["linux-x64"] },
            { "version": "v22.24.0", "lts": "Jod", "files": ["linux-x64", "osx-arm64-tar"] },
        ]);
        let pick = |key, want| pick_version(&index, key, &want).map(|v| v.to_string());
        let r22 = NodeReq::parse("22").unwrap();
        let r24 = NodeReq::parse("24").unwrap();
        assert_eq!(
            pick("linux-x64", Want::LatestLts).as_deref(),
            Some("24.24.0")
        );
        assert_eq!(
            pick("linux-x64", Want::Range(&r24)).as_deref(),
            Some("24.24.0")
        );
        assert_eq!(
            pick("osx-arm64-tar", Want::LatestLts).as_deref(),
            Some("22.24.0")
        );
        assert_eq!(pick("osx-arm64-tar", Want::Range(&r24)), None);
        assert_eq!(
            pick("linux-x64", Want::Range(&r22)).as_deref(),
            Some("22.24.0")
        );
    }
}
