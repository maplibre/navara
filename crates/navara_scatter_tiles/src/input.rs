//! Instances from the points of a GeoJSON feature collection.

use std::f64::consts::PI;

use navara_parser::property_path::{property_at, value_text};
use navara_parser::scatter::{ModelChoice, ModelRule, bearing_at, seed_at, unit_draw};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::config::{Config, ModelConfig, PropertyPath};

/// Salt of the draw that spreads an instance's height (`size_variation`).
const SIZE_SALT: u64 = 0x512e_0000_0000_0001;
/// Salt of the draw that ranks an instance among a tile's instances.
pub(crate) const RANK_SALT: u64 = 0x7a4c_0000_0000_0002;

/// One instance of a model.
#[derive(Clone, Debug, PartialEq)]
pub struct Instance {
    pub lng: f64,
    pub lat: f64,
    /// Ellipsoidal height of its foot in meters.
    pub height: f64,
    /// Index of its model.
    pub model: usize,
    /// Its height in meters.
    pub size: f64,
    /// Turn of the model about up in radians, counterclockwise seen from
    /// above, in the glTF frame of a tile (east +X, north -Z).
    pub yaw: f64,
    /// Index of the feature it comes from, whose properties it keeps.
    pub feature: usize,
    /// Its stable random number.
    pub seed: u64,
}

/// The instances of an input, and the features they come from.
#[derive(Debug)]
pub struct Instances {
    pub instances: Vec<Instance>,
    pub properties: Vec<Map<String, Value>>,
    /// Features that are not points.
    pub skipped: usize,
    /// Points where no model may be placed (see `ModelConfig::values`).
    pub unplaced: usize,
}

#[derive(Deserialize)]
struct FeatureCollection {
    features: Vec<Feature>,
}

#[derive(Deserialize)]
struct Feature {
    geometry: Option<Geometry>,
    #[serde(default)]
    properties: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum Geometry {
    Point {
        coordinates: Vec<f64>,
    },
    MultiPoint {
        coordinates: Vec<Vec<f64>>,
    },
    #[serde(other)]
    Other,
}

fn number_at(properties: &Map<String, Value>, path: Option<&PropertyPath>) -> Option<f64> {
    property_at(properties, path?.keys())?
        .as_f64()
        .filter(|n| n.is_finite())
}

/// The instances of the `Point` and `MultiPoint` features of `geojson`:
/// `[lng, lat, height?]`, the height ellipsoidal in meters and 0 when absent.
/// `model_heights` are the heights of `models`.
pub fn read_instances(
    geojson: &str,
    config: &Config,
    models: &[ModelConfig],
    model_heights: &[f64],
) -> Result<Instances, String> {
    let collection: FeatureCollection = serde_json::from_str(geojson)
        .map_err(|e| format!("the input is not a GeoJSON feature collection: {e}"))?;
    // The material's rule, of `models` alone (not `url`).
    let rule = ModelRule::of_scatter(
        config
            .models
            .iter()
            .map(|m| ModelChoice {
                weight: m.weight,
                values: m.values.clone(),
            })
            .collect(),
        config.model_property.as_ref().map(|p| p.keys().to_vec()),
    );
    let mut out = Instances {
        instances: Vec::new(),
        properties: Vec::new(),
        skipped: 0,
        unplaced: 0,
    };
    for feature in collection.features {
        let points = match feature.geometry {
            Some(Geometry::Point { coordinates }) => vec![coordinates],
            Some(Geometry::MultiPoint { coordinates }) => coordinates,
            _ => {
                out.skipped += 1;
                continue;
            }
        };
        let properties = feature.properties.unwrap_or_default();
        let value = rule
            .as_ref()
            .and_then(|rule| rule.property.as_ref())
            .and_then(|path| property_at(&properties, path))
            .and_then(|v| value_text(&v));
        let size = number_at(&properties, config.size_property.as_ref()).filter(|&s| s > 0.0);
        let heading = number_at(&properties, config.heading_property.as_ref()).or(config.heading);
        let index = out.properties.len();
        for point in points {
            let [lng, lat, ..] = point[..] else {
                return Err("a point needs [lng, lat] coordinates".into());
            };
            let seed = seed_at(lng, lat);
            let model = match &rule {
                Some(rule) => rule.pick(value.as_deref(), seed).map(usize::from),
                None => Some(0),
            };
            let Some(model) = model else {
                out.unplaced += 1;
                continue;
            };
            let entry = &models[model];
            let size = size.unwrap_or_else(|| {
                let size = entry.size.or(config.size).unwrap_or(model_heights[model]);
                let variation = entry.size_variation.unwrap_or(config.size_variation);
                size * (1.0 + variation * (2.0 * unit_draw(seed, SIZE_SALT) - 1.0))
            });
            let heading = heading.unwrap_or_else(|| f64::from(bearing_at(lng, lat)));
            out.instances.push(Instance {
                lng,
                lat,
                height: point.get(2).copied().unwrap_or(0.0),
                model,
                size,
                // The material turns a model's +Z to the heading, north at
                // 0; north is -Z in the tile frame.
                yaw: PI - heading.to_radians(),
                feature: index,
                seed,
            });
        }
        out.properties.push(properties);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn read(geojson: Value, config: Value) -> Instances {
        let config: Config = serde_json::from_value(config).unwrap();
        let models = config.model_list().unwrap();
        let heights = vec![10.0; models.len()];
        read_instances(&geojson.to_string(), &config, &models, &heights).unwrap()
    }

    fn point(lng: f64, lat: f64, properties: Value) -> Value {
        json!({ "type": "Feature", "geometry": { "type": "Point", "coordinates": [lng, lat] }, "properties": properties })
    }

    #[test]
    fn points_become_instances_and_other_geometry_is_skipped() {
        let geojson = json!({ "type": "FeatureCollection", "features": [
            point(139.0, 35.0, json!({})),
            { "type": "Feature", "properties": null,
              "geometry": { "type": "MultiPoint", "coordinates": [[139.1, 35.0, 12.5], [139.2, 35.0]] } },
            { "type": "Feature", "properties": {},
              "geometry": { "type": "LineString", "coordinates": [[0, 0], [1, 1]] } },
            { "type": "Feature", "properties": {}, "geometry": null },
        ]});
        let out = read(geojson, json!({ "url": "a.glb" }));
        assert_eq!(out.instances.len(), 3);
        assert_eq!(out.skipped, 2);
        assert_eq!(out.instances[1].height, 12.5);
        assert_eq!(
            out.instances[1].feature, out.instances[2].feature,
            "a MultiPoint is one feature"
        );
        assert!(
            out.instances.iter().all(|i| i.size == 10.0),
            "the model's own height"
        );
    }

    #[test]
    fn the_model_follows_the_property_path_and_its_values() {
        let geojson = json!({ "type": "FeatureCollection", "features": [
            point(139.0, 35.0, json!({ "attrs": { "leaf": "needle" } })),
            point(139.1, 35.0, json!({ "attrs": "{\"leaf\":\"broad\"}" })),
            point(139.2, 35.0, json!({ "attrs": { "leaf": "cactus" } })),
        ]});
        let out = read(
            geojson,
            json!({
                "models": [{ "url": "pine.glb", "values": ["needle"] }, { "url": "oak.glb", "values": ["broad"] }],
                "modelProperty": ["attrs", "leaf"],
            }),
        );
        let models: Vec<_> = out.instances.iter().map(|i| i.model).collect();
        assert_eq!(models, [0, 1]);
        assert_eq!(out.unplaced, 1, "no model grows in cactus");
    }

    #[test]
    fn size_and_heading_come_from_properties_or_the_config() {
        let geojson = json!({ "type": "FeatureCollection", "features": [
            point(139.0, 35.0, json!({ "h": 7.5, "dir": 90 })),
            point(139.1, 35.0, json!({ "h": "tall" })),
        ]});
        let out = read(
            geojson,
            json!({ "url": "a.glb", "size": 20, "sizeVariation": 0.5, "sizeProperty": "h",
                    "heading": 180, "headingProperty": "dir" }),
        );
        let [a, b] = &out.instances[..] else { panic!() };
        assert_eq!(a.size, 7.5, "a property's height is kept as it is");
        assert!(
            (10.0..=30.0).contains(&b.size) && b.size != 20.0,
            "size ± variation"
        );
        assert_eq!(a.yaw, PI - 90f64.to_radians());
        assert_eq!(b.yaw, PI - 180f64.to_radians());
    }

    #[test]
    fn url_with_a_model_property_places_nothing_as_the_material() {
        // The material's rule chooses among `models` only, and has none.
        let geojson = json!({ "type": "FeatureCollection", "features": [point(139.0, 35.0, json!({ "class": "wood" }))] });
        let out = read(
            geojson,
            json!({ "url": "oak.glb", "modelProperty": "class" }),
        );
        assert_eq!((out.instances.len(), out.unplaced), (0, 1));
    }

    #[test]
    fn one_model_with_values_and_no_model_property_grows_everywhere() {
        // As the material: without `modelProperty`, one model is no choice,
        // so its `values` are not read.
        let geojson =
            json!({ "type": "FeatureCollection", "features": [point(139.0, 35.0, json!({}))] });
        let out = read(
            geojson,
            json!({ "models": [{ "url": "pine.glb", "values": ["needle"] }] }),
        );
        assert_eq!((out.instances.len(), out.unplaced), (1, 0));
    }
}
