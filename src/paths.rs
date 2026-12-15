//! Where node-x keeps things. Mirrored in the editor plugin
//! (tsdk/node_modules/node-x-ts-plugin, cacheRoot), keep both in sync.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub fn home() -> PathBuf {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn env_dir(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// The folder in env var `var`, or `home/<fallback...>` when it isn't set.
pub fn env_or_home(var: &str, fallback: &[&str]) -> PathBuf {
    env_dir(var).unwrap_or_else(|| fallback.iter().fold(home(), |p, s| p.join(s)))
}

/// Installed deps, downloaded Node builds, the runtime hook.
pub fn cache_root() -> PathBuf {
    if let Some(p) = env_dir("NODE_X_CACHE_DIR") {
        p
    } else if cfg!(windows) {
        env_or_home("LOCALAPPDATA", &["AppData", "Local"])
            .join("node-x")
            .join("cache")
    } else if cfg!(target_os = "macos") {
        home().join("Library").join("Caches").join("node-x")
    } else {
        env_or_home("XDG_CACHE_HOME", &[".cache"]).join("node-x")
    }
}

/// The tsserver wrapper lives here (it has to outlive cache cleaning).
pub fn data_root() -> PathBuf {
    if let Some(p) = env_dir("NODE_X_DATA_DIR") {
        p
    } else if cfg!(windows) {
        env_or_home("LOCALAPPDATA", &["AppData", "Local"])
            .join("node-x")
            .join("data")
    } else if cfg!(target_os = "macos") {
        home()
            .join("Library")
            .join("Application Support")
            .join("node-x")
    } else {
        env_or_home("XDG_DATA_HOME", &[".local", "share"]).join("node-x")
    }
}

pub fn deps_dir(hash: &str) -> PathBuf {
    cache_root().join("deps").join(hash)
}

/// Editor types shared across scripts (@types/node per Node major).
pub fn types_dir() -> PathBuf {
    cache_root().join("types")
}

pub fn node_dir() -> PathBuf {
    cache_root().join("node")
}

/// Writes `path` through a temp file next to it, so readers never see half a file.
pub fn write_atomic(path: &Path, data: impl AsRef<[u8]>) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = path.with_file_name(format!(".{name}.{}.tmp", std::process::id()));
    fs::write(&tmp, data).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("writing {}: {e}", path.display())
    })
}

/// Lowercase hex of `bytes`.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
