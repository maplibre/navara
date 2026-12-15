pub use navara_glb::*;

use navara_math::{Mat4, Quat, Vec3};
use serde_json::Value;

/// Mesh nodes reachable from `roots`, with their world matrices, in
/// depth-first order. `None` when a node is missing, malformed or reached
/// twice (glTF node trees are disjoint, so a node reached twice is a cycle).
pub fn mesh_nodes(nodes: &[Value], roots: &[usize]) -> Option<Vec<(usize, Mat4)>> {
    let mut visited = vec![false; nodes.len()];
    let mut stack: Vec<(usize, Mat4)> = roots.iter().rev().map(|&n| (n, Mat4::IDENTITY)).collect();
    let mut found = Vec::new();
    while let Some((index, parent)) = stack.pop() {
        if std::mem::replace(visited.get_mut(index)?, true) {
            return None;
        }
        let node = &nodes[index];
        let world = parent * local_matrix(node)?;
        if node.get("mesh").is_some() {
            found.push((index, world));
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for child in children.iter().rev() {
                stack.push((child.as_u64()? as usize, world));
            }
        }
    }
    Some(found)
}

/// A node's `matrix`, or its `translation`, `rotation` and `scale`.
/// `None` when one is malformed.
pub fn local_matrix(node: &Value) -> Option<Mat4> {
    let floats = |key: &str| -> Option<Option<Vec<f64>>> {
        let Some(value) = node.get(key) else {
            return Some(None);
        };
        value
            .as_array()?
            .iter()
            .map(Value::as_f64)
            .collect::<Option<Vec<_>>>()
            .map(Some)
    };
    if let Some(m) = floats("matrix")? {
        return Some(Mat4::from_cols_slice(m.get(..16)?));
    }
    let t =
        floats("translation")?.map_or(Some(Vec3::ZERO), |t| Some(Vec3::from_slice(t.get(..3)?)))?;
    let r = match floats("rotation")? {
        Some(r) => Quat::from_slice(r.get(..4)?),
        None => Quat::IDENTITY,
    };
    let s = floats("scale")?.map_or(Some(Vec3::ONE), |s| Some(Vec3::from_slice(s.get(..3)?)))?;
    Some(Mat4::from_scale_rotation_translation(s, r, t))
}
