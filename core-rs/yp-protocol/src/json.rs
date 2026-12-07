//! Reading one JSON line the way `JSON.parse` would.

use serde::Deserialize;
use serde_json::Value;

/// Deepest nesting accepted. It bounds recursion on a hostile file.
pub const MAX_DEPTH: usize = 512;

/// A parsed line. `lossy` is set when an unpaired surrogate escape, which a Rust
/// string cannot hold, was read as U+FFFD.
#[derive(Debug)]
pub struct ParsedLine {
    pub value: Value,
    pub lossy: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum LineError {
    #[error("JSON nests deeper than {MAX_DEPTH} levels")]
    TooDeep,
    #[error("invalid JSON at column {column}")]
    Syntax { column: usize },
}

pub fn parse_line(line: &str) -> Result<ParsedLine, LineError> {
    if depth(line) > MAX_DEPTH {
        return Err(LineError::TooDeep);
    }
    let error = match strict(line) {
        Ok(value) => {
            return Ok(ParsedLine {
                value,
                lossy: false,
            });
        }
        Err(error) => error,
    };
    // `JSON.stringify` writes a split surrogate pair as `\udXXX`, which JavaScript reads back.
    replace_lone_surrogates(line)
        .and_then(|repaired| strict(&repaired).ok())
        .map(|value| ParsedLine { value, lossy: true })
        .ok_or(LineError::Syntax {
            column: error.column(),
        })
}

fn strict(line: &str) -> serde_json::Result<Value> {
    let mut reader = serde_json::Deserializer::from_str(line);
    reader.disable_recursion_limit();
    let value = Value::deserialize(&mut reader)?;
    reader.end()?;
    Ok(value)
}

fn depth(line: &str) -> usize {
    let (mut open, mut deepest, mut in_string, mut escaped) = (0usize, 0usize, false, false);
    for byte in line.bytes() {
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                open += 1;
                deepest = deepest.max(open);
            }
            b'}' | b']' => open = open.saturating_sub(1),
            _ => {}
        }
    }
    deepest
}

fn unit_at(bytes: &[u8], at: usize) -> Option<u16> {
    let escape = bytes.get(at..at + 6)?;
    if &escape[..2] != b"\\u" || !escape[2..].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(&escape[2..]).ok()?, 16).ok()
}

/// Returns the line with unpaired surrogate escapes replaced, or `None` if it has none.
fn replace_lone_surrogates(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut output = String::with_capacity(line.len());
    let (mut copied, mut at) = (0, 0);
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match unit_at(bytes, at) {
            Some(0xD800..=0xDBFF) if matches!(unit_at(bytes, at + 6), Some(0xDC00..=0xDFFF)) => {
                at += 12;
            }
            Some(0xD800..=0xDFFF) => {
                output.push_str(&line[copied..at]);
                output.push_str("\\ufffd");
                at += 6;
                copied = at;
            }
            // Step over the escaped character so that `\\ud800` is left alone.
            _ => {
                at += if bytes.get(at + 1).is_some_and(u8::is_ascii) {
                    2
                } else {
                    1
                }
            }
        }
    }
    if copied == 0 {
        return None;
    }
    output.push_str(&line[copied..]);
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpaired_surrogates_are_replaced_and_reported() {
        let parsed = parse_line(r#"{"a":"x\ud800y","b":"\udc00","c":"😀"}"#).unwrap();
        assert!(parsed.lossy);
        assert_eq!(parsed.value["a"], "x\u{fffd}y");
        assert_eq!(parsed.value["b"], "\u{fffd}");
        assert_eq!(parsed.value["c"], "\u{1f600}");
    }

    #[test]
    fn an_escaped_backslash_before_u_is_plain_text() {
        let parsed = parse_line(r#"{"a":"\\ud800"}"#).unwrap();
        assert!(!parsed.lossy);
        assert_eq!(parsed.value["a"], "\\ud800");
    }

    #[test]
    fn numbers_written_by_javascript_are_written_back_unchanged() {
        let line = r#"[0.1,0.30000000000000004,1.2345678901234566e-7,9007199254740991,-5]"#;
        let value = parse_line(line).unwrap().value;
        assert_eq!(serde_json::to_string(&value).unwrap(), line);
    }

    #[test]
    fn deep_nesting_is_read_up_to_the_limit() {
        let nested = |levels: usize| "[".repeat(levels) + &"]".repeat(levels);
        assert!(parse_line(&nested(MAX_DEPTH)).is_ok());
        assert!(matches!(
            parse_line(&nested(MAX_DEPTH + 1)),
            Err(LineError::TooDeep)
        ));
        assert!(parse_line(&format!("\"{}\"", "[".repeat(2000))).is_ok());
    }
}
