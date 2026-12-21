//! Tool arguments while they are still arriving: `utils/json-parse.js` and the parts of
//! the `partial-json` package it uses.

use serde_json::{Map, Value, json};

use crate::js;

/// Always returns a value: `{}` when nothing can be recovered.
pub fn parse_streaming_json(text: &str) -> Value {
    if text.trim().is_empty() {
        return json!({});
    }
    parse_with_repair(text)
        .or_else(|| {
            let partial = parse_partial(text).or_else(|| parse_partial(&repair(text)))?;
            Some(if partial.is_null() {
                json!({})
            } else {
                partial
            })
        })
        .unwrap_or_else(|| json!({}))
}

pub(crate) fn parse_with_repair(text: &str) -> Option<Value> {
    js::parse(text).or_else(|| js::parse(&repair(text)))
}

/// Escapes raw control characters and doubles stray backslashes inside strings.
fn repair(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let (mut index, mut in_string) = (0, false);
    while index < chars.len() {
        let c = chars[index];
        index += 1;
        if !in_string || c == '"' {
            out.push(c);
            in_string ^= c == '"';
        } else if c == '\\' {
            match chars.get(index) {
                Some('u')
                    if chars
                        .get(index + 1..index + 5)
                        .is_some_and(|hex| hex.iter().all(char::is_ascii_hexdigit)) =>
                {
                    out.push('\\');
                    out.extend(&chars[index..index + 5]);
                    index += 5;
                }
                Some(&next) if "\"\\/bfnrtu".contains(next) => {
                    out.push('\\');
                    out.push(next);
                    index += 1;
                }
                _ => out.push_str("\\\\"),
            }
        } else {
            match c {
                '\u{8}' => out.push_str("\\b"),
                '\u{c}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if c < ' ' => out.push_str(&format!("\\u{:04x}", u32::from(c))),
                c => out.push(c),
            }
        }
    }
    out
}

/// Deepest nesting recovered from a half-written value. It bounds the recursion.
const MAX_NESTING: usize = 256;

struct Partial<'a> {
    text: &'a str,
    index: usize,
}

fn parse_partial(text: &str) -> Option<Value> {
    Partial {
        text: text.trim(),
        index: 0,
    }
    .value(0)
}

impl Partial<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.index).copied()
    }

    fn skip_blank(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.index += 1;
        }
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        self.skip_blank();
        match self.peek()? {
            b'"' => self.string(),
            b'{' if depth < MAX_NESTING => Some(self.object(depth + 1)),
            b'[' if depth < MAX_NESTING => Some(self.array(depth + 1)),
            b'{' | b'[' => None,
            _ => self.literal().or_else(|| self.number()),
        }
    }

    fn literal(&mut self) -> Option<Value> {
        let rest = &self.text.as_bytes()[self.index..];
        // Not-a-number and the infinities serialize as null in JavaScript.
        let words = [
            ("null", Value::Null),
            ("true", Value::Bool(true)),
            ("false", Value::Bool(false)),
            ("Infinity", Value::Null),
            ("-Infinity", Value::Null),
            ("NaN", Value::Null),
        ];
        for (word, value) in words {
            let word = word.as_bytes();
            let cut_off = rest.len() < word.len()
                && word.starts_with(rest)
                && !(word[0] == b'-' && rest.len() < 2);
            if rest.starts_with(word) || cut_off {
                self.index += word.len().min(rest.len());
                return Some(value);
            }
        }
        None
    }

    fn string(&mut self) -> Option<Value> {
        let bytes = self.text.as_bytes();
        let start = self.index;
        if bytes.get(start) != Some(&b'"') {
            return None;
        }
        self.index += 1;
        let mut escape = false;
        while let Some(&byte) = bytes.get(self.index) {
            if byte == b'"' && !(escape && bytes[self.index - 1] == b'\\') {
                self.index += 1;
                return js::parse(&self.text[start..self.index]);
            }
            escape = byte == b'\\' && !escape;
            self.index += 1;
        }
        let end = self.index - usize::from(escape);
        let close = |end: usize| js::parse(&format!("{}\"", &self.text[start..end]));
        // A cut escape sequence is dropped from its backslash on.
        close(end).or_else(|| close(start + self.text[start..].rfind('\\')?))
    }

    fn object(&mut self, depth: usize) -> Value {
        self.index += 1;
        let mut fields = Map::new();
        loop {
            self.skip_blank();
            match self.peek() {
                Some(b'}') => break,
                None => return Value::Object(fields),
                _ => {}
            }
            let Some(Value::String(key)) = self.string() else {
                return Value::Object(fields);
            };
            self.skip_blank();
            if self.peek() != Some(b':') {
                return Value::Object(fields);
            }
            self.index += 1;
            let Some(value) = self.value(depth) else {
                return Value::Object(fields);
            };
            fields.insert(key, value);
            self.skip_blank();
            if self.peek() == Some(b',') {
                self.index += 1;
            }
        }
        self.index += 1;
        Value::Object(fields)
    }

    fn array(&mut self, depth: usize) -> Value {
        self.index += 1;
        let mut items = Vec::new();
        while self.peek() != Some(b']') {
            let Some(value) = self.value(depth) else {
                return Value::Array(items);
            };
            items.push(value);
            self.skip_blank();
            if self.peek() == Some(b',') {
                self.index += 1;
            }
        }
        self.index += 1;
        Value::Array(items)
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.index;
        if start == 0 {
            if self.text == "-" {
                return None;
            }
            self.index = self.text.len();
            return js::parse(self.text).or_else(|| {
                let exponent = self.text.rfind(['e', 'E'])?;
                js::parse(&self.text[..exponent])
            });
        }
        if self.peek() == Some(b'-') {
            self.index += 1;
        }
        while self.peek().is_some_and(|b| !b",]}".contains(&b)) {
            self.index += 1;
        }
        let word = self.text.get(start..self.index)?;
        js::parse(word).or_else(|| {
            let exponent = word.rfind(['e', 'E'])?;
            js::parse(&word[..exponent])
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Expected values are what `parseStreamingJson` returns for the same input.
    #[test]
    fn matches_the_javascript_parser_on_cut_off_and_broken_arguments() {
        let cases = [
            ("", json!({})),
            (r#"{"path":"a/b"#, json!({"path":"a/b"})),
            (r#"{"a":1,"b":[true,fal"#, json!({"a":1,"b":[true,false]})),
            (r#"{"a":"x\"#, json!({"a":"x"})),
            (r#"{"a":12"#, json!({"a":12})),
            (r#"{"a":"#, json!({})),
            (r#"{"a"#, json!({})),
            ("{\"a\":\"line\nbreak\"}", json!({"a":"line\nbreak"})),
            (r#"{"a":"C:\dir"}"#, json!({"a":"C:\\dir"})),
            ("nonsense", json!({})),
            // Missing colon after key must stop cleanly without consuming the next token.
            (r#"{"a" "b"}"#, json!({})),
            (r#"{"a"}"#, json!({})),
            // Scientific-notation fallback scans only the local number slice and supports uppercase E.
            (r#"{"a":1E+"#, json!({"a":1})),
            (r#"{"a":1x,"key":2}"#, json!({})),
        ];
        for (input, expected) in cases {
            assert_eq!(parse_streaming_json(input), expected, "{input:?}");
        }
    }

    #[test]
    fn hostile_nesting_does_not_overflow_the_stack() {
        let deep = "[".repeat(100_000);
        assert!(parse_streaming_json(&deep).is_array());
    }
}
