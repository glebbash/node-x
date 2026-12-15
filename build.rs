// `cargo web-cli` (an alias in .cargo/config.toml) builds src/script.rs to wasm for node-x web
// (site/web/core) and puts it at site/web/extensions/node-x/core/script.wasm, which is committed
// and used by the site build. Any other build, `cargo install` included, does nothing here.
// Needs `rustup target add wasm32-unknown-unknown`.

use std::path::Path;
use std::process::Command;

const TARGET: &str = "wasm32-unknown-unknown";

fn main() {
    println!("cargo:rerun-if-env-changed=NODE_X_WEB_CLI");
    if std::env::var_os("NODE_X_WEB_CLI").is_none() {
        return;
    }
    let crate_dir = Path::new("site/web/core");
    for input in [
        "src/script.rs",
        "site/web/core/lib.rs",
        "site/web/core/Cargo.toml",
        "site/web/core/Cargo.lock",
    ] {
        println!("cargo:rerun-if-changed={input}");
    }
    assert!(
        has_wasm_target(),
        "no wasm target, run: rustup target add {TARGET}"
    );

    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let status = Command::new(cargo)
        .args(["build", "--release", "--target", TARGET])
        .current_dir(crate_dir)
        // flags and target dir meant for node-x itself
        .env_remove("CARGO_ENCODED_RUSTFLAGS")
        .env_remove("RUSTFLAGS")
        .env_remove("CARGO_TARGET_DIR")
        .env_remove("CARGO_BUILD_TARGET")
        .status()
        .expect("run cargo for site/web/core");
    assert!(status.success(), "building site/web/core failed");

    let built = crate_dir.join("target/wasm32-unknown-unknown/release/node_x_play_core.wasm");
    let out = Path::new("site/web/extensions/node-x/core/script.wasm");
    let wasm = std::fs::read(&built).expect("read the built wasm");
    if std::fs::read(out).ok().as_deref() != Some(&wasm[..]) {
        std::fs::write(out, wasm).expect("write script.wasm");
    }
}

fn has_wasm_target() -> bool {
    let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".into());
    let Ok(out) = Command::new(rustc).args(["--print", "sysroot"]).output() else {
        return false;
    };
    let sysroot = String::from_utf8_lossy(&out.stdout);
    Path::new(sysroot.trim())
        .join("lib/rustlib")
        .join(TARGET)
        .exists()
}
