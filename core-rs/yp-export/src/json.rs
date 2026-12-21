//! `JSON.stringify` and the key order of `JSON.parse`, so that a page is the same bytes
//! whichever core wrote it.

use serde_json::{Map, Value};

/// The text `JSON.stringify(value)` gives.
pub fn stringify(value: &Value) -> String {
    yp_protocol::js::js_stringify(value)
}

/// The pairs of an object in the order JavaScript lists them: array-index keys ascending, then
/// the others as they were written.
pub fn ordered(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    yp_protocol::js::js_ordered_entries(map)
}

/// Puts every object of `value` in the order JavaScript would keep it in.
pub fn reorder(value: &mut Value) {
    yp_protocol::js::js_reorder(value);
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use yp_protocol::js::{js_index_key as index_key, js_number_text as number};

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
