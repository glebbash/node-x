mod check;
mod download;
mod install;
mod jsonc;
mod node;
mod paths;
mod script;
mod typescript;
mod versions;
mod vscode;

use node::{NodeInstall, NodeReq};
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

const HOOK: &str = include_str!("../js/hook.mjs");
const VERSION: &str = env!("CARGO_PKG_VERSION");

const HELP: &str = "\
node-x: run single-file Node scripts with pinned npm imports

usage:
  node-x [--node=<range>] [--ts=<version>] [node flags] <script.js|ts> [args...]
  node-x check [--ts=<version>] [<file|dir>...]     typecheck scripts (a folder: every file with a node-x shebang)
  node-x --watch <script>                           rerun on save (new npm: imports get installed)
  node-x cache [--force] [--no-types] <script>...   install a script's pins ahead of time
                                                    (install scripts wait for the first run)
  node-x node install <range>                       download an official Node build into node-x's cache
  node-x node list                                  show the Node installs node-x can see
  node-x versions [--all] <package>                 list a package's versions, latest first
  node-x setup vscode [--remove] [--dry-run]        point VS Code/Cursor at the node-x TypeScript server
  node-x tsdk                                       print the TypeScript server folder (typescript.tsdk)
  node-x ts [<version>]                             install a TypeScript (default: the one the editor uses) and print it
  node-x clean                                      delete installed deps and TypeScript
  node-x --version

in a script:
  #!/usr/bin/env -S node-x --node=24 --ts=6     (--ts is optional: the TypeScript the editor and check use)
  import chalk from \"npm:chalk@5.4.1\"

env:
  NODE_X_CACHE_DIR       where deps and downloaded Node builds go
  NODE_X_DOWNLOAD_NODE=1 download a matching Node when none is installed
  NODE_X_NODE_MIRROR     Node download mirror (default https://nodejs.org/dist)
";

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match real_main(args) {
        Ok(code) => code,
        Err(msg) => {
            eprintln!("node-x: {msg}");
            ExitCode::from(1)
        }
    }
}

fn real_main(args: Vec<String>) -> Result<ExitCode, String> {
    let first = args.first().map(String::as_str);
    match first {
        None | Some("help" | "--help" | "-h") => {
            print!("{HELP}");
            Ok(ExitCode::SUCCESS)
        }
        Some("--version" | "-V" | "version") => {
            println!("node-x {VERSION}");
            Ok(ExitCode::SUCCESS)
        }
        Some("cache") => cmd_cache(&args[1..]),
        Some("check") => check::cmd(&args[1..]),
        Some("ts") => cmd_ts(&args[1..]),
        Some("prefetch") => cmd_prefetch(&args[1..]),
        Some("node") => cmd_node(&args[1..]),
        Some("versions") => versions::cmd(&args[1..]),
        Some("setup") => match args.get(1).map(String::as_str) {
            Some("vscode") => vscode::setup(&args[2..]).map(|_| ExitCode::SUCCESS),
            _ => Err("usage: node-x setup vscode [--remove] [--dry-run]".into()),
        },
        Some("tsdk") => {
            println!("{}", vscode::write_tsdk(false)?.display());
            Ok(ExitCode::SUCCESS)
        }
        Some("clean") => {
            for d in [
                paths::cache_root().join("deps"),
                paths::types_dir(),
                paths::cache_root().join("typescript"),
            ] {
                if d.exists() {
                    fs::remove_dir_all(&d).map_err(|e| format!("removing {}: {e}", d.display()))?;
                }
                eprintln!("node-x: removed {}", d.display());
            }
            Ok(ExitCode::SUCCESS)
        }
        Some("run") => cmd_run(&args[1..]),
        _ => cmd_run(&args),
    }
}

/// A range or tag (`^1.6.0`, `latest`) would be installed once and then
/// never move, so a script says the exact version it runs.
fn not_exact(pin: &script::Pin) -> String {
    let name = &pin.name;
    let mut msg = format!(
        "\"npm:{name}@{}\" isn't an exact version, and node-x would keep whatever it installed first. Pin one",
        pin.spec
    );
    match versions::fetch(name)
        .ok()
        .and_then(|v| versions::resolve(&v, &pin.spec))
    {
        Some(v) => msg += &format!(", like \"npm:{name}@{v}\""),
        None => msg += &format!(" (see `node-x versions {name}`)"),
    }
    msg
}

struct Prepared {
    script: PathBuf,
    node: NodeInstall,
    node_range: Option<String>,
    node_flags: Vec<String>,
    deps: Option<PathBuf>,
    pins: Vec<script::Pin>,
}

fn prepare(
    script_path: &Path,
    cli: &script::Shebang,
    force: bool,
    scripts: bool,
) -> Result<Prepared, String> {
    let source = fs::read_to_string(script_path)
        .map_err(|e| format!("can't read {}: {e}", script_path.display()))?;
    let sb = script::parse_shebang(&source);
    let pins = script::scan_pins(&source).map_err(|e| format!("{}: {e}", script_path.display()))?;
    for pin in &pins {
        if semver::Version::parse(&pin.spec).is_err() {
            return Err(format!("{}: {}", script_path.display(), not_exact(pin)));
        }
    }
    let node_range = cli.node.clone().or(sb.node.clone());
    let req = match &node_range {
        Some(r) => Some(NodeReq::parse(r)?),
        None => None,
    };
    let node = node::find(req.as_ref())?;
    let deps = if pins.is_empty() {
        None
    } else {
        let hash = script::pins_hash(&pins);
        Some(install::ensure(&pins, &hash, &node, force, scripts)?)
    };
    let mut node_flags = sb.node_flags;
    node_flags.extend(cli.node_flags.iter().cloned());
    Ok(Prepared {
        script: script_path.to_path_buf(),
        node,
        node_range,
        node_flags,
        deps,
        pins,
    })
}

fn is_watch(node_flags: &[String]) -> bool {
    node_flags
        .iter()
        .any(|f| f == "--watch" || f.starts_with("--watch-path"))
}

fn is_ts(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|e| e.to_str()),
        Some("ts" | "mts" | "cts")
    )
}

/// Flags this node needs to run TypeScript, or an error if it can't.
fn ts_flags(v: &semver::Version) -> Result<Vec<String>, String> {
    let (maj, min) = (v.major, v.minor);
    if maj < 22 || (maj == 22 && min < 6) {
        return Err(format!(
            "Node {v} can't run TypeScript directly, it needs 22.6 or newer (try --node=24)"
        ));
    }
    let unflagged = (maj == 22 && min >= 18) || (maj == 23 && min >= 6) || maj >= 24;
    if unflagged {
        Ok(vec![])
    } else {
        // Older 22.x/23.x need the flag and print a warning on every run.
        Ok(vec![
            "--experimental-strip-types".into(),
            "--disable-warning=ExperimentalWarning".into(),
        ])
    }
}

/// The hook tells Node whether each script file is ESM or CommonJS, so a
/// package.json nearby doesn't decide it. Before module.registerHooks
/// (22.15, 23.5) the entry can still be checked against that package.json,
/// so hide the warning it prints there. --disable-warning is 20.11+ / 21.3+.
fn typeless_flag(v: &semver::Version) -> Option<&'static str> {
    let (maj, min) = (v.major, v.minor);
    let has_hooks = (maj == 22 && min >= 15) || (maj == 23 && min >= 5) || maj >= 24;
    let has_flag = (maj == 20 && min >= 11) || (maj == 21 && min >= 3) || maj >= 22;
    (has_flag && !has_hooks).then_some("--disable-warning=MODULE_TYPELESS_PACKAGE_JSON")
}

fn file_url(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let mut out = String::from(if s.starts_with('/') {
        "file://"
    } else {
        "file:///"
    });
    for c in s.chars() {
        match c {
            ' ' => out.push_str("%20"),
            '%' => out.push_str("%25"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            _ => out.push(c),
        }
    }
    out
}

/// A folder in `<cache>/runtime` named after what goes in it, so a new
/// node-x never runs an old copy.
fn runtime_dir(name: &str, contents: &[&str]) -> Result<PathBuf, String> {
    let mut h = Sha256::new();
    for c in contents {
        h.update(c.as_bytes());
    }
    let digest: String = h
        .finalize()
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect();
    let dir = paths::cache_root()
        .join("runtime")
        .join(format!("{name}-{digest}"));
    fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    Ok(dir)
}

fn hook_path() -> Result<PathBuf, String> {
    let digest: String = Sha256::digest(HOOK.as_bytes())
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect();
    let dir = paths::cache_root().join("runtime");
    let p = dir.join(format!("hook-{digest}.mjs"));
    if !p.is_file() {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let tmp = dir.join(format!(".hook-{}.tmp", std::process::id()));
        fs::write(&tmp, HOOK).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    }
    Ok(p)
}

fn cmd_run(args: &[String]) -> Result<ExitCode, String> {
    let (cli, used) = script::parse_flags(args);
    let Some(script_arg) = args.get(used) else {
        return Err("no script given (try node-x --help)".into());
    };
    let script_path = PathBuf::from(script_arg);
    let p = prepare(&script_path, &cli, false, true)?;

    let mut cmd = Command::new(&p.node.bin);
    if is_ts(&p.script) {
        cmd.args(ts_flags(&p.node.version)?);
    }
    cmd.args(typeless_flag(&p.node.version));
    cmd.args(&p.node_flags);
    // The hook also runs for scripts without pins: it's what tells you that a
    // helper file can't have npm: imports of its own.
    cmd.arg("--import").arg(file_url(&hook_path()?));
    match &p.deps {
        Some(deps) => cmd.env("NODE_X_DEPS", deps),
        None => cmd.env_remove("NODE_X_DEPS"),
    };
    if is_watch(&p.node_flags) {
        // Node reruns the script on save with this same environment, so the
        // hook rescans the pins itself and installs new ones with this binary.
        cmd.env("NODE_X_WATCH", "1");
        cmd.env("NODE_X_DEPS_ROOT", paths::deps_dir("x").parent().unwrap());
        if let Ok(me) = env::current_exe() {
            cmd.env("NODE_X_BIN", me);
        }
    }
    cmd.arg(&p.script);
    cmd.args(&args[used + 1..]);
    exec(cmd, &p.node.bin)
}

#[cfg(unix)]
fn exec(mut cmd: Command, bin: &Path) -> Result<ExitCode, String> {
    use std::os::unix::process::CommandExt;
    let err = cmd.exec();
    Err(format!("couldn't start {}: {err}", bin.display()))
}

#[cfg(not(unix))]
fn exec(mut cmd: Command, bin: &Path) -> Result<ExitCode, String> {
    let status = cmd
        .status()
        .map_err(|e| format!("couldn't start {}: {e}", bin.display()))?;
    Ok(ExitCode::from(
        status.code().unwrap_or(1).clamp(0, 255) as u8
    ))
}

fn cmd_cache(args: &[String]) -> Result<ExitCode, String> {
    let mut force = false;
    let mut types = true;
    let mut quiet = false;
    let mut run_scripts = false;
    let mut scripts = vec![];
    let mut cli = script::Shebang::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--force" | "-f" => force = true,
            "--no-types" => types = false,
            "--quiet" | "-q" => quiet = true,
            // What a run does: install scripts run now (the watch hook uses it).
            "--scripts" => run_scripts = true,
            "--node" if i + 1 < args.len() => {
                i += 1;
                cli.node = Some(args[i].clone());
            }
            a if a.starts_with("--node=") => cli.node = Some(a[7..].to_string()),
            a if a.starts_with('-') => return Err(format!("unknown flag {a} for cache")),
            a => scripts.push(PathBuf::from(a)),
        }
        i += 1;
    }
    if scripts.is_empty() {
        return Err("usage: node-x cache [--force] [--no-types] [--quiet] <script>...".into());
    }
    for s in scripts {
        let p = prepare(&s, &cli, force, run_scripts)?;
        if types {
            install::ensure_node_types(&p.node, p.node_range.as_deref(), force)?;
        }
        match &p.deps {
            Some(deps) => {
                if types {
                    install::ensure_types(deps, &p.pins, &p.node, force)?;
                }
                if !quiet {
                    eprintln!("node-x: {} is ready ({})", s.display(), deps.display());
                }
            }
            None => eprintln!("node-x: {} has no npm: imports", s.display()),
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// What the editor plugin runs in the background while you write a script:
/// `node-x prefetch [--node=<range>] [name@version]...`. Gets the Node the
/// script asks for (downloading it if nothing installed fits), its types, and
/// the pins with their types. Install scripts wait for the first run.
fn cmd_prefetch(args: &[String]) -> Result<ExitCode, String> {
    let mut range = None;
    let mut pins = vec![];
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--node" if i + 1 < args.len() => {
                i += 1;
                range = Some(args[i].clone());
            }
            a if a.starts_with("--node=") => range = Some(a[7..].to_string()),
            a if a.starts_with('-') => return Err(format!("unknown flag {a} for prefetch")),
            a => {
                let (name, spec, _) = script::parse_specifier(a)?;
                if !pins.iter().any(|p: &script::Pin| p.name == name) {
                    pins.push(script::Pin { name, spec });
                }
            }
        }
        i += 1;
    }
    let req = match &range {
        Some(r) => Some(NodeReq::parse(r)?),
        None => None,
    };
    let node = match node::find(req.as_ref()) {
        Ok(n) => n,
        Err(e) => match &req {
            Some(r) => {
                eprintln!(
                    "node-x: nothing installed fits Node {}, downloading it",
                    r.raw
                );
                download::install(r)?
            }
            None => return Err(e),
        },
    };
    install::ensure_node_types(&node, range.as_deref(), false)?;
    if !pins.is_empty() {
        let hash = script::pins_hash(&pins);
        let deps = install::ensure(&pins, &hash, &node, false, false)?;
        install::ensure_types(&deps, &pins, &node, false)?;
    }
    Ok(ExitCode::SUCCESS)
}

/// `node-x ts [<version>]`: installs the TypeScript a `--ts` value (or none)
/// picks and prints its version and folder. The tsserver wrapper runs it in
/// the background to keep the editor's TypeScript current.
fn cmd_ts(args: &[String]) -> Result<ExitCode, String> {
    let req = match args {
        [] => None,
        [v] => Some(typescript::TsReq::parse(v.trim_start_matches("--ts="))?),
        _ => return Err("usage: node-x ts [<version>]".into()),
    };
    let ts = typescript::ensure(req.as_ref(), &node::find(None)?)?;
    println!("{} {}", ts.version, ts.dir.display());
    Ok(ExitCode::SUCCESS)
}

fn cmd_node(args: &[String]) -> Result<ExitCode, String> {
    match args.first().map(String::as_str) {
        Some("install") => {
            let raw = args.get(1).ok_or("usage: node-x node install <range>")?;
            let n = download::install(&NodeReq::parse(raw)?)?;
            println!("{}", n.bin.display());
            Ok(ExitCode::SUCCESS)
        }
        Some("list") => {
            if let Some(n) = node::path_node() {
                println!("{:<10} {:<8} {}", n.version, n.source, n.bin.display());
            }
            let mut all = node::scan_installs();
            all.sort_by(|a, b| b.version.cmp(&a.version));
            for n in all {
                println!("{:<10} {:<8} {}", n.version, n.source, n.bin.display());
            }
            Ok(ExitCode::SUCCESS)
        }
        _ => Err("usage: node-x node install <range> | node-x node list".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ts_flag_choice() {
        let v = |s| semver::Version::parse(s).unwrap();
        assert!(ts_flags(&v("20.10.0")).is_err());
        assert!(ts_flags(&v("22.5.0")).is_err());
        assert_eq!(
            ts_flags(&v("22.6.0")).unwrap()[0],
            "--experimental-strip-types"
        );
        assert!(ts_flags(&v("22.18.0")).unwrap().is_empty());
        assert!(ts_flags(&v("24.0.0")).unwrap().is_empty());
    }

    #[test]
    fn urls() {
        assert_eq!(file_url(Path::new("/a b/c.mjs")), "file:///a%20b/c.mjs");
        assert_eq!(file_url(Path::new("C:\\x\\h.mjs")), "file:///C:/x/h.mjs");
    }
}
