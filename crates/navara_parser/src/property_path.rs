//! Reading a feature property at a path of keys (`ScatterMaterial::model_property`).
//!
//! Vector tiles have no nested objects, so tools such as tippecanoe store one
//! as JSON text: each key past the first reads into a JSON object, or into the
//! JSON text of one.

use serde_json::{Map, Value};

/// The value at `path` in `properties`: the first key names a property, each
/// further key reads into the object the value so far is or holds as JSON
/// text. `None` when a key is missing or a value on the way is not an object.
pub fn property_at(properties: &Map<String, Value>, path: &[String]) -> Option<Value> {
    let (first, rest) = path.split_first()?;
    value_at(properties.get(first)?, rest)
}

/// The value at `path` below `value`, as [`property_at`] reads it.
pub fn value_at(value: &Value, path: &[String]) -> Option<Value> {
    let Some((key, rest)) = path.split_first() else {
        return Some(value.clone());
    };
    match value {
        Value::Object(object) => value_at(object.get(key)?, rest),
        Value::String(text) => match serde_json::from_str(text).ok()? {
            Value::Object(object) => value_at(object.get(key)?, rest),
            _ => None,
        },
        _ => None,
    }
}

/// A string, number or boolean as text: numbers in their shortest decimal
/// form (`3`, not `3.0`). `None` for other values.
pub fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => n
            .as_i64()
            .map(|i| i.to_string())
            .or_else(|| n.as_u64().map(|u| u.to_string()))
            .or_else(|| n.as_f64().map(number_text)),
        _ => None,
    }
}

/// A number in its shortest decimal form: `3`, not `3.0`.
pub fn number_text(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn path(keys: &[&str]) -> Vec<String> {
        keys.iter().map(|k| k.to_string()).collect()
    }

    #[test]
    fn a_path_reads_into_objects_and_their_json_text() {
        let properties = json!({
            "kind": "forest",
            "attrs": { "leaf": "needle", "age": 30 },
            "text": "{\"leaf\":{\"type\":\"broad\"}}",
        });
        let properties = properties.as_object().unwrap();
        let text =
            |keys: &[&str]| property_at(properties, &path(keys)).and_then(|v| value_text(&v));
        assert_eq!(text(&["kind"]).as_deref(), Some("forest"));
        assert_eq!(text(&["attrs", "leaf"]).as_deref(), Some("needle"));
        assert_eq!(text(&["attrs", "age"]).as_deref(), Some("30"));
        assert_eq!(text(&["text", "leaf", "type"]).as_deref(), Some("broad"));
        assert_eq!(text(&["attrs"]), None, "an object has no text");
        assert_eq!(
            text(&["kind", "leaf"]),
            None,
            "a plain string is not an object"
        );
        assert_eq!(text(&["missing"]), None);
        assert_eq!(text(&[]), None);
    }

    /// The cases every reader of a property path agrees on (TreesPlugin's
    /// canopy runs them too).
    #[test]
    fn the_shared_cases_read_as_listed() {
        let table: Value = serde_json::from_str(include_str!("property_path_cases.json")).unwrap();
        let properties = table["properties"].as_object().unwrap();
        for case in table["cases"].as_array().unwrap() {
            let path: Vec<String> = serde_json::from_value(case["path"].clone()).unwrap();
            let text = property_at(properties, &path).and_then(|v| value_text(&v));
            assert_eq!(text.as_deref(), case["text"].as_str(), "{path:?}");
        }
    }

    #[test]
    fn numbers_read_in_their_shortest_form() {
        assert_eq!(number_text(3.0), "3");
        assert_eq!(number_text(2.5), "2.5");
        assert_eq!(value_text(&json!(12.0)).as_deref(), Some("12"));
    }
}
