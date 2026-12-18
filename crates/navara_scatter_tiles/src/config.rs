//! The configuration of a build: the fields of the `scatter` material that a
//! tileset can hold, and the properties per instance.

use std::fmt;

use serde::Deserialize;
use serde::de::{self, MapAccess, Visitor};

/// A feature property: one key, or a path of keys into nested objects
/// (`navara_parser::property_path`).
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum PropertyPath {
    Key(String),
    Path(Vec<String>),
}

impl PropertyPath {
    pub fn keys(&self) -> &[String] {
        match self {
            PropertyPath::Key(key) => std::slice::from_ref(key),
            PropertyPath::Path(path) => path,
        }
    }
}

impl fmt::Display for PropertyPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.keys().join("."))
    }
}

/// One model of a mixed scatter, as `ScatterModel` of the material.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelConfig {
    /// The model's file, which names its directory in the output.
    pub url: String,
    /// Share of the instances, relative to the other models' weights.
    #[serde(default = "one")]
    pub weight: f32,
    /// Values of `model_property` of the features it is placed in; empty for
    /// every feature.
    #[serde(default)]
    pub values: Vec<String>,
    /// Height and its spread for this model, instead of the configuration's.
    #[serde(default)]
    pub size: Option<f64>,
    #[serde(default)]
    pub size_variation: Option<f64>,
    /// Whether it is drawn with its levels of detail, instead of the
    /// configuration's `lods`.
    #[serde(default)]
    pub lods: Option<bool>,
}

fn one() -> f32 {
    1.0
}

fn default_max_per_tile() -> usize {
    4096
}

/// Which feature properties each instance keeps.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum PropertySelect {
    /// Top-level keys, each kept under its own name.
    Keys(Vec<String>),
    /// Property ids, each mapped to the key or path it reads.
    Ids(IdPaths),
}

/// Property ids mapped to paths, in the order they are written.
#[derive(Clone, Debug, PartialEq)]
pub struct IdPaths(pub Vec<(String, PropertyPath)>);

impl<'de> Deserialize<'de> for IdPaths {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Pairs;
        impl<'de> Visitor<'de> for Pairs {
            type Value = IdPaths;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object of property ids and keys or paths")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<IdPaths, A::Error> {
                let mut pairs = Vec::new();
                while let Some(pair) = map.next_entry()? {
                    pairs.push(pair);
                }
                Ok(IdPaths(pairs))
            }
        }
        deserializer.deserialize_map(Pairs)
    }
}

/// How instances are made from the points of the input, with the names and
/// meanings of the `scatter` material.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// The model of every instance, when `models` is empty.
    #[serde(default)]
    pub url: Option<String>,
    /// Models of a mixed scatter, each instance drawing one.
    #[serde(default)]
    pub models: Vec<ModelConfig>,
    /// The property whose value chooses among `models`; by weight alone
    /// when absent.
    #[serde(default)]
    pub model_property: Option<PropertyPath>,
    /// Height of an instance in meters; the model's own when absent.
    #[serde(default)]
    pub size: Option<f64>,
    /// Spread of heights around `size`: each instance is
    /// `size * (1 ± size_variation)`.
    #[serde(default)]
    pub size_variation: f64,
    /// The property holding an instance's height in meters, which then
    /// replaces `size` and its variation.
    #[serde(default)]
    pub size_property: Option<PropertyPath>,
    /// Heading of every instance in degrees clockwise from north; a stable
    /// random heading per instance when absent.
    #[serde(default)]
    pub heading: Option<f64>,
    /// The property holding an instance's heading, which then replaces
    /// `heading`.
    #[serde(default)]
    pub heading_property: Option<PropertyPath>,
    /// Properties kept per instance; every top-level key when absent.
    #[serde(default)]
    pub properties: Option<PropertySelect>,
    /// Most instances one tile draws.
    #[serde(default = "default_max_per_tile")]
    pub max_per_tile: usize,
    /// Whether far tiles draw the coarser levels of detail that the models
    /// hold (`MSFT_lod`).
    #[serde(default)]
    pub lods: bool,
}

impl Config {
    /// The models: `models`, or else `url` as one model of weight 1.
    pub fn model_list(&self) -> Result<Vec<ModelConfig>, String> {
        let models = match &self.url {
            _ if !self.models.is_empty() => self.models.clone(),
            Some(url) => vec![ModelConfig {
                url: url.clone(),
                weight: 1.0,
                values: Vec::new(),
                size: None,
                size_variation: None,
                lods: None,
            }],
            None => return Err("the configuration needs \"url\" or \"models\"".into()),
        };
        // Models are numbered with a u8 (`navara_parser::scatter::ModelRule`).
        if models.len() > 256 {
            return Err("at most 256 models".into());
        }
        if self.max_per_tile == 0 {
            return Err("maxPerTile must be at least 1".into());
        }
        Ok(models)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn config(value: serde_json::Value) -> Result<Config, serde_json::Error> {
        serde_json::from_value(value)
    }

    #[test]
    fn a_config_reads_the_scatter_fields() {
        // As text: a `json!` object sorts its keys.
        let c: Config = serde_json::from_str(
            r#"{
                "models": [
                    { "url": "oak.glb", "weight": 3, "size": 20 },
                    { "url": "pine.glb", "values": ["needle"] }
                ],
                "modelProperty": ["attrs", "leaf"],
                "sizeVariation": 0.2,
                "sizeProperty": "height",
                "heading": 90,
                "properties": { "species": ["attrs", "name"], "h": "height" },
                "maxPerTile": 100
            }"#,
        )
        .unwrap();
        let models = c.model_list().unwrap();
        assert_eq!(models[0].weight, 3.0);
        assert_eq!(models[1].weight, 1.0, "the weight defaults to 1");
        assert_eq!(c.model_property.unwrap().keys(), ["attrs", "leaf"]);
        assert_eq!(c.size_property.unwrap().keys(), ["height"]);
        let Some(PropertySelect::Ids(IdPaths(pairs))) = c.properties else {
            panic!("ids expected");
        };
        let ids: Vec<_> = pairs.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, ["species", "h"], "ids keep their order");
    }

    #[test]
    fn a_config_needs_one_model_source_and_known_fields() {
        let both = config(json!({ "url": "a.glb", "models": [{ "url": "b.glb" }] })).unwrap();
        assert_eq!(
            both.model_list().unwrap()[0].url,
            "b.glb",
            "models win over url"
        );
        let empty = config(json!({ "url": "a.glb", "models": [] })).unwrap();
        assert_eq!(empty.model_list().unwrap()[0].url, "a.glb");
        assert_eq!(both.max_per_tile, 4096, "the material's default");
        assert!(config(json!({})).unwrap().model_list().is_err());
        assert_eq!(
            config(json!({ "url": "a.glb" }))
                .unwrap()
                .model_list()
                .unwrap()
                .len(),
            1
        );
        assert!(config(json!({ "url": "a.glb", "modelproperty": "x" })).is_err());
    }
}
