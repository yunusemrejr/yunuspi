//! Canonical JavaScript number, string, object-key ordering, and `JSON.stringify` helpers
//! shared across the Rust core crates so every crate matches Node/V8 semantics identically.

use std::io;

use serde::ser::{SerializeMap, SerializeSeq};
use serde::Serialize;
use serde_json::ser::Formatter;
use serde_json::{Map, Serializer, Value};

/// `Number.MAX_SAFE_INTEGER` (`2^53 - 1`).
pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Integers above `2^53` are not exact in an IEEE-754 double and print as the nearest double.
const MAX_EXACT_U64: u64 = 1 << 53;

/// A number as JavaScript holds it: whole values within safe integer range carry no fraction,
/// and non-finite values become `null`.
pub fn js_number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        Value::from(value as i64)
    } else {
        Value::from(value)
    }
}

/// Alias for [`js_number`].
pub fn num(value: f64) -> Value {
    js_number(value)
}

/// Recursively normalizes every JSON number using [`js_number`].
pub fn js_normalized(value: &Value) -> Value {
    match value {
        Value::Number(n) => n.as_f64().map_or_else(|| value.clone(), js_number),
        Value::Array(items) => items.iter().map(js_normalized).collect(),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, item)| (key.clone(), js_normalized(item)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// `String.prototype.length`, counted in UTF-16 code units.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The position a key takes in a JavaScript object if it is an array index: `"0"`, `"7"`,
/// `"4294967294"`, but not `"07"`, `"-1"`, or `"4294967295"`. Such keys come first, ascending.
pub fn js_index_key(key: &str) -> Option<u32> {
    let canonical =
        key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
    canonical
        .then(|| key.parse::<u32>().ok())
        .flatten()
        .filter(|index| *index != u32::MAX)
}

fn rank(key: &str) -> (u8, u32) {
    js_index_key(key).map_or((1, 0), |index| (0, index))
}

/// The entries of an object in JavaScript property iteration order: array-index keys ascending,
/// followed by all other keys in insertion order.
pub fn js_ordered_entries(fields: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut entries: Vec<_> = fields.iter().collect();
    entries.sort_by_key(|(key, _)| rank(key));
    entries
}

/// Recursively reorders every object of `value` into JavaScript property iteration order.
pub fn js_reorder(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.values_mut().for_each(js_reorder);
            if map.keys().any(|key| js_index_key(key).is_some()) {
                let mut pairs: Vec<_> = std::mem::take(map).into_iter().collect();
                pairs.sort_by_key(|(key, _)| rank(key));
                *map = pairs.into_iter().collect();
            }
        }
        Value::Array(items) => items.iter_mut().for_each(js_reorder),
        _ => {}
    }
}

/// The shortest digits that read back as `value`, and where the decimal point goes: the value is
/// `0.<digits>` times ten to the power of the second part. Ties go to the even digit, as
/// ECMAScript specifies (`ryu` implements round-to-even, whereas `{:e}` rounds ties up).
fn shortest_digits(value: f64) -> (String, i32) {
    let mut buffer = ryu::Buffer::new();
    let text = buffer.format_finite(value);
    let (mantissa, exponent) = text.split_once('e').unwrap_or((text, "0"));
    let exponent: i32 = exponent
        .parse()
        .expect("the exponent of a formatted double is an integer");
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all = format!("{whole}{fraction}");
    let digits = all.trim_start_matches('0');
    let point = whole.len() as i32 + exponent - (all.len() - digits.len()) as i32;
    (digits.trim_end_matches('0').to_owned(), point)
}

/// `Number.prototype.toString` for a finite double (or `"null"` for non-finite values as in
/// `JSON.stringify`): plain notation from `1e-6` up to `< 1e21`, exponent notation outside.
pub fn js_number_text(value: f64) -> String {
    if !value.is_finite() {
        return "null".to_owned();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let (digits, point) = shortest_digits(value.abs());
    let count = digits.len() as i32;
    let body = if count <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if 0 < point && point <= 21 {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let exponent = point - 1;
        let exp_sign = if exponent < 0 { '-' } else { '+' };
        let mantissa = match digits.split_at(1) {
            (first, "") => first.to_owned(),
            (first, rest) => format!("{first}.{rest}"),
        };
        format!("{mantissa}e{exp_sign}{}", exponent.abs())
    };
    format!("{sign}{body}")
}

/// Compact JSON formatter with JavaScript number syntax (`1e-7`, `0.000001`, `1e+21`).
struct JsFormatter;

impl Formatter for JsFormatter {
    fn write_u64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: u64) -> io::Result<()> {
        let text = if value <= MAX_EXACT_U64 {
            value.to_string()
        } else {
            js_number_text(value as f64)
        };
        writer.write_all(text.as_bytes())
    }

    fn write_i64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: i64) -> io::Result<()> {
        let text = if value.unsigned_abs() <= MAX_EXACT_U64 {
            value.to_string()
        } else {
            js_number_text(value as f64)
        };
        writer.write_all(text.as_bytes())
    }

    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(js_number_text(value).as_bytes())
    }
}

/// Serializes a `Value` with JavaScript object key ordering without cloning the tree.
struct JsOrdered<'a>(&'a Value);

impl Serialize for JsOrdered<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            Value::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(&JsOrdered(item))?;
                }
                seq.end()
            }
            Value::Object(map) => {
                let mut state = serializer.serialize_map(Some(map.len()))?;
                if map.keys().any(|key| js_index_key(key).is_some()) {
                    for (key, item) in js_ordered_entries(map) {
                        state.serialize_entry(key, &JsOrdered(item))?;
                    }
                } else {
                    for (key, item) in map {
                        state.serialize_entry(key, &JsOrdered(item))?;
                    }
                }
                state.end()
            }
            other => other.serialize(serializer),
        }
    }
}

/// Compact `JSON.stringify(value)` matching JavaScript number formatting and object key order.
pub fn js_stringify(value: &Value) -> String {
    let mut bytes = Vec::new();
    JsOrdered(value)
        .serialize(&mut Serializer::with_formatter(&mut bytes, JsFormatter))
        .expect("a JSON value serializes into memory");
    String::from_utf8(bytes).expect("serialized JSON is UTF-8")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[allow(clippy::excessive_precision)]
    #[test]
    fn numbers_format_like_javascript() {
        let cases = [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-2.5, "-2.5"),
            (0.1, "0.1"),
            (0.000001, "0.000001"),
            (0.0000123, "0.0000123"),
            (1.5e-7, "1.5e-7"),
            (1e-7, "1e-7"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e21, "1e+21"),
            (1.2345e25, "1.2345e+25"),
            (1e16, "10000000000000000"),
            (0.30000000000000004, "0.30000000000000004"),
            (f64::MAX, "1.7976931348623157e+308"),
            (5e-324, "5e-324"),
            (0.1 + 0.2, "0.30000000000000004"),
            (4.35, "4.35"),
            (9007199254740994.0, "9007199254740994"),
            (1000000000000000.25, "1000000000000000.2"),
            (1186511275380864.25, "1186511275380864.2"),
            (-76260901156.765625, "-76260901156.76562"),
            (752290593095.03125, "752290593095.0312"),
            (f64::NAN, "null"),
            (f64::INFINITY, "null"),
        ];
        for (value, expected) in cases {
            assert_eq!(js_number_text(value), expected, "{value:e}");
        }
    }

    #[test]
    fn stringify_orders_array_index_keys_and_handles_large_ints() {
        let value: Value = serde_json::from_str(
            r#"{"b":1.0,"10":2,"a":{"2":0,"x":1,"1":2},"9":3,"07":4}"#,
        )
        .unwrap();
        assert_eq!(
            js_stringify(&value),
            r#"{"9":3,"10":2,"b":1,"a":{"1":2,"2":0,"x":1},"07":4}"#
        );
        let ints = json!([
            9007199254740991u64,
            9007199254740993u64,
            u64::MAX,
            -9007199254740993i64
        ]);
        assert_eq!(
            js_stringify(&ints),
            "[9007199254740991,9007199254740992,18446744073709552000,-9007199254740992]"
        );
    }

    #[test]
    fn js_number_normalized_and_utf16_len_parity() {
        assert_eq!(js_number(42.0), json!(42));
        assert_eq!(num(-0.0), json!(0));
        assert_eq!(js_number(f64::NAN), Value::Null);
        assert_eq!(
            js_normalized(&json!({"a": 1.0, "b": [2.0, 2.5]})),
            json!({"a": 1, "b": [2, 2.5]})
        );
        assert_eq!(utf16_len("abc"), 3);
        assert_eq!(utf16_len("a😀b"), 4);
        assert_eq!(js_index_key("0"), Some(0));
        assert_eq!(js_index_key("07"), None);
        assert_eq!(js_index_key("4294967294"), Some(4_294_967_294));
        assert_eq!(js_index_key("4294967295"), None);
    }
}
