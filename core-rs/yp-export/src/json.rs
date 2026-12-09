//! `JSON.stringify` and the key order of `JSON.parse`, so that a page is the same bytes
//! whichever core wrote it.

use std::io;

use serde::Serialize;
use serde_json::ser::Formatter;
use serde_json::{Map, Serializer, Value};

/// Integers above this are not exact in a JavaScript number: they print as the nearest double.
const MAX_SAFE: u64 = 1 << 53;

/// Compact JSON with the number syntax of JavaScript (`1e-7`, `0.000001`, `1e+21`).
struct Js;

impl Formatter for Js {
    fn write_u64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: u64) -> io::Result<()> {
        let text = if value <= MAX_SAFE {
            value.to_string()
        } else {
            number(value as f64)
        };
        writer.write_all(text.as_bytes())
    }

    fn write_i64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: i64) -> io::Result<()> {
        let text = if value.unsigned_abs() <= MAX_SAFE {
            value.to_string()
        } else {
            number(value as f64)
        };
        writer.write_all(text.as_bytes())
    }

    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(number(value).as_bytes())
    }
}

/// The shortest digits that read back as `value`, and where the decimal point goes: the value is
/// `0.<digits>` times ten to the power of the second part. Of the candidates, the closest to the
/// value wins and an exact tie goes to the even digit, as ECMAScript says. `ryu` does that, where
/// `{:e}` rounds a tie up (`1186511275380864.25` would print `...864.3`).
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

/// `Number.prototype.toString` for a finite double: the shortest digits that read back as the
/// same number, in plain notation from 1e-6 up to 1e21 and in exponent notation outside.
fn number(value: f64) -> String {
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
        let sign = if exponent < 0 { '-' } else { '+' };
        let mantissa = match digits.split_at(1) {
            (first, "") => first.to_owned(),
            (first, rest) => format!("{first}.{rest}"),
        };
        format!("{mantissa}e{sign}{}", exponent.abs())
    };
    format!("{sign}{body}")
}

/// The text `JSON.stringify(value)` gives.
pub fn stringify(value: &Value) -> String {
    let mut bytes = Vec::new();
    value
        .serialize(&mut Serializer::with_formatter(&mut bytes, Js))
        .expect("a JSON value serializes into memory");
    String::from_utf8(bytes).expect("serialized JSON is UTF-8")
}

/// The position a key takes in a JavaScript object if it is an array index: `"0"`, `"7"`,
/// `"4294967294"`, but not `"07"` or `"-1"`. Such keys come first, in numeric order.
fn index_key(key: &str) -> Option<u32> {
    let canonical =
        key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
    canonical
        .then(|| key.parse::<u32>().ok())
        .flatten()
        .filter(|index| *index != u32::MAX)
}

fn rank(key: &str) -> (u8, u32) {
    index_key(key).map_or((1, 0), |index| (0, index))
}

/// The pairs of an object in the order JavaScript lists them: array-index keys ascending, then
/// the others as they were written.
pub fn ordered(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut pairs: Vec<_> = map.iter().collect();
    pairs.sort_by_key(|(key, _)| rank(key));
    pairs
}

/// Puts every object of `value` in the order JavaScript would keep it in.
pub fn reorder(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.values_mut().for_each(reorder);
            if map.keys().any(|key| index_key(key).is_some()) {
                let mut pairs: Vec<_> = std::mem::take(map).into_iter().collect();
                pairs.sort_by_key(|(key, _)| rank(key));
                *map = pairs.into_iter().collect();
            }
        }
        Value::Array(items) => items.iter_mut().for_each(reorder),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    // The ties are written out in full on purpose: each is exactly halfway between two candidates.
    #[allow(clippy::excessive_precision)]
    #[test]
    fn numbers_print_as_javascript_prints_them() {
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
            // Exactly halfway between two shortest candidates: the even digit, where `{:e}` rounds up.
            (1000000000000000.25, "1000000000000000.2"),
            (1186511275380864.25, "1186511275380864.2"),
            (-76260901156.765625, "-76260901156.76562"),
            (752290593095.03125, "752290593095.0312"),
        ];
        // Every expected text above is what node's JSON.stringify prints for the same number.
        for (value, expected) in cases {
            assert_eq!(number(value), expected, "{value:e}");
        }
    }

    #[test]
    fn integers_beyond_the_exact_range_print_as_the_nearest_double() {
        let value = json!([
            9007199254740991u64,
            9007199254740993u64,
            u64::MAX,
            -9007199254740993i64
        ]);
        assert_eq!(
            stringify(&value),
            "[9007199254740991,9007199254740992,18446744073709552000,-9007199254740992]"
        );
    }

    #[test]
    fn strings_and_keys_keep_their_order_and_escapes() {
        let value = json!({ "b": "line\nbreak \"q\" \\ \u{1} é 😀", "a": [null, true, 1.0] });
        assert_eq!(
            stringify(&value),
            "{\"b\":\"line\\nbreak \\\"q\\\" \\\\ \\u0001 é 😀\",\"a\":[null,true,1]}"
        );
    }

    #[test]
    fn array_index_keys_come_first_in_numeric_order() {
        let mut value: Value =
            serde_json::from_str(r#"{"b":1,"10":2,"a":{"2":0,"x":1,"1":2},"9":3,"07":4}"#).unwrap();
        reorder(&mut value);
        assert_eq!(
            stringify(&value),
            r#"{"9":3,"10":2,"b":1,"a":{"1":2,"2":0,"x":1},"07":4}"#
        );
        assert_eq!(index_key("4294967294"), Some(4_294_967_294));
        assert_eq!(index_key("4294967295"), None);
        assert_eq!(index_key(""), None);
    }
}
