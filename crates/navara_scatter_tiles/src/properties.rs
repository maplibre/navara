//! Per-instance properties, written as an `EXT_structural_metadata` property
//! table in each tile.

use navara_parser::property_path::{property_at, value_text};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::config::{IdPaths, PropertyPath, PropertySelect};

/// One property column.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PropertyColumn {
    /// Property id in the metadata schema.
    pub id: String,
    /// The key or path it reads in the input.
    #[serde(serialize_with = "path_text")]
    pub source: PropertyPath,
    #[serde(rename = "type")]
    pub kind: ColumnKind,
    /// Whether some instance lacks the value, which then reads as no data.
    pub has_missing: bool,
    /// The text of no data in a string column: the shortest run of NUL
    /// characters, the empty one first, that no value is.
    #[serde(skip)]
    pub string_no_data: String,
    /// The no data of a number column: the lowest number no value is.
    #[serde(skip)]
    pub number_no_data: f64,
}

/// The text of a value in a string column.
fn string_text(value: &Value) -> String {
    value_text(value).unwrap_or_else(|| value.to_string())
}

fn path_text<S: serde::Serializer>(path: &PropertyPath, s: S) -> Result<S::Ok, S::Error> {
    s.collect_str(path)
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ColumnKind {
    Number,
    String,
}

const NUMBER_NO_DATA: f64 = -f64::MAX;

/// Whether `id` is an `EXT_structural_metadata` property id.
fn is_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `key` made a property id not in `taken`: other characters become `_`,
/// and a number is added while it is taken.
fn to_id(key: &str, taken: &mut Vec<String>) -> String {
    let mut base: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if !base.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        base.insert(0, '_');
    }
    let mut id = base.clone();
    for n in 2.. {
        if !taken.contains(&id) {
            break;
        }
        id = format!("{base}_{n}");
    }
    taken.push(id.clone());
    id
}

/// The columns of the properties of `instances` (feature indices into
/// `properties`): `select` names them, by default every top-level key. A
/// column whose every value is a finite number is a number column, any other
/// a string column.
pub fn property_columns(
    properties: &[Map<String, Value>],
    instances: &[usize],
    select: Option<&PropertySelect>,
) -> Result<Vec<PropertyColumn>, String> {
    let pairs: Vec<(Option<String>, PropertyPath)> = match select {
        Some(PropertySelect::Keys(keys)) => keys
            .iter()
            .map(|k| (None, PropertyPath::Key(k.clone())))
            .collect(),
        Some(PropertySelect::Ids(IdPaths(pairs))) => pairs
            .iter()
            .map(|(id, p)| (Some(id.clone()), p.clone()))
            .collect(),
        None => {
            let mut keys: Vec<&String> = Vec::new();
            for &feature in instances {
                for key in properties[feature].keys() {
                    if !keys.contains(&key) {
                        keys.push(key);
                    }
                }
            }
            keys.into_iter()
                .map(|k| (None, PropertyPath::Key(k.clone())))
                .collect()
        }
    };
    let mut taken: Vec<String> = pairs.iter().filter_map(|(id, _)| id.clone()).collect();
    pairs
        .into_iter()
        .map(|(id, source)| {
            if let Some(id) = &id
                && !is_id(id)
            {
                return Err(format!(
                    "property id \"{id}\" must match [a-zA-Z_][a-zA-Z0-9_]*"
                ));
            }
            let (mut present, mut numbers) = (0, 0);
            // Lengths of the values that are runs of NUL characters, and the
            // numbers near the lowest.
            let mut nul_runs: Vec<usize> = Vec::new();
            let mut lowest: Vec<f64> = Vec::new();
            for &feature in instances {
                let value = property_at(&properties[feature], source.keys());
                if let Some(value) = value.filter(|v| !v.is_null()) {
                    present += 1;
                    let number = value.as_f64().filter(|n| n.is_finite());
                    numbers += usize::from(number.is_some());
                    lowest.extend(number.filter(|&n| n < -1e307));
                    let text = string_text(&value);
                    if text.chars().all(|c| c == '\0') {
                        nul_runs.push(text.len());
                    }
                }
            }
            let string_no_data = "\0".repeat((0..).find(|n| !nul_runs.contains(n)).unwrap_or(0));
            let mut number_no_data = NUMBER_NO_DATA;
            while lowest.contains(&number_no_data) {
                number_no_data = number_no_data.next_up();
            }
            let id = id.unwrap_or_else(|| {
                let key = source.to_string();
                if is_id(&key) && !taken.contains(&key) {
                    taken.push(key.clone());
                    key
                } else {
                    to_id(&key, &mut taken)
                }
            });
            Ok(PropertyColumn {
                id,
                source,
                kind: if present > 0 && numbers == present {
                    ColumnKind::Number
                } else {
                    ColumnKind::String
                },
                has_missing: present < instances.len(),
                string_no_data,
                number_no_data,
            })
        })
        .collect()
}

/// The class of the metadata schema that `columns` describe.
pub fn property_class(columns: &[PropertyColumn]) -> Value {
    let mut properties = Map::new();
    for column in columns {
        let mut property = match column.kind {
            ColumnKind::Number => json!({ "type": "SCALAR", "componentType": "FLOAT64" }),
            ColumnKind::String => json!({ "type": "STRING" }),
        };
        let source = column.source.to_string();
        if column.id != source {
            property["name"] = json!(source);
        }
        if column.has_missing {
            property["noData"] = match column.kind {
                ColumnKind::Number => json!(column.number_no_data),
                ColumnKind::String => json!(column.string_no_data),
            };
        }
        properties.insert(column.id.clone(), property);
    }
    json!({ "properties": properties })
}

/// A BIN chunk being written: byte blocks appended at their alignment.
pub struct BinWriter {
    pub bytes: Vec<u8>,
    pub buffer_views: Vec<Value>,
}

impl BinWriter {
    /// Appends `bytes` as a buffer view starting at a multiple of
    /// `alignment`, and returns the view's index. Empty `bytes` (a string
    /// column of empty strings) are one zero byte: glTF needs a buffer view
    /// of one byte at least.
    pub fn view(&mut self, bytes: &[u8], alignment: usize) -> usize {
        self.bytes
            .resize(self.bytes.len().next_multiple_of(alignment), 0);
        let offset = self.bytes.len();
        self.bytes
            .extend_from_slice(if bytes.is_empty() { &[0] } else { bytes });
        let length = self.bytes.len() - offset;
        self.buffer_views
            .push(json!({ "buffer": 0, "byteOffset": offset, "byteLength": length }));
        self.buffer_views.len() - 1
    }
}

/// Writes the columns of `instances` (feature indices into `properties`)
/// into `bin` and returns the property table's `properties`.
pub fn write_property_table(
    columns: &[PropertyColumn],
    properties: &[Map<String, Value>],
    instances: &[usize],
    bin: &mut BinWriter,
) -> Value {
    // Property buffer views start at a multiple of 8 bytes.
    let mut table = Map::new();
    for column in columns {
        let values = instances
            .iter()
            .map(|&f| property_at(&properties[f], column.source.keys()));
        let entry = match column.kind {
            ColumnKind::Number => {
                let data: Vec<u8> = values
                    .flat_map(|v| {
                        let n = v.and_then(|v| v.as_f64()).filter(|n| n.is_finite());
                        n.unwrap_or(column.number_no_data).to_le_bytes()
                    })
                    .collect();
                json!({ "values": bin.view(&data, 8) })
            }
            ColumnKind::String => {
                let (mut text, mut offsets) = (Vec::new(), vec![0u32]);
                for value in values {
                    let s = match &value {
                        None | Some(Value::Null) => column.string_no_data.clone(),
                        Some(v) => string_text(v),
                    };
                    text.extend_from_slice(s.as_bytes());
                    offsets.push(text.len() as u32);
                }
                let offsets: Vec<u8> = offsets.iter().flat_map(|o| o.to_le_bytes()).collect();
                json!({ "values": bin.view(&text, 8), "stringOffsets": bin.view(&offsets, 8) })
            }
        };
        table.insert(column.id.clone(), entry);
    }
    Value::Object(table)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn features() -> Vec<Map<String, Value>> {
        [
            json!({ "height": 12, "樹種": "クスノキ", "dbh-cm": 40, "attrs": { "age": 30 } }),
            json!({ "height": 8.5, "樹種": "ケヤキ", "attrs": "{\"age\":\"old\"}" }),
        ]
        .into_iter()
        .map(|v| v.as_object().unwrap().clone())
        .collect()
    }

    #[test]
    fn columns_are_typed_and_keys_that_are_not_ids_renamed() {
        let select = PropertySelect::Keys(vec!["height".into(), "樹種".into(), "dbh-cm".into()]);
        let columns = property_columns(&features(), &[0, 1], Some(&select)).unwrap();
        let summary: Vec<_> = columns
            .iter()
            .map(|c| (c.id.as_str(), c.kind, c.has_missing))
            .collect();
        assert_eq!(
            summary,
            [
                ("height", ColumnKind::Number, false),
                ("__", ColumnKind::String, false),
                ("dbh_cm", ColumnKind::Number, true),
            ]
        );
    }

    #[test]
    fn ids_map_to_paths_and_missing_values_read_as_no_data() {
        let select: PropertySelect = serde_json::from_value(
            json!({ "species": "樹種", "dbh": "dbh-cm", "age": ["attrs", "age"] }),
        )
        .unwrap();
        let columns = property_columns(&features(), &[0, 1], Some(&select)).unwrap();
        assert_eq!(
            property_class(&columns),
            json!({ "properties": {
                "species": { "name": "樹種", "type": "STRING" },
                "dbh": { "name": "dbh-cm", "type": "SCALAR", "componentType": "FLOAT64", "noData": -f64::MAX },
                "age": { "name": "attrs.age", "type": "STRING" },
            }})
        );
        let mut bin = BinWriter {
            bytes: Vec::new(),
            buffer_views: Vec::new(),
        };
        let table = write_property_table(&columns, &features(), &[0, 1], &mut bin);
        let view = |key: &str| {
            let v = &bin.buffer_views[table["age"][key].as_u64().unwrap() as usize];
            let at = v["byteOffset"].as_u64().unwrap() as usize;
            &bin.bytes[at..at + v["byteLength"].as_u64().unwrap() as usize]
        };
        assert_eq!(view("values"), b"30old", "a path reads into JSON text too");
    }

    #[test]
    fn an_empty_string_is_not_read_as_no_data() {
        let features: Vec<Map<String, Value>> = [json!({ "name": "" }), json!({})]
            .into_iter()
            .map(|v| v.as_object().unwrap().clone())
            .collect();
        let columns = property_columns(&features, &[0, 1], None).unwrap();
        let class = property_class(&columns);
        assert_eq!(class["properties"]["name"]["noData"], json!("\u{0}"));
    }

    #[test]
    fn a_real_number_is_not_read_as_no_data() {
        let features: Vec<Map<String, Value>> = [json!({ "h": -f64::MAX }), json!({})]
            .into_iter()
            .map(|v| v.as_object().unwrap().clone())
            .collect();
        let columns = property_columns(&features, &[0, 1], None).unwrap();
        let no_data = property_class(&columns)["properties"]["h"]["noData"].as_f64();
        assert!(no_data.is_some_and(|n| n != -f64::MAX), "{no_data:?}");
    }

    #[test]
    fn an_invalid_id_is_refused() {
        let select: PropertySelect = serde_json::from_value(json!({ "1st": "height" })).unwrap();
        assert!(property_columns(&features(), &[0], Some(&select)).is_err());
    }
}
