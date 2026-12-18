//! A tile's GLB: the model's own JSON and its BIN or the files that hold its
//! data, with its scene replaced by one instanced node per model part.

use navara_glb::write_glb;
use navara_math::{Quat, Vec3};
use serde_json::{Map, Value, json};

use crate::model::Model;
use crate::properties::{BinWriter, PropertyColumn, property_class, write_property_table};

const FLOAT: u32 = 5126;

/// An instance placed in a tile's east-north-up frame.
#[derive(Clone, Debug)]
pub struct Placed {
    /// East, north, up in meters from the tile's origin.
    pub position: Vec3,
    /// Heading in radians, counterclockwise seen from above.
    pub yaw: f64,
    /// Uniform scale of the model.
    pub scale: f64,
    /// Index of the feature whose properties it keeps.
    pub feature: usize,
}

fn add_unique(list: &mut Value, names: &[&str]) {
    let mut out: Vec<Value> = list.as_array().cloned().unwrap_or_default();
    for name in names {
        if !out.iter().any(|v| v == name) {
            out.push(json!(name));
        }
    }
    *list = Value::Array(out);
}

fn floats(values: impl IntoIterator<Item = f64>) -> Vec<u8> {
    values
        .into_iter()
        .flat_map(|v| (v as f32).to_le_bytes())
        .collect()
}

/// The tile's GLB. The instance index is the feature ID
/// (`EXT_instance_features`), which indexes the instances' property table
/// (`EXT_structural_metadata`).
pub fn build_tile_glb(
    model: &Model,
    placed: &[Placed],
    columns: &[PropertyColumn],
    properties: &[Map<String, Value>],
) -> Vec<u8> {
    let mut json = model.json.clone();
    let mut bin = BinWriter {
        bytes: model.bin.clone(),
        buffer_views: json["bufferViews"].as_array().cloned().unwrap_or_default(),
    };
    let mut accessors: Vec<Value> = json["accessors"].as_array().cloned().unwrap_or_default();
    let mut accessor = |bin: &mut BinWriter, data: Vec<u8>, kind: &str| {
        let view = bin.view(&data, 4);
        accessors.push(json!({ "bufferView": view, "componentType": FLOAT, "count": placed.len(), "type": kind }));
        accessors.len() - 1
    };

    // glTF is Y up: east is +X, up is +Y, north is -Z.
    let yaws: Vec<Quat> = placed
        .iter()
        .map(|p| Quat::from_rotation_y(p.yaw))
        .collect();
    let has_properties = !columns.is_empty();
    let mut feature_ids = json!({ "featureCount": placed.len() });
    if has_properties {
        feature_ids["propertyTable"] = json!(0);
    }
    let nodes: Vec<Value> = model
        .parts
        .iter()
        .map(|part| {
            let (mut translation, mut rotation, mut scale) = (Vec::new(), Vec::new(), Vec::new());
            for (p, yaw) in placed.iter().zip(&yaws) {
                let offset = *yaw * part.translation * p.scale;
                let [e, n, u] = p.position.to_array();
                translation.extend([e + offset.x, u + offset.y, -n + offset.z]);
                rotation.extend((*yaw * part.rotation).to_array());
                scale.extend((part.scale * p.scale).to_array());
            }
            json!({
                "mesh": part.mesh,
                "extensions": {
                    "EXT_mesh_gpu_instancing": { "attributes": {
                        "TRANSLATION": accessor(&mut bin, floats(translation), "VEC3"),
                        "ROTATION": accessor(&mut bin, floats(rotation), "VEC4"),
                        "SCALE": accessor(&mut bin, floats(scale), "VEC3"),
                    }},
                    "EXT_instance_features": { "featureIds": [feature_ids] },
                },
            })
        })
        .collect();
    json["scenes"] = json!([{ "nodes": (0..nodes.len()).collect::<Vec<_>>() }]);
    json["scene"] = json!(0);
    json["nodes"] = Value::Array(nodes);
    if let Some(object) = json.as_object_mut() {
        object.remove("animations");
    }

    let mut extensions = vec!["EXT_mesh_gpu_instancing", "EXT_instance_features"];
    if has_properties {
        extensions.push("EXT_structural_metadata");
        let features: Vec<usize> = placed.iter().map(|p| p.feature).collect();
        let table = write_property_table(columns, properties, &features, &mut bin);
        if !json["extensions"].is_object() {
            json["extensions"] = json!({});
        }
        json["extensions"]["EXT_structural_metadata"] = json!({
            "schema": { "id": "scatter", "classes": { "instance": property_class(columns) } },
            "propertyTables": [{ "class": "instance", "count": placed.len(), "properties": table }],
        });
    }
    add_unique(&mut json["extensionsUsed"], &extensions);
    add_unique(
        &mut json["extensionsRequired"],
        &["EXT_mesh_gpu_instancing"],
    );
    json["accessors"] = Value::Array(accessors);
    json["bufferViews"] = Value::Array(bin.buffer_views);
    let mut buffers = vec![json!({ "byteLength": bin.bytes.len() })];
    // A tile stands in the directory of its level, next to the shared files.
    buffers.extend(
        model
            .shared_buffers
            .iter()
            .map(|(name, length)| json!({ "uri": format!("../{name}"), "byteLength": length })),
    );
    json["buffers"] = Value::Array(buffers);
    write_glb(&json, &bin.bytes)
}
