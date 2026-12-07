//! One JSON object per line, ending in LF; a CR before the LF is tolerated on input.

use serde_json::{Value, json};

#[derive(Debug, PartialEq)]
pub(crate) enum Frame {
    Request {
        id: i64,
        method: String,
        params: Value,
    },
    Answer {
        id: i64,
        result: Result<Value, String>,
    },
    Notice {
        method: String,
        params: Value,
    },
}

/// The line to write, LF included.
pub(crate) fn encode(frame: Frame) -> Vec<u8> {
    let value = match frame {
        Frame::Request { id, method, params } => {
            json!({ "t": "req", "id": id, "m": method, "p": params })
        }
        Frame::Answer {
            id,
            result: Ok(value),
        } => json!({ "t": "res", "id": id, "ok": true, "v": value }),
        Frame::Answer {
            id,
            result: Err(error),
        } => json!({ "t": "res", "id": id, "ok": false, "e": error }),
        Frame::Notice { method, params } => json!({ "t": "note", "m": method, "p": params }),
    };
    // Serialising a `Value` cannot fail, and escapes every newline inside strings.
    let mut line = serde_json::to_vec(&value).unwrap_or_default();
    line.push(b'\n');
    line
}

/// The line without its LF, or CR LF.
pub(crate) fn trim(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

pub(crate) fn parse(line: &[u8]) -> Result<Frame, String> {
    let mut value: Value =
        serde_json::from_slice(line).map_err(|error| format!("not JSON ({error})"))?;
    let field = |value: &mut Value, key: &str| value.get_mut(key).map(Value::take);
    let text = |value: &mut Value, key: &str| match field(value, key) {
        Some(Value::String(text)) => Ok(text),
        _ => Err(format!("no string \"{key}\"")),
    };
    let id = |value: &Value| {
        value
            .get("id")
            .and_then(Value::as_i64)
            .ok_or_else(|| "no integer \"id\"".to_string())
    };
    match value.get("t").and_then(Value::as_str) {
        Some("req") => Ok(Frame::Request {
            id: id(&value)?,
            method: text(&mut value, "m")?,
            params: field(&mut value, "p").unwrap_or(Value::Null),
        }),
        Some("res") => {
            let result = match value.get("ok").and_then(Value::as_bool) {
                Some(true) => Ok(field(&mut value, "v").unwrap_or(Value::Null)),
                Some(false) => Err(match field(&mut value, "e") {
                    Some(Value::String(error)) => error,
                    _ => "the host gave no reason".to_string(),
                }),
                None => return Err("no boolean \"ok\"".to_string()),
            };
            Ok(Frame::Answer {
                id: id(&value)?,
                result,
            })
        }
        Some("note") => Ok(Frame::Notice {
            method: text(&mut value, "m")?,
            params: field(&mut value, "p").unwrap_or(Value::Null),
        }),
        _ => Err("no known \"t\"".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip(frame: Frame) {
        let line = encode(frame);
        assert_eq!(line.iter().filter(|&&byte| byte == b'\n').count(), 1);
        assert_eq!(line.last(), Some(&b'\n'));
        let again = parse(trim(&line)).unwrap();
        assert_eq!(encode(again), line);
    }

    #[test]
    fn encodes_each_kind_in_the_documented_shape() {
        let line = |frame| String::from_utf8(encode(frame)).unwrap();
        assert_eq!(
            line(Frame::Request {
                id: 7,
                method: "emit".into(),
                params: json!({"a": 1})
            }),
            "{\"t\":\"req\",\"id\":7,\"m\":\"emit\",\"p\":{\"a\":1}}\n"
        );
        assert_eq!(
            line(Frame::Answer {
                id: -2,
                result: Ok(json!(true))
            }),
            "{\"t\":\"res\",\"id\":-2,\"ok\":true,\"v\":true}\n"
        );
        assert_eq!(
            line(Frame::Answer {
                id: -2,
                result: Err("no".into())
            }),
            "{\"t\":\"res\",\"id\":-2,\"ok\":false,\"e\":\"no\"}\n"
        );
        assert_eq!(
            line(Frame::Notice {
                method: "abort".into(),
                params: json!({"id": 3})
            }),
            "{\"t\":\"note\",\"m\":\"abort\",\"p\":{\"id\":3}}\n"
        );
    }

    #[test]
    fn newlines_inside_strings_stay_escaped() {
        round_trip(Frame::Notice {
            method: "m".into(),
            params: json!({"text": "a\nb\r\nc\u{2028}"}),
        });
    }

    #[test]
    fn parses_what_the_host_writes() {
        let frame = parse(br#"{"t":"req","id":-1,"m":"ui","p":{"method":"confirm"}}"#).unwrap();
        assert_eq!(
            frame,
            Frame::Request {
                id: -1,
                method: "ui".into(),
                params: json!({"method": "confirm"})
            }
        );
        assert_eq!(
            parse(br#"{"t":"res","id":1,"ok":true}"#).unwrap(),
            Frame::Answer {
                id: 1,
                result: Ok(Value::Null)
            }
        );
        assert_eq!(
            parse(br#"{"t":"res","id":1,"ok":false}"#).unwrap(),
            Frame::Answer {
                id: 1,
                result: Err("the host gave no reason".into())
            }
        );
        assert_eq!(
            parse(br#"{"t":"note","m":"entry"}"#).unwrap(),
            Frame::Notice {
                method: "entry".into(),
                params: Value::Null
            }
        );
    }

    #[test]
    fn trims_lf_and_crlf_only() {
        assert_eq!(trim(b"{}\n"), b"{}");
        assert_eq!(trim(b"{}\r\n"), b"{}");
        assert_eq!(trim(b"{}"), b"{}");
        assert_eq!(trim(b"{}\r\r\n"), b"{}\r");
    }

    #[test]
    fn rejects_lines_that_are_not_frames() {
        for line in [
            &b"hello"[..],
            b"[]",
            b"{}",
            br#"{"t":"other"}"#,
            br#"{"t":"req","m":"x"}"#,
            br#"{"t":"req","id":1}"#,
            br#"{"t":"res","id":"1","ok":true}"#,
            br#"{"t":"res","id":1}"#,
            br#"{"t":"note"}"#,
            b"\xff\xfe",
        ] {
            assert!(parse(line).is_err(), "{}", String::from_utf8_lossy(line));
        }
    }
}
