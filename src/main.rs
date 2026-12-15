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
  node-x [--node=<range>] [node flags] <script> [args...]
  node-x --watch <script>                           rerun on save, installing new npm: imports
  node-x check [<file|dir>...]                      typecheck scripts with the newest TypeScript
  node-x cache [--force] [--no-types] <script>...   install a script's packages ahead of time
  node-x node install <range>                       download a Node ahead of time
  node-x node list                                  the Node installs node-x can see
  node-x versions [--all] <package>                 a package's versions, latest first
  node-x setup vscode [--remove] [--dry-run]        turn the editor setup on or off
  node-x tsdk                                       print the folder typescript.tsdk points at
  node-x clean                                      delete installed packages and TypeScript
  node-x --version

in a script:
  #!/usr/bin/env -S node-x --node=24
  import chalk from 'npm:chalk@6.0.1'

env:
  NODE_X_CACHE_DIR       where packages and downloaded Node builds go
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
                paths::cache_root().join("check"),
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
    /// `--web` in the shebang: browser code.
    web: bool,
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
    let req = node_range.as_deref().map(NodeReq::parse).transpose()?;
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
        web: sb.web,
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

/// Is `v` at least the given release on its major line, or on a newer major
/// than all of them? `since(v, &[(22, 15), (23, 5)])` is 22.15+, 23.5+, 24+.
fn since(v: &semver::Version, firsts: &[(u64, u64)]) -> bool {
    firsts
        .iter()
        .any(|&(maj, min)| v.major == maj && v.minor >= min)
        || firsts.last().is_some_and(|&(maj, _)| v.major > maj)
}

/// Flags this node needs to run TypeScript, or an error if it can't.
fn ts_flags(v: &semver::Version) -> Result<Vec<String>, String> {
    if !since(v, &[(22, 6)]) {
        return Err(format!(
            "Node {v} can't run TypeScript directly, it needs 22.6 or newer (try --node=24)"
        ));
    }
    if since(v, &[(22, 18), (23, 6)]) {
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
    let has_hooks = since(v, &[(22, 15), (23, 5)]);
    let has_flag = since(v, &[(20, 11), (21, 3)]);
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

fn hook_path() -> Result<PathBuf, String> {
    let digest = paths::hex(&Sha256::digest(HOOK.as_bytes())[..6]);
    let p = paths::cache_root()
        .join("runtime")
        .join(format!("hook-{digest}.mjs"));
    if !p.is_file() {
        paths::write_atomic(&p, HOOK)?;
    }
    Ok(p)
}

const WEB_URL: &str = "https://node-x.dev/web/";

/// Does the script's shebang say `--web`? Unreadable files are left to `prepare`.
fn is_web(p: &Path) -> bool {
    fs::read_to_string(p).is_ok_and(|s| script::parse_shebang(&s).web)
}

fn cmd_run(args: &[String]) -> Result<ExitCode, String> {
    let (cli, used) = script::parse_flags(args);
    let Some(script_arg) = args.get(used) else {
        return Err("no script given (try node-x --help)".into());
    };
    let script_path = PathBuf::from(script_arg);
    if cli.web || is_web(&script_path) {
        // Browser code: nothing to run it in here. Exit 1, it didn't run.
        eprintln!(
            "node-x: {} is browser code (--web), Node can't run it. Open it in node-x web: {WEB_URL}",
            script_path.display()
        );
        return Ok(ExitCode::from(1));
    }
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
    // node-x scripts the entry imports by path get their pins installed by
    // the hook, with this binary, the first time they're imported.
    cmd.env("NODE_X_DEPS_ROOT", paths::deps_dir("x").parent().unwrap());
    if let Ok(me) = env::current_exe() {
        cmd.env("NODE_X_BIN", me);
    }
    if is_watch(&p.node_flags) {
        // Node reruns the script on save with this same environment, so the
        // hook rescans the pins itself and installs new ones.
        cmd.env("NODE_X_WATCH", "1");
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

/// The range of `--node=<range>` or `--node <range>` at `args[*i]`, moving
/// `i` onto its last part.
fn node_flag(args: &[String], i: &mut usize) -> Result<String, String> {
    if let Some(v) = args[*i].strip_prefix("--node=") {
        return Ok(v.to_string());
    }
    *i += 1;
    match args.get(*i) {
        Some(v) if args[*i - 1] == "--node" => Ok(v.clone()),
        _ => Err(format!("{} needs a range, like --node=24", args[*i - 1])),
    }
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
            // What a run does: install scripts run now (the hook uses it).
            "--scripts" => run_scripts = true,
            a if a.starts_with("--node") => cli.node = Some(node_flag(args, &mut i)?),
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
            a if a.starts_with("--node") => range = Some(node_flag(args, &mut i)?),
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
    let req = range.as_deref().map(NodeReq::parse).transpose()?;
    let node = node::find(req.as_ref())?;
    install::ensure_node_types(&node, range.as_deref(), false)?;
    if !pins.is_empty() {
        let hash = script::pins_hash(&pins);
        let deps = install::ensure(&pins, &hash, &node, false, false)?;
        install::ensure_types(&deps, &pins, &node, false)?;
    }
    Ok(ExitCode::SUCCESS)
}

fn cmd_node(args: &[String]) -> Result<ExitCode, String> {
    match args.first().map(String::as_str) {
        Some("install") => {
            let raw = args.get(1).ok_or("usage: node-x node install <range>")?;
            let n = download::install(download::Want::Range(&NodeReq::parse(raw)?), None)?;
            println!("{}", n.bin.display());
            Ok(ExitCode::SUCCESS)
        }
        Some("list") => {
            let mut all = node::scan_installs();
            all.sort_by(|a, b| b.version.cmp(&a.version));
            for n in node::path_node().into_iter().chain(all) {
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
        assert!(ts_flags(&v("23.5.0")).unwrap().len() == 2);
        assert_eq!(typeless_flag(&v("20.10.0")), None);
        assert!(typeless_flag(&v("20.11.0")).is_some());
        assert!(typeless_flag(&v("22.14.0")).is_some());
        assert_eq!(typeless_flag(&v("22.15.0")), None);
        assert!(typeless_flag(&v("23.4.0")).is_some());
        assert_eq!(typeless_flag(&v("24.0.0")), None);
    }

    #[test]
    fn urls() {
        assert_eq!(file_url(Path::new("/a b/c.mjs")), "file:///a%20b/c.mjs");
        assert_eq!(file_url(Path::new("C:\\x\\h.mjs")), "file:///C:/x/h.mjs");
    }
}
