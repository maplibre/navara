//! A model ready to be instanced in tiles.

use navara_glb::read_glb;
use navara_math::{Quat, Vec3};
use navara_parser::glb::mesh_nodes;
use serde_json::Value;

/// One mesh of a model, placed in model space.
#[derive(Clone, Debug, PartialEq)]
pub struct ModelPart {
    pub mesh: u64,
    pub translation: Vec3,
    pub rotation: Quat,
    pub scale: Vec3,
}

/// A model: a self-contained GLB, Y up, in meters, with its origin at the
/// point that stands on the ground.
#[derive(Clone, Debug)]
pub struct Model {
    pub json: Value,
    pub bin: Vec<u8>,
    /// The files that hold its data instead, in its directory: name and
    /// length of the glTF buffers 1, 2…; none when `bin` holds it.
    pub shared_buffers: Vec<(String, usize)>,
    /// Its meshes, flattened with their placement in model space, since
    /// `EXT_mesh_gpu_instancing` instances one node's mesh at a time.
    pub parts: Vec<ModelPart>,
    /// Top of the model above its origin, in meters.
    pub height: f64,
    /// Farthest horizontal reach from the origin, in meters.
    pub radius: f64,
}

fn f64s(value: &Value) -> Option<Vec<f64>> {
    value.as_array()?.iter().map(Value::as_f64).collect()
}

/// Reads a model's GLB and measures it.
pub fn read_model(bytes: &[u8]) -> Result<Model, String> {
    let (json, bin) = read_glb(bytes)?;
    check_model(&json)?;
    // Only the scene's nodes are instanced: the coarser levels would be
    // copied into every tile and never drawn.
    if has_extension(&json, "MSFT_lod") {
        return Err(
            "the model holds levels of detail (MSFT_lod): set \"lods\" to true to use them".into(),
        );
    }
    let roots = scene_roots(&json)?;
    model_of(json, bin, &roots)
}

fn has_extension(json: &Value, name: &str) -> bool {
    json["extensionsUsed"]
        .as_array()
        .is_some_and(|list| list.iter().any(|e| e == name))
}

/// Refuses what a model to be instanced may not hold.
pub(crate) fn check_model(json: &Value) -> Result<(), String> {
    let list = |key: &str| json[key].as_array().map_or(&[][..], Vec::as_slice);
    let buffers = list("buffers");
    if buffers.len() > 1 || buffers.iter().any(|b| b.get("uri").is_some()) {
        return Err("the model must keep its data in the GLB's own buffer".into());
    }
    if list("images").iter().any(|i| i.get("uri").is_some()) {
        return Err("the model must embed its images".into());
    }
    if !list("skins").is_empty() {
        return Err("skinned models are not supported".into());
    }
    if json["extensions"].get("EXT_structural_metadata").is_some() {
        return Err("the model must not carry EXT_structural_metadata".into());
    }
    Ok(())
}

const MALFORMED: &str = "the model's nodes are malformed or form a cycle";

/// The root nodes of the model's scene.
pub(crate) fn scene_roots(json: &Value) -> Result<Vec<usize>, String> {
    json["scenes"][json["scene"].as_u64().unwrap_or(0) as usize]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|n| n.as_u64().map(|n| n as usize))
        .collect::<Option<_>>()
        .ok_or_else(|| MALFORMED.into())
}

/// What a stored component of `accessor` is divided by to get its value: the
/// `min` and `max` of normalized integers are the stored ones.
fn divisor(accessor: &Value) -> f64 {
    if accessor["normalized"] != true {
        return 1.0;
    }
    match accessor["componentType"].as_u64() {
        Some(5120) => 127.0,
        Some(5121) => 255.0,
        Some(5122) => 32767.0,
        Some(5123) => 65535.0,
        _ => 1.0,
    }
}

/// The model that the nodes `roots` of `json` draw, measured.
pub(crate) fn model_of(json: Value, bin: &[u8], roots: &[usize]) -> Result<Model, String> {
    let nodes = json["nodes"].as_array().map_or(&[][..], Vec::as_slice);
    let found = mesh_nodes(nodes, roots).ok_or(MALFORMED)?;
    let mut parts = Vec::new();
    let (mut height, mut radius) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    for (index, world) in found {
        let mesh = json["nodes"][index]["mesh"]
            .as_u64()
            .ok_or("a node names its mesh by its index")?;
        let (scale, rotation, translation) = world.to_scale_rotation_translation();
        parts.push(ModelPart {
            mesh,
            translation,
            rotation,
            scale,
        });
        for primitive in json["meshes"][mesh as usize]["primitives"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let accessor = &json["accessors"][primitive["attributes"]["POSITION"]
                .as_u64()
                .unwrap_or(u64::MAX) as usize];
            let (Some(lo), Some(hi)) = (
                f64s(&accessor["min"]).filter(|v| v.len() == 3),
                f64s(&accessor["max"]).filter(|v| v.len() == 3),
            ) else {
                return Err("POSITION accessors need min and max of 3 numbers".into());
            };
            let divisor = divisor(accessor);
            let [lo, hi] = [lo, hi].map(|v| [0, 1, 2].map(|i| v[i] / divisor));
            for x in [lo[0], hi[0]] {
                for y in [lo[1], hi[1]] {
                    for z in [lo[2], hi[2]] {
                        let p = world.transform_point3(Vec3::new(x, y, z));
                        height = height.max(p.y);
                        radius = radius.max(p.x.hypot(p.z));
                    }
                }
            }
        }
    }
    if parts.is_empty() {
        return Err("the model has no mesh".into());
    }
    // Sizes scale the model by its height.
    if !(height.is_finite() && height > 0.0 && radius.is_finite()) {
        return Err("the model must reach above its origin".into());
    }
    Ok(Model {
        json,
        bin: bin.to_vec(),
        shared_buffers: Vec::new(),
        parts,
        height,
        radius,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use navara_glb::write_glb;
    use serde_json::json;

    use super::*;

    /// A one-triangle model: its mesh node sits under a parent, moved up by
    /// 1 and scaled by 2, so the model spans 0..3 in height.
    pub(crate) fn triangle_model() -> Vec<u8> {
        let positions: Vec<u8> = [0f32, 0., 0., 1., 0., 0., 0., 1., 0.]
            .iter()
            .flat_map(|f| f.to_le_bytes())
            .collect();
        write_glb(
            &json!({
                "asset": { "version": "2.0" },
                "scene": 0,
                "scenes": [{ "nodes": [0] }],
                "nodes": [
                    { "children": [1] },
                    { "mesh": 0, "translation": [0, 1, 0], "scale": [2, 2, 2] }
                ],
                "meshes": [{ "primitives": [{ "attributes": { "POSITION": 0 } }] }],
                "accessors": [{
                    "bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3",
                    "min": [0, 0, 0], "max": [1, 1, 0]
                }],
                "bufferViews": [{ "buffer": 0, "byteOffset": 0, "byteLength": 36 }],
                "buffers": [{ "byteLength": 36 }]
            }),
            &positions,
        )
    }

    /// `triangle_model` with two coarser levels (`MSFT_lod`) of its mesh node:
    /// 3, 2 and 1 triangles, the coarsest reaching 4 m up instead of 3, each
    /// level with bytes of its own (its number) and all with one image.
    pub(crate) fn lod_model() -> Vec<u8> {
        let bytes = triangle_model();
        let (mut json, _) = read_glb(&bytes).unwrap();
        let mut bin = Vec::new();
        let (mut accessors, mut views, mut meshes) = (Vec::new(), Vec::new(), Vec::new());
        // The image lies first, so every level's data moves when it is split.
        views.push(json!({ "buffer": 0, "byteOffset": 0, "byteLength": 5 }));
        bin.extend_from_slice(b"image\0\0\0");
        for (level, triangles) in [3, 2, 1].into_iter().enumerate() {
            let length = triangles * 36;
            views.push(json!({ "buffer": 0, "byteOffset": bin.len(), "byteLength": length }));
            bin.resize(bin.len() + length, level as u8);
            let top = if level == 2 { 1.5 } else { 1.0 };
            accessors.push(json!({
                "bufferView": level + 1, "componentType": 5126, "count": triangles * 3,
                "type": "VEC3", "min": [0, 0, 0], "max": [1, top, 0]
            }));
            meshes.push(json!({ "primitives": [{ "attributes": { "POSITION": level } }] }));
        }
        json["bufferViews"] = json!(views);
        json["accessors"] = json!(accessors);
        json["meshes"] = json!(meshes);
        json["images"] = json!([{ "bufferView": 0, "mimeType": "image/png" }]);
        json["buffers"] = json!([{ "byteLength": bin.len() }]);
        json["extensionsUsed"] = json!(["MSFT_lod"]);
        json["nodes"][1]["extensions"] = json!({ "MSFT_lod": { "ids": [2, 3] } });
        for mesh in [1, 2] {
            let mut node = json["nodes"][1].clone();
            node.as_object_mut().unwrap().remove("extensions");
            node["mesh"] = json!(mesh);
            json["nodes"].as_array_mut().unwrap().push(node);
        }
        write_glb(&json, &bin)
    }

    #[test]
    fn a_model_is_flattened_and_measured() {
        let model = read_model(&triangle_model()).unwrap();
        assert_eq!(model.parts.len(), 1);
        assert_eq!(model.parts[0].translation, Vec3::new(0., 1., 0.));
        assert_eq!(model.parts[0].scale, Vec3::splat(2.));
        assert_eq!(model.height, 3.0);
        assert_eq!(model.radius, 2.0);
    }

    /// `triangle_model` with its JSON changed by `edit`.
    fn edited(edit: impl FnOnce(&mut Value)) -> Vec<u8> {
        let bytes = triangle_model();
        let (mut json, bin) = read_glb(&bytes).unwrap();
        edit(&mut json);
        write_glb(&json, bin)
    }

    #[test]
    fn a_model_with_normalized_positions_is_measured_by_their_values() {
        for (component, most) in [(5120, 127), (5121, 255), (5122, 32767), (5123, 65535)] {
            let stored = edited(|json| {
                json["accessors"][0]["componentType"] = json!(component);
                json["accessors"][0]["normalized"] = json!(true);
                json["accessors"][0]["max"] = json!([most, most, 0]);
            });
            let model = read_model(&stored).unwrap();
            assert_eq!((model.height, model.radius), (3.0, 2.0), "{component}");
        }
    }

    #[test]
    fn a_model_that_cannot_be_measured_is_refused() {
        let flat = edited(|json| {
            json["nodes"][1]["translation"] = json!([0, -5, 0]);
        });
        assert_eq!(
            read_model(&flat).unwrap_err(),
            "the model must reach above its origin"
        );
        let short = edited(|json| json["accessors"][0]["max"] = json!([1, 1]));
        assert_eq!(
            read_model(&short).unwrap_err(),
            "POSITION accessors need min and max of 3 numbers"
        );
        let lod = edited(|json| json["extensionsUsed"] = json!(["MSFT_lod"]));
        assert_eq!(
            read_model(&lod).unwrap_err(),
            "the model holds levels of detail (MSFT_lod): set \"lods\" to true to use them"
        );
        let cycle = edited(|json| json["nodes"][1]["children"] = json!([0]));
        assert_eq!(
            read_model(&cycle).unwrap_err(),
            "the model's nodes are malformed or form a cycle"
        );
    }

    #[test]
    fn a_model_whose_data_lies_outside_the_glb_is_refused() {
        let (mut json, bin) = {
            let bytes = triangle_model();
            let (json, bin) = read_glb(&bytes).unwrap();
            (json, bin.to_vec())
        };
        json["buffers"][0]["uri"] = json!("tree.bin");
        assert_eq!(
            read_model(&write_glb(&json, &bin)).unwrap_err(),
            "the model must keep its data in the GLB's own buffer"
        );
    }
}
