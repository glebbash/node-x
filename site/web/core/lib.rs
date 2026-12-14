//! node-x web's copy of node-x's script rules: the same source file the
//! CLI is built from (src/script.rs), compiled to wasm so the browser parses
//! shebangs and `npm:` pins, hashes them and words the errors exactly like
//! the binary does.
//!
//! The interface is one call: `analyze(ptr, len)` takes a UTF-8 script and
//! returns a pointer to a length-prefixed UTF-8 JSON result (see below).

#[allow(dead_code)]
#[path = "../../../src/script.rs"]
mod script;

use std::fmt::Write;

fn json_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// `{ nodeX, node, web, flags, pins: [{name, spec}], hash, error }`. `error` is the
/// binary's message for a bad or conflicting pin, or for a pin that isn't an
/// exact version (the binary also suggests one, which needs the registry).
fn analyze_str(source: &str) -> String {
    let first = source.lines().next().unwrap_or("");
    let sb = script::parse_shebang(source);
    let mut out = String::from("{\"nodeX\":");
    out.push_str(if script::is_node_x_line(first) { "true" } else { "false" });
    out.push_str(",\"node\":");
    match &sb.node {
        Some(n) => json_str(&mut out, n),
        None => out.push_str("null"),
    }
    out.push_str(if sb.web { ",\"web\":true" } else { ",\"web\":false" });
    out.push_str(",\"flags\":[");
    for (i, f) in sb.node_flags.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_str(&mut out, f);
    }
    out.push_str("],\"pins\":[");
    let (pins, mut error) = match script::scan_pins(source) {
        Ok(p) => (p, None),
        Err(e) => (vec![], Some(e)),
    };
    for (i, p) in pins.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        json_str(&mut out, &p.name);
        out.push_str(",\"spec\":");
        json_str(&mut out, &p.spec);
        out.push('}');
    }
    out.push_str("],\"hash\":");
    if pins.is_empty() {
        out.push_str("null");
    } else {
        json_str(&mut out, &script::pins_hash(&pins));
    }
    if error.is_none() {
        // Same check and wording as `prepare` in src/main.rs.
        if let Some(p) = pins.iter().find(|p| semver::Version::parse(&p.spec).is_err()) {
            error = Some(format!(
                "\"npm:{}@{}\" isn't an exact version, and node-x would keep whatever it installed first. Pin one",
                p.name, p.spec
            ));
        }
    }
    out.push_str(",\"error\":");
    match &error {
        Some(e) => json_str(&mut out, e),
        None => out.push_str("null"),
    }
    out.push('}');
    out
}

/// Parses command-line flags the way the binary does: returns
/// `{ node, web, flags, used }` for a NUL-separated argument list.
fn flags_str(args: &str) -> String {
    let args: Vec<String> = if args.is_empty() {
        vec![]
    } else {
        args.split('\0').map(String::from).collect()
    };
    let (sb, used) = script::parse_flags(&args);
    let mut out = String::from("{\"node\":");
    match &sb.node {
        Some(n) => json_str(&mut out, n),
        None => out.push_str("null"),
    }
    out.push_str(if sb.web { ",\"web\":true" } else { ",\"web\":false" });
    out.push_str(",\"flags\":[");
    for (i, f) in sb.node_flags.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_str(&mut out, f);
    }
    let _ = write!(out, "],\"used\":{used}}}");
    out
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, cap: usize) {
    drop(Vec::from_raw_parts(ptr, 0, cap.max(1)));
}

/// Result: 4 little-endian bytes of length, then the JSON. Free with
/// `dealloc(ptr, len + 4)`.
fn respond(s: String) -> *mut u8 {
    let mut v = Vec::with_capacity(s.len() + 4);
    v.extend_from_slice(&(s.len() as u32).to_le_bytes());
    v.extend_from_slice(s.as_bytes());
    let mut v = v.into_boxed_slice().into_vec();
    v.shrink_to_fit();
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

unsafe fn input(ptr: *mut u8, len: usize) -> String {
    let v = Vec::from_raw_parts(ptr, len, len.max(1));
    String::from_utf8_lossy(&v).into_owned()
}

#[no_mangle]
pub unsafe extern "C" fn analyze(ptr: *mut u8, len: usize) -> *mut u8 {
    respond(analyze_str(&input(ptr, len)))
}

#[no_mangle]
pub unsafe extern "C" fn parse_flags(ptr: *mut u8, len: usize) -> *mut u8 {
    respond(flags_str(&input(ptr, len)))
}
