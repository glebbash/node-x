//! Just enough JSONC (JSON with comments and trailing commas, what VS Code's
//! settings.json is) to set or remove one top-level key while leaving every
//! other byte, comments included, alone.

#[derive(Debug)]
struct Member {
    key: String,
    key_start: usize,
    value_start: usize,
    value_end: usize,
    comma: Option<usize>,
}

#[derive(Debug)]
struct Object {
    open: usize,
    close: usize,
    members: Vec<Member>,
}

struct P<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> P<'a> {
    fn err<T>(&self, what: &str) -> Result<T, String> {
        let line = self.s[..self.i.min(self.s.len())]
            .iter()
            .filter(|&&b| b == b'\n')
            .count()
            + 1;
        Err(format!("{what} at line {line}"))
    }

    fn skip(&mut self) -> Result<(), String> {
        loop {
            while self.i < self.s.len() && self.s[self.i].is_ascii_whitespace() {
                self.i += 1;
            }
            if self.s[self.i..].starts_with(b"//") {
                while self.i < self.s.len() && self.s[self.i] != b'\n' {
                    self.i += 1;
                }
            } else if self.s[self.i..].starts_with(b"/*") {
                let rest = &self.s[self.i + 2..];
                match rest.windows(2).position(|w| w == b"*/") {
                    Some(p) => self.i += 2 + p + 2,
                    None => return self.err("unclosed comment"),
                }
            } else {
                return Ok(());
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.s.get(self.i).copied()
    }

    fn string(&mut self) -> Result<(), String> {
        if self.peek() != Some(b'"') {
            return self.err("expected a string");
        }
        self.i += 1;
        while self.i < self.s.len() {
            match self.s[self.i] {
                b'\\' => self.i += 2,
                b'"' => {
                    self.i += 1;
                    return Ok(());
                }
                b'\n' => return self.err("newline in string"),
                _ => self.i += 1,
            }
        }
        self.err("unclosed string")
    }

    fn value(&mut self) -> Result<(), String> {
        match self.peek() {
            Some(b'"') => self.string(),
            Some(open @ (b'{' | b'[')) => {
                let close = if open == b'{' { b'}' } else { b']' };
                self.i += 1;
                loop {
                    self.skip()?;
                    match self.peek() {
                        None => return self.err("unclosed bracket"),
                        Some(c) if c == close => {
                            self.i += 1;
                            return Ok(());
                        }
                        Some(b',') => self.i += 1,
                        Some(b':') if open == b'{' => self.i += 1,
                        Some(_) => self.value()?,
                    }
                }
            }
            Some(_) => {
                let start = self.i;
                while self.i < self.s.len()
                    && !b",:{}[]\"/".contains(&self.s[self.i])
                    && !self.s[self.i].is_ascii_whitespace()
                {
                    self.i += 1;
                }
                if self.i == start {
                    return self.err("unexpected character");
                }
                Ok(())
            }
            None => self.err("expected a value"),
        }
    }
}

fn parse(text: &str) -> Result<Object, String> {
    let mut p = P {
        s: text.as_bytes(),
        i: 0,
    };
    p.skip()?;
    if p.peek() != Some(b'{') {
        return p.err("settings.json should be an object");
    }
    let open = p.i;
    p.i += 1;
    let mut members = Vec::new();
    loop {
        p.skip()?;
        match p.peek() {
            Some(b'}') => break,
            Some(b'"') => {}
            _ => return p.err("expected a key"),
        }
        let key_start = p.i;
        p.string()?;
        let key: String = serde_json::from_str(&text[key_start..p.i]).map_err(|e| e.to_string())?;
        p.skip()?;
        if p.peek() != Some(b':') {
            return p.err("expected ':'");
        }
        p.i += 1;
        p.skip()?;
        let value_start = p.i;
        p.value()?;
        let value_end = p.i;
        p.skip()?;
        let comma = if p.peek() == Some(b',') {
            p.i += 1;
            Some(p.i - 1)
        } else {
            None
        };
        members.push(Member {
            key,
            key_start,
            value_start,
            value_end,
            comma,
        });
        if comma.is_none() {
            p.skip()?;
            if p.peek() != Some(b'}') {
                return p.err("expected ',' or '}'");
            }
            break;
        }
    }
    let close = p.i;
    p.i += 1;
    p.skip()?;
    if p.i < p.s.len() {
        return p.err("extra text after the object");
    }
    Ok(Object {
        open,
        close,
        members,
    })
}

/// Current value of a top-level key, as raw JSON text.
pub fn get(text: &str, key: &str) -> Result<Option<String>, String> {
    if text.trim().is_empty() {
        return Ok(None);
    }
    let o = parse(text)?;
    Ok(o.members
        .iter()
        .rev()
        .find(|m| m.key == key)
        .map(|m| text[m.value_start..m.value_end].to_string()))
}

fn line_indent(text: &str, at: usize) -> &str {
    let line_start = text[..at].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let prefix = &text[line_start..at];
    if prefix.chars().all(|c| c == ' ' || c == '\t') && !prefix.is_empty() {
        prefix
    } else {
        "\t"
    }
}

/// Sets `key` to `value_json` (already-encoded JSON).
pub fn set(text: &str, key: &str, value_json: &str) -> Result<String, String> {
    let member = format!("{}: {}", serde_json::to_string(key).unwrap(), value_json);
    if text.trim().is_empty() {
        return Ok(format!("{{\n\t{member}\n}}\n"));
    }
    let o = parse(text)?;
    let mut out = text.to_string();
    if let Some(m) = o.members.iter().rev().find(|m| m.key == key) {
        out.replace_range(m.value_start..m.value_end, value_json);
    } else if let Some(last) = o.members.last() {
        let indent = line_indent(text, o.members[0].key_start).to_string();
        let mut p = o.close;
        while p > 0 && text.as_bytes()[p - 1].is_ascii_whitespace() {
            p -= 1;
        }
        let trailing = if last.comma.is_some() { "," } else { "" };
        out.insert_str(p, &format!("\n{indent}{member}{trailing}"));
        if last.comma.is_none() {
            out.insert(last.value_end, ',');
        }
    } else {
        let inner = &text[o.open + 1..o.close];
        if inner.trim().is_empty() {
            out.replace_range(o.open + 1..o.close, &format!("\n\t{member}\n"));
        } else {
            let mut p = o.close;
            while p > 0 && text.as_bytes()[p - 1].is_ascii_whitespace() {
                p -= 1;
            }
            out.insert_str(p, &format!("\n\t{member}"));
        }
    }
    parse(&out).map_err(|e| format!("edit produced bad JSON ({e}), not saving"))?;
    Ok(out)
}

/// Removes every top-level `key`. Returns None when it wasn't there.
pub fn remove(text: &str, key: &str) -> Result<Option<String>, String> {
    if text.trim().is_empty() {
        return Ok(None);
    }
    let mut out = text.to_string();
    let mut changed = false;
    loop {
        let o = parse(&out)?;
        let Some(idx) = o.members.iter().position(|m| m.key == key) else {
            break;
        };
        let m = &o.members[idx];
        let bytes = out.as_bytes();
        let mut start = m.key_start;
        while start > 0 && (bytes[start - 1] == b' ' || bytes[start - 1] == b'\t') {
            start -= 1;
        }
        if start > 0 && bytes[start - 1] == b'\n' {
            start -= 1;
            if start > 0 && bytes[start - 1] == b'\r' {
                start -= 1;
            }
        }
        match m.comma {
            Some(c) => out.replace_range(start..c + 1, ""),
            None if idx > 0 => {
                let prev_comma = o.members[idx - 1].comma.unwrap();
                out.replace_range(prev_comma..m.value_end, "");
            }
            None => out.replace_range(start..m.value_end, ""),
        }
        changed = true;
    }
    if !changed {
        return Ok(None);
    }
    parse(&out).map_err(|e| format!("edit produced bad JSON ({e}), not saving"))?;
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    const V: &str = "\"/x/tsdk/lib\"";

    #[test]
    fn set_into_empty() {
        assert_eq!(set("", "k", V).unwrap(), "{\n\t\"k\": \"/x/tsdk/lib\"\n}\n");
        assert_eq!(set("{}", "k", V).unwrap(), "{\n\t\"k\": \"/x/tsdk/lib\"\n}");
        assert_eq!(
            set("{\n}\n", "k", V).unwrap(),
            "{\n\t\"k\": \"/x/tsdk/lib\"\n}\n"
        );
    }

    #[test]
    fn set_appends_keeping_comments() {
        let src = "// my settings\n{\n    \"editor.fontSize\": 14, // big\n    /* theme */ \"workbench.colorTheme\": \"Dark\"\n}\n";
        let out = set(src, "typescript.tsdk", V).unwrap();
        assert_eq!(
            out,
            "// my settings\n{\n    \"editor.fontSize\": 14, // big\n    /* theme */ \"workbench.colorTheme\": \"Dark\",\n    \"typescript.tsdk\": \"/x/tsdk/lib\"\n}\n"
        );
    }

    #[test]
    fn set_with_trailing_comma_and_nested() {
        let src = "{\n\t\"a\": {\"b\": [1, 2, {\"c\": \"}\"}]},\n}";
        let out = set(src, "k", V).unwrap();
        assert_eq!(
            out,
            "{\n\t\"a\": {\"b\": [1, 2, {\"c\": \"}\"}]},\n\t\"k\": \"/x/tsdk/lib\",\n}"
        );
    }

    #[test]
    fn set_replaces_existing() {
        let src = "{\n  \"typescript.tsdk\": \"old\", // keep this\n  \"x\": true\n}";
        let out = set(src, "typescript.tsdk", V).unwrap();
        assert_eq!(
            out,
            "{\n  \"typescript.tsdk\": \"/x/tsdk/lib\", // keep this\n  \"x\": true\n}"
        );
        assert_eq!(get(&out, "typescript.tsdk").unwrap().unwrap(), V);
    }

    #[test]
    fn set_after_line_comment() {
        let src = "{\n\t\"a\": 1 // note\n}";
        let out = set(src, "k", "2").unwrap();
        assert_eq!(out, "{\n\t\"a\": 1, // note\n\t\"k\": 2\n}");
    }

    #[test]
    fn remove_key() {
        assert_eq!(
            remove("{\n\t\"a\": 1,\n\t\"k\": 2,\n\t\"b\": 3\n}", "k")
                .unwrap()
                .unwrap(),
            "{\n\t\"a\": 1,\n\t\"b\": 3\n}"
        );
        assert_eq!(
            remove("{\n\t\"a\": 1,\n\t\"k\": 2\n}", "k")
                .unwrap()
                .unwrap(),
            "{\n\t\"a\": 1\n}"
        );
        assert_eq!(remove("{\n\t\"k\": 2\n}", "k").unwrap().unwrap(), "{\n}");
        assert!(remove("{\"a\": 1}", "k").unwrap().is_none());
    }

    #[test]
    fn rejects_garbage() {
        assert!(set("[1,2]", "k", V).is_err());
        assert!(set("{\"a\": 1", "k", V).is_err());
        assert!(set("{\"a\" 1}", "k", V).is_err());
        assert!(set("{\"a\": 1} {}", "k", V).is_err());
    }
}
