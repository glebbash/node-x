//! `node-x setup vscode`: writes the tsserver wrapper folder and points the
//! user-level `typescript.tsdk` setting of VS Code (and friends) at it.

use crate::{jsonc, paths};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const TSSERVER: &str = include_str!("../tsdk/lib/tsserver.js");
const PLUGIN: &str = include_str!("../tsdk/node_modules/node-x-ts-plugin/index.js");
const PLUGIN_PKG: &str = include_str!("../tsdk/node_modules/node-x-ts-plugin/package.json");
const FALLBACK_TS_VERSION: &str = "6.0.3";
const KEY: &str = "typescript.tsdk";

/// (name shown to the user, folder name in the config dir, app names used for installs,
/// folder in $HOME that the editor's remote server uses for WSL / SSH)
const EDITORS: &[(&str, &str, &[&str], &str)] = &[
    (
        "VS Code",
        "Code",
        &[
            "Visual Studio Code",
            "code",
            "Microsoft VS Code",
            "visual-studio-code",
        ],
        ".vscode-server",
    ),
    (
        "VS Code Insiders",
        "Code - Insiders",
        &[
            "Visual Studio Code - Insiders",
            "code-insiders",
            "Microsoft VS Code Insiders",
        ],
        ".vscode-server-insiders",
    ),
    ("Cursor", "Cursor", &["Cursor", "cursor"], ".cursor-server"),
    (
        "VSCodium",
        "VSCodium",
        &["VSCodium", "codium", "vscodium"],
        ".vscodium-server",
    ),
    (
        "Windsurf",
        "Windsurf",
        &["Windsurf", "windsurf"],
        ".windsurf-server",
    ),
];
fn user_dir(folder: &str) -> PathBuf {
    let home = paths::home();
    if cfg!(windows) {
        env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join(folder)
            .join("User")
    } else if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join(folder)
            .join("User")
    } else {
        env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join(folder)
            .join("User")
    }
}

/// Settings folders to update: each editor's user settings, plus the machine
/// settings of its remote server (what VS Code uses inside WSL or over SSH,
/// where the user settings live on the other machine).
fn settings_dirs() -> Vec<(String, PathBuf)> {
    let home = paths::home();
    let mut out = vec![];
    for (label, folder, _, server) in EDITORS {
        let dir = user_dir(folder);
        if dir.is_dir() {
            out.push((label.to_string(), dir));
        }
        if !cfg!(windows) && home.join(server).is_dir() {
            out.push((
                format!("{label} (remote/WSL)"),
                home.join(server).join("data").join("Machine"),
            ));
        }
    }
    out
}

/// Places where an editor's bundled TypeScript usually lives.
fn bundled_tsservers() -> Vec<PathBuf> {
    let rel = Path::new("extensions/node_modules/typescript/lib/tsserver.js");
    let home = paths::home();
    let mut app_dirs: Vec<PathBuf> = vec![];
    for (_, _, names, server) in EDITORS {
        // remote servers: ~/.vscode-server/bin/<commit>/ and
        // ~/.vscode-server/cli/servers/<name>/server/
        let srv = home.join(server);
        for e in fs::read_dir(srv.join("bin"))
            .into_iter()
            .flatten()
            .flatten()
        {
            app_dirs.push(e.path());
        }
        for e in fs::read_dir(srv.join("cli").join("servers"))
            .into_iter()
            .flatten()
            .flatten()
        {
            app_dirs.push(e.path().join("server"));
        }
        for n in *names {
            if cfg!(target_os = "macos") {
                for base in [PathBuf::from("/Applications"), home.join("Applications")] {
                    app_dirs.push(base.join(format!("{n}.app")).join("Contents/Resources/app"));
                }
            } else if cfg!(windows) {
                let mut bases = vec![];
                if let Some(l) = env::var_os("LOCALAPPDATA") {
                    bases.push(PathBuf::from(l).join("Programs"));
                }
                for v in ["ProgramFiles", "ProgramFiles(x86)"] {
                    if let Some(p) = env::var_os(v) {
                        bases.push(PathBuf::from(p));
                    }
                }
                for b in bases {
                    let root = b.join(n);
                    app_dirs.push(root.join("resources").join("app"));
                    // newer installs keep versions in a hashed subfolder
                    for e in fs::read_dir(&root).into_iter().flatten().flatten() {
                        app_dirs.push(e.path().join("resources").join("app"));
                    }
                }
            } else {
                for base in [
                    "/usr/share",
                    "/opt",
                    "/usr/lib",
                    "/snap/code/current/usr/share",
                ] {
                    app_dirs.push(Path::new(base).join(n).join("resources/app"));
                    app_dirs.push(Path::new(base).join(n).join("app"));
                }
            }
        }
    }
    let mut out = vec![];
    for d in app_dirs {
        let p = d.join(rel);
        if p.is_file() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

fn ts_version_of(tsserver: &Path) -> Option<String> {
    let pkg = tsserver.parent()?.parent()?.join("package.json");
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(pkg).ok()?).ok()?;
    v["version"].as_str().map(String::from)
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("node-x-tmp-{}", std::process::id()));
    fs::write(&tmp, text).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| format!("replacing {}: {e}", path.display()))
}

/// Writes `<data>/tsdk` and returns the path for `typescript.tsdk` (its lib folder).
pub fn write_tsdk(dry_run: bool) -> Result<PathBuf, String> {
    let root = paths::data_root().join("tsdk");
    let lib = root.join("lib");
    if dry_run {
        return Ok(lib);
    }
    let candidates = bundled_tsservers();
    // The editor shows this as the TypeScript version in use.
    let version = crate::typescript::editor_version()
        .or_else(|| candidates.iter().find_map(|p| ts_version_of(p)))
        .unwrap_or_else(|| FALLBACK_TS_VERSION.to_string());
    let plugin_dir = root.join("node_modules").join("node-x-ts-plugin");
    fs::create_dir_all(&lib).map_err(|e| e.to_string())?;
    fs::create_dir_all(&plugin_dir).map_err(|e| e.to_string())?;
    // VS Code reads the TypeScript version from <tsdk>/../package.json.
    let pkg = serde_json::json!({
        "name": "typescript",
        "version": version,
        "description": "node-x TypeScript server wrapper",
        "private": true,
    });
    write_atomic(
        &root.join("package.json"),
        &(serde_json::to_string_pretty(&pkg).unwrap() + "\n"),
    )?;
    let config = serde_json::json!({
        "cacheDir": paths::cache_root(),
        // The plugin runs `node-x versions` in the background for completions.
        "nodeXBin": std::env::current_exe().ok(),
        "tsserverCandidates": candidates,
        "workspaceTypescript": false,
    });
    let config_path = root.join("config.json");
    // Keep a user's own config.json edits, except the paths we discover.
    let mut merged = fs::read_to_string(&config_path)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    for (k, v) in config.as_object().unwrap() {
        if k != "workspaceTypescript" || merged.get(k).is_none() {
            merged[k] = v.clone();
        }
    }
    write_atomic(
        &config_path,
        &(serde_json::to_string_pretty(&merged).unwrap() + "\n"),
    )?;
    write_atomic(&lib.join("tsserver.js"), TSSERVER)?;
    write_atomic(&plugin_dir.join("index.js"), PLUGIN)?;
    write_atomic(&plugin_dir.join("package.json"), PLUGIN_PKG)?;
    Ok(lib)
}

pub fn setup(args: &[String]) -> Result<(), String> {
    let mut remove = false;
    let mut dry = false;
    for a in args {
        match a.as_str() {
            "--remove" => remove = true,
            "--dry-run" => dry = true,
            _ => return Err(format!("unknown flag {a} (try --remove or --dry-run)")),
        }
    }
    if !dry && !remove {
        // Get the editor's TypeScript now, so the first window has it.
        match crate::node::find(None).and_then(|n| crate::typescript::ensure(None, &n)) {
            Ok(ts) => eprintln!("node-x: the editor will use TypeScript {}", ts.version),
            Err(e) => eprintln!(
                "node-x: couldn't get TypeScript yet ({e}), the editor's own is used until it can"
            ),
        }
    }
    let tsdk = write_tsdk(dry || remove)?;
    let tsdk_str = tsdk.to_string_lossy().to_string();
    let value = serde_json::to_string(&tsdk_str).unwrap();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut touched = 0;
    let mut changed = 0;
    for (label, dir) in settings_dirs() {
        touched += 1;
        let file = dir.join("settings.json");
        let text = fs::read_to_string(&file).unwrap_or_default();
        let current = jsonc::get(&text, KEY).map_err(|e| format!("{}: {e}", file.display()))?;
        let new_text = if remove {
            match &current {
                Some(v) if v.contains("node-x") => {
                    jsonc::remove(&text, KEY).map_err(|e| format!("{}: {e}", file.display()))?
                }
                Some(v) => {
                    eprintln!("{label}: {KEY} is {v}, not node-x's, leaving it");
                    None
                }
                None => None,
            }
        } else if current.as_deref() == Some(value.as_str()) {
            eprintln!("{label}: already using node-x ({})", file.display());
            None
        } else {
            if let Some(v) = &current {
                eprintln!("{label}: replacing {KEY} {v}");
            }
            Some(jsonc::set(&text, KEY, &value).map_err(|e| format!("{}: {e}", file.display()))?)
        };
        let Some(new_text) = new_text else { continue };
        if dry {
            eprintln!("{label}: would update {}", file.display());
            continue;
        }
        changed += 1;
        if file.exists() {
            let mut backup = dir.join(format!("settings.json.node-x-backup-{stamp}"));
            let mut n = 1;
            while backup.exists() {
                backup = dir.join(format!("settings.json.node-x-backup-{stamp}-{n}"));
                n += 1;
            }
            fs::copy(&file, &backup).map_err(|e| format!("backing up {}: {e}", file.display()))?;
            eprintln!("{label}: backed up settings to {}", backup.display());
        }
        fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
        write_atomic(&file, &new_text)?;
        if remove {
            eprintln!("{label}: removed {KEY} from {}", file.display());
        } else {
            eprintln!("{label}: set {KEY} in {}", file.display());
        }
    }
    if touched == 0 {
        eprintln!(
            "node-x: didn't find VS Code, Cursor, VSCodium or Windsurf settings. In WSL or over SSH, open this machine in the editor once, then run `node-x setup vscode` again. To use it by hand, set\n  \"{KEY}\": {value}"
        );
    } else if !remove && !dry && changed > 0 {
        eprintln!(
            "node-x: reload the editor window to pick it up. A project that sets {KEY} in its own .vscode/settings.json still wins there."
        );
    }
    Ok(())
}
