//! Where node-x keeps things. Mirrored in js/ts-plugin.js (cacheRoot), keep both in sync.

use std::env;
use std::path::PathBuf;

pub fn home() -> PathBuf {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn env_dir(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Installed deps, downloaded Node builds, the runtime hook.
pub fn cache_root() -> PathBuf {
    if let Some(p) = env_dir("NODE_X_CACHE_DIR") {
        return p;
    }
    if cfg!(windows) {
        return env_dir("LOCALAPPDATA")
            .unwrap_or_else(|| home().join("AppData").join("Local"))
            .join("node-x")
            .join("cache");
    }
    if cfg!(target_os = "macos") {
        return home().join("Library").join("Caches").join("node-x");
    }
    env_dir("XDG_CACHE_HOME")
        .unwrap_or_else(|| home().join(".cache"))
        .join("node-x")
}

/// The tsserver wrapper lives here (it has to outlive cache cleaning).
pub fn data_root() -> PathBuf {
    if let Some(p) = env_dir("NODE_X_DATA_DIR") {
        return p;
    }
    if cfg!(windows) {
        return env_dir("LOCALAPPDATA")
            .unwrap_or_else(|| home().join("AppData").join("Local"))
            .join("node-x")
            .join("data");
    }
    if cfg!(target_os = "macos") {
        return home()
            .join("Library")
            .join("Application Support")
            .join("node-x");
    }
    env_dir("XDG_DATA_HOME")
        .unwrap_or_else(|| home().join(".local").join("share"))
        .join("node-x")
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
