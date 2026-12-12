//! Reading a script: its shebang flags and its pinned `npm:` imports.
//! The pin scan and the hash are mirrored in js/ts-plugin.js, keep both in sync.

use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pin {
    pub name: String,
    pub spec: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Shebang {
    /// `--node=24` style version range.
    pub node: Option<String>,
    /// `--ts=6` style TypeScript version for the editor and `node-x check`.
    pub ts: Option<String>,
    /// Anything else that looks like a flag goes to node as is.
    pub node_flags: Vec<String>,
}

/// Is the first line a node-x shebang (`#!/usr/bin/env -S node-x ...`)?
/// The TS plugin has the same check.
pub fn is_node_x_line(first_line: &str) -> bool {
    first_line.starts_with("#!") && shebang_tokens(first_line).is_some()
}

#[cfg(test)]
fn is_node_x_shebang(first_line: &str) -> bool {
    is_node_x_line(first_line)
}

fn shebang_tokens(first_line: &str) -> Option<Vec<&str>> {
    let rest = first_line.strip_prefix("#!")?;
    let mut tokens = rest.split_whitespace();
    for t in tokens.by_ref() {
        let base = t.rsplit(['/', '\\']).next().unwrap_or(t);
        if base == "node-x" || base == "node-x.exe" {
            return Some(tokens.collect());
        }
    }
    None
}

pub fn parse_shebang(source: &str) -> Shebang {
    let first = source.lines().next().unwrap_or("");
    let Some(tokens) = shebang_tokens(first) else {
        return Shebang::default();
    };
    parse_flags(&tokens.iter().map(|s| s.to_string()).collect::<Vec<_>>()).0
}

/// Parses leading flags (from a shebang or the command line). Returns the
/// flags and how many args were consumed. Stops at the first non-flag.
pub fn parse_flags(args: &[String]) -> (Shebang, usize) {
    let mut out = Shebang::default();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            i += 1;
            break;
        }
        if !a.starts_with('-') {
            break;
        }
        if let Some(v) = a.strip_prefix("--node=") {
            out.node = Some(v.to_string());
        } else if a == "--node" && i + 1 < args.len() {
            i += 1;
            out.node = Some(args[i].clone());
        } else if let Some(v) = a.strip_prefix("--ts=") {
            out.ts = Some(v.to_string());
        } else if a == "--ts" && i + 1 < args.len() {
            i += 1;
            out.ts = Some(args[i].clone());
        } else {
            out.node_flags.push(a.clone());
        }
        i += 1;
    }
    (out, i)
}

/// Splits `name@spec/sub/path` (the part after `npm:`).
/// Returns (name, spec, subpath).
pub fn parse_specifier(rest: &str) -> Result<(String, String, Option<String>), String> {
    let bad = || format!("bad import \"npm:{rest}\"");
    let (name_end, scoped) = if let Some(after_at) = rest.strip_prefix('@') {
        let slash = after_at.find('/').ok_or_else(bad)? + 1;
        let tail = &rest[slash + 1..];
        let end = tail
            .find(['@', '/'])
            .map(|i| slash + 1 + i)
            .unwrap_or(rest.len());
        (end, true)
    } else {
        (rest.find(['@', '/']).unwrap_or(rest.len()), false)
    };
    let name = &rest[..name_end];
    let valid = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._~".contains(c))
    };
    let name_ok = if scoped {
        let (scope, pkg) = name[1..].split_once('/').ok_or_else(bad)?;
        valid(scope) && valid(pkg)
    } else {
        valid(name)
    };
    if !name_ok {
        return Err(bad());
    }
    let tail = &rest[name_end..];
    let Some(tail) = tail.strip_prefix('@') else {
        return Err(format!(
            "\"npm:{rest}\" has no version, pin it like \"npm:{name}@1.2.3\""
        ));
    };
    let (spec, sub) = match tail.find('/') {
        Some(i) => (&tail[..i], Some(tail[i + 1..].to_string())),
        None => (tail, None),
    };
    if spec.is_empty() {
        return Err(format!(
            "\"npm:{rest}\" has an empty version, pin it like \"npm:{name}@1.2.3\""
        ));
    }
    Ok((
        name.to_string(),
        spec.to_string(),
        sub.filter(|s| !s.is_empty()),
    ))
}

/// Finds every `npm:` string literal ('...', "...", or `...` without ${}).
/// Returns the pins sorted by name.
pub fn scan_pins(source: &str) -> Result<Vec<Pin>, String> {
    let mut by_name: BTreeMap<String, String> = BTreeMap::new();
    let bytes = source.as_bytes();
    let mut from = 0;
    while let Some(off) = source[from..].find("npm:") {
        let at = from + off;
        from = at + 4;
        if at == 0 {
            continue;
        }
        let quote = bytes[at - 1];
        if !matches!(quote, b'\'' | b'"' | b'`') {
            continue;
        }
        let Some(len) = source[at..].find(quote as char) else {
            continue;
        };
        let lit = &source[at + 4..at + len];
        if lit.is_empty() || lit.contains(|c: char| c.is_whitespace() || c == '$' || c == '\\') {
            continue;
        }
        let (name, spec, _) = parse_specifier(lit)?;
        match by_name.get(&name) {
            Some(prev) if *prev != spec => {
                return Err(format!(
                    "{name} is imported as both @{prev} and @{spec}, pick one version"
                ))
            }
            _ => {
                by_name.insert(name, spec);
            }
        }
    }
    Ok(by_name
        .into_iter()
        .map(|(name, spec)| Pin { name, spec })
        .collect())
}

/// Cache key for a pin set.
pub fn pins_hash(pins: &[Pin]) -> String {
    let mut lines: Vec<String> = pins
        .iter()
        .map(|p| format!("{}@{}", p.name, p.spec))
        .collect();
    lines.sort();
    let mut h = Sha256::new();
    h.update(b"node-x-deps-v1\n");
    for l in &lines {
        h.update(l.as_bytes());
        h.update(b"\n");
    }
    let digest = h.finalize();
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shebangs() {
        assert!(is_node_x_shebang("#!/usr/bin/env -S node-x --node=24"));
        assert!(is_node_x_shebang("#!/usr/bin/env node-x"));
        assert!(is_node_x_shebang("#!/home/me/.local/bin/node-x"));
        assert!(!is_node_x_shebang("#!/usr/bin/env node"));
        assert!(!is_node_x_shebang("// node-x"));
        let s = parse_shebang(
            "#!/usr/bin/env -S node-x --node=24 --max-old-space-size=100\nconsole.log(1)",
        );
        assert_eq!(s.node.as_deref(), Some("24"));
        assert_eq!(s.node_flags, vec!["--max-old-space-size=100"]);
        assert_eq!(s.ts, None);
        let s = parse_shebang("#!/usr/bin/env -S node-x --node=24 --ts=6\n");
        assert_eq!(s.ts.as_deref(), Some("6"));
        assert!(s.node_flags.is_empty());
        assert_eq!(parse_shebang("console.log(1)"), Shebang::default());
    }

    #[test]
    fn cli_flags() {
        let args: Vec<String> = ["--node", ">=22", "./a.ts", "--x"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let (f, n) = parse_flags(&args);
        assert_eq!(f.node.as_deref(), Some(">=22"));
        assert_eq!(n, 2);
    }

    #[test]
    fn specifiers() {
        assert_eq!(
            parse_specifier("chalk@5.4.1").unwrap(),
            ("chalk".into(), "5.4.1".into(), None)
        );
        assert_eq!(
            parse_specifier("lodash@4.17.21/chunk.js").unwrap(),
            ("lodash".into(), "4.17.21".into(), Some("chunk.js".into()))
        );
        assert_eq!(
            parse_specifier("@sindresorhus/slugify@2.2.1").unwrap(),
            ("@sindresorhus/slugify".into(), "2.2.1".into(), None)
        );
        assert_eq!(
            parse_specifier("@scope/pkg@^1.2/a/b").unwrap(),
            ("@scope/pkg".into(), "^1.2".into(), Some("a/b".into()))
        );
        assert!(parse_specifier("chalk").unwrap_err().contains("no version"));
        assert!(parse_specifier("@scope/pkg/x")
            .unwrap_err()
            .contains("no version"));
        assert!(parse_specifier("chalk@").is_err());
        assert!(parse_specifier("@scope").is_err());
    }

    #[test]
    fn scanning() {
        let src = r#"
import a from 'npm:chalk@5.4.1'
import type { X } from "npm:express@5.1.0"
const b = require(`npm:ms@2.1.3`)
const c = import(`npm:${dynamic}`)
const d = "npm:chalk@5.4.1/source/index.js"
const e = "not npm:thing"
"#;
        let pins = scan_pins(src).unwrap();
        let names: Vec<_> = pins
            .iter()
            .map(|p| format!("{}@{}", p.name, p.spec))
            .collect();
        assert_eq!(names, vec!["chalk@5.4.1", "express@5.1.0", "ms@2.1.3"]);
        assert!(scan_pins("'npm:a@1' 'npm:a@2'")
            .unwrap_err()
            .contains("both"));
    }

    #[test]
    fn hash_is_order_independent_and_stable() {
        let a = scan_pins("'npm:a@1' 'npm:b@2'").unwrap();
        let b = scan_pins("'npm:b@2' 'npm:a@1'").unwrap();
        assert_eq!(pins_hash(&a), pins_hash(&b));
        assert_eq!(pins_hash(&a).len(), 16);
        // Pinned so the JS plugin test can check it computes the same value.
        assert_eq!(pins_hash(&a), "aaf5ce127a465483");
    }
}
