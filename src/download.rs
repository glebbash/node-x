//! Opt-in download of an official Node build into node-x's own cache.
//! Nothing outside that cache is touched.

use crate::node::{parse_version, NodeInstall, NodeReq};
use crate::paths;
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

pub fn install(req: &NodeReq) -> Result<NodeInstall, String> {
    let (os, arch) = platform()?;
    let file_key = match os {
        "darwin" => format!("osx-{arch}-tar"),
        "win" => format!("win-{arch}-zip"),
        _ => format!("{os}-{arch}"),
    };
    let base = mirror();
    let index: serde_json::Value = serde_json::from_slice(&get(&format!("{base}/index.json"))?)
        .map_err(|e| format!("bad index.json: {e}"))?;
    let mut best = None;
    for rel in index.as_array().into_iter().flatten() {
        let Some(v) = rel["version"].as_str().and_then(parse_version) else {
            continue;
        };
        let has_file = rel["files"]
            .as_array()
            .is_some_and(|f| f.iter().any(|x| x.as_str() == Some(file_key.as_str())));
        if has_file && v.pre.is_empty() && req.matches(&v) && best.as_ref().is_none_or(|b| &v > b) {
            best = Some(v);
        }
    }
    let version = best.ok_or_else(|| format!("no official Node release matches {}", req.raw))?;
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
    eprintln!("node-x: downloading Node {version} from {base}");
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
