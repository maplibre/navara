//! A model ready to be instanced in tiles.

use navara_glb::read_glb;
use navara_math::{Mat4, Quat, Vec3};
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

fn local_matrix(node: &Value) -> Mat4 {
    if let Some(m) = f64s(&node["matrix"]).filter(|m| m.len() == 16) {
        return Mat4::from_cols_slice(&m);
    }
    let vec3 = |key: &str, default: Vec3| {
        f64s(&node[key])
            .filter(|v| v.len() == 3)
            .map_or(default, |v| Vec3::from_slice(&v))
    };
    let rotation = f64s(&node["rotation"])
        .filter(|q| q.len() == 4)
        .map_or(Quat::IDENTITY, |q| Quat::from_slice(&q));
    Mat4::from_scale_rotation_translation(
        vec3("scale", Vec3::ONE),
        rotation,
        vec3("translation", Vec3::ZERO),
    )
}

/// Reads a model's GLB and measures it.
pub fn read_model(bytes: &[u8]) -> Result<Model, String> {
    let (json, bin) = read_glb(bytes)?;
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

    let nodes = list("nodes");
    let mut parts = Vec::new();
    let (mut height, mut radius) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut stack: Vec<(u64, Mat4)> = Vec::new();
    let scene = &json["scenes"][json["scene"].as_u64().unwrap_or(0) as usize];
    for root in scene["nodes"].as_array().into_iter().flatten() {
        stack.push((
            root.as_u64().ok_or("a scene names a node by its index")?,
            Mat4::IDENTITY,
        ));
    }
    while let Some((index, parent)) = stack.pop() {
        let node = nodes
            .get(index as usize)
            .ok_or("a scene names a missing node")?;
        let world = parent * local_matrix(node);
        if let Some(mesh) = node["mesh"].as_u64() {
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
                    .unwrap_or(u64::MAX)
                    as usize];
                let (Some(lo), Some(hi)) = (f64s(&accessor["min"]), f64s(&accessor["max"])) else {
                    return Err("POSITION accessors need min and max".into());
                };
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
        for child in node["children"].as_array().into_iter().flatten() {
            stack.push((
                child.as_u64().ok_or("a node names a child by its index")?,
                world,
            ));
        }
    }
    if parts.is_empty() {
        return Err("the model has no mesh".into());
    }
    Ok(Model {
        json,
        bin: bin.to_vec(),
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

    #[test]
    fn a_model_is_flattened_and_measured() {
        let model = read_model(&triangle_model()).unwrap();
        assert_eq!(model.parts.len(), 1);
        assert_eq!(model.parts[0].translation, Vec3::new(0., 1., 0.));
        assert_eq!(model.parts[0].scale, Vec3::splat(2.));
        assert_eq!(model.height, 3.0);
        assert_eq!(model.radius, 2.0);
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
