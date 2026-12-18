//! A model's levels of detail (`MSFT_lod`), each made a model of its own whose
//! data lies in files that every tile shares.

use std::ops::Range;

use navara_glb::read_glb;
use serde_json::{Map, Value, json};

use crate::model::{Model, check_model, model_of, scene_roots};

/// A model's levels of detail, finest first, and the files they share.
pub struct ModelLevels {
    pub levels: Vec<Model>,
    /// Triangles of each level.
    pub triangles: Vec<usize>,
    /// Files by name, in the model's directory.
    pub files: Vec<(String, Vec<u8>)>,
}

impl ModelLevels {
    /// A model drawn as it is.
    pub fn of_one(model: Model) -> Self {
        Self {
            triangles: vec![triangles(&model)],
            levels: vec![model],
            files: Vec::new(),
        }
    }
}

/// The file of the images, the same in every level.
const TEXTURES: &str = "textures.bin";

fn indices(value: &Value) -> impl Iterator<Item = usize> + '_ {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_u64().map(|v| v as usize))
}

/// The coarser levels of `node`, the next finest first.
fn coarser(node: &Value) -> Vec<usize> {
    indices(&node["extensions"]["MSFT_lod"]["ids"]).collect()
}

/// `json` drawing its level `level`: every node that has levels is replaced,
/// where it stands, by its node of that level (its coarsest when it has
/// fewer).
fn at_level(json: &Value, level: usize) -> Value {
    let mut out = json.clone();
    if level == 0 {
        return out;
    }
    let nodes = json["nodes"].as_array().map_or(&[][..], Vec::as_slice);
    let replace = |list: &mut Value| {
        for id in list.as_array_mut().into_iter().flatten() {
            let Some(node) = id.as_u64().and_then(|i| nodes.get(i as usize)) else {
                continue;
            };
            let ids = coarser(node);
            if let Some(&lower) = ids.get(level - 1).or(ids.last()) {
                *id = json!(lower);
            }
        }
    };
    for (owners, list) in [("scenes", "nodes"), ("nodes", "children")] {
        let owners = out.get_mut(owners).and_then(Value::as_array_mut);
        for list in owners
            .into_iter()
            .flatten()
            .filter_map(|owner| owner.get_mut(list))
        {
            replace(list);
        }
    }
    out
}

fn triangles(model: &Model) -> usize {
    let count = |accessor: &Value| {
        let index = accessor.as_u64().unwrap_or(u64::MAX) as usize;
        model.json["accessors"][index]["count"]
            .as_u64()
            .unwrap_or(0) as usize
    };
    model
        .parts
        .iter()
        .flat_map(|part| {
            model.json["meshes"][part.mesh as usize]["primitives"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .map(|primitive| {
            let vertices = match &primitive["indices"] {
                Value::Null => count(&primitive["attributes"]["POSITION"]),
                indices => count(indices),
            };
            match primitive["mode"].as_u64().unwrap_or(4) {
                4 => vertices / 3,
                5 | 6 => vertices.saturating_sub(2),
                _ => 0,
            }
        })
        .fold(0, usize::saturating_add)
}

/// A list being rebuilt with only the items something refers to.
#[derive(Default)]
struct Kept {
    /// Old indices, in their new order.
    items: Vec<usize>,
}

impl Kept {
    /// Points the index at `slot`, if there is one, to the kept item.
    fn keep(&mut self, slot: Option<&mut Value>) {
        let Some(slot) = slot else { return };
        let Some(old) = slot.as_u64().map(|i| i as usize) else {
            return;
        };
        let new = self
            .items
            .iter()
            .position(|&i| i == old)
            .unwrap_or_else(|| {
                self.items.push(old);
                self.items.len() - 1
            });
        *slot = json!(new);
    }

    fn take(&self, list: &Value) -> Result<Vec<Value>, String> {
        self.items
            .iter()
            .map(|&i| list.get(i).filter(|item| item.is_object()).cloned())
            .collect::<Option<_>>()
            .ok_or_else(|| "the model refers to an item it does not hold".into())
    }
}

/// Bytes of a component type and components of a type, of the accessors whose
/// place in a buffer view is known.
fn element_size(accessor: &Value) -> Option<u64> {
    let component = match accessor["componentType"].as_u64()? {
        5120 | 5121 => 1,
        5122 | 5123 => 2,
        5125 | 5126 => 4,
        _ => return None,
    };
    let components = match accessor["type"].as_str()? {
        "SCALAR" => 1,
        "VEC2" => 2,
        "VEC3" => 3,
        "VEC4" => 4,
        _ => return None,
    };
    Some(component * components)
}

/// The bytes of its view `view` that `accessor` needs, from a multiple of 4;
/// none when they are unknown or run past the view. In an interleaved view
/// they are whole strides, where the view holds them: loaders read the
/// padding after the last element too.
fn bytes_read(accessor: &Value, view: &Value) -> Option<Range<u64>> {
    let size = element_size(accessor)?;
    let stride = view["byteStride"].as_u64();
    let offset = accessor["byteOffset"].as_u64().unwrap_or(0);
    let last = accessor["count"].as_u64()?.checked_sub(1)?;
    let last = last
        .checked_mul(stride.unwrap_or(size))?
        .checked_add(offset)?;
    let length = view["byteLength"].as_u64()?;
    if last.checked_add(size)? > length {
        return None;
    }
    Some(match stride {
        Some(stride) if stride > 0 => {
            let phase = offset % stride;
            let row_end = (last - phase).saturating_add(stride).min(length);
            // An element may reach past its row: an array that starts at no
            // multiple of the stride.
            offset - phase..row_end.max(last + size)
        }
        _ => offset - offset % 4..last + size,
    })
}

/// Narrows each of `views` to the bytes that `accessors` read in it: a file
/// may keep the indices of every level in one view. A view that something
/// else reads (`whole`), or an accessor whose bytes are unknown, is left
/// whole.
fn narrow(accessors: &mut [Value], views: &mut [Value], whole: &[usize]) {
    let mut read: Vec<Option<Range<u64>>> = vec![None; views.len()];
    let mut whole = whole.to_vec();
    let view_of = |accessor: &Value| accessor["bufferView"].as_u64().map(|v| v as usize);
    for accessor in accessors.iter() {
        let Some(view) = view_of(accessor) else {
            continue;
        };
        match bytes_read(accessor, &views[view]) {
            Some(range) => {
                let all = read[view].get_or_insert(range.clone());
                *all = all.start.min(range.start)..all.end.max(range.end);
            }
            None => whole.push(view),
        }
    }
    for view in whole {
        read[view] = None;
    }
    for (view, range) in views.iter_mut().zip(&read) {
        if let Some(range) = range {
            let offset = view["byteOffset"].as_u64().unwrap_or(0);
            view["byteOffset"] = json!(offset.saturating_add(range.start));
            view["byteLength"] = json!(range.end - range.start);
        }
    }
    for accessor in accessors {
        if let Some(Some(range)) = view_of(accessor).map(|view| &read[view]) {
            let offset = accessor["byteOffset"].as_u64().unwrap_or(0);
            accessor["byteOffset"] = json!(offset - range.start);
        }
    }
}

/// Bytes of buffer views packed one after another.
#[derive(Default)]
struct Packed(Vec<u8>);

impl Packed {
    /// Moves `view` of `bin` here, into the buffer `buffer`.
    fn push(&mut self, view: &mut Value, bin: &[u8], buffer: usize) -> Result<(), String> {
        let at = view["byteOffset"].as_u64().unwrap_or(0) as usize;
        let length = view["byteLength"].as_u64().unwrap_or(0) as usize;
        let bytes = at
            .checked_add(length)
            .and_then(|end| bin.get(at..end))
            .ok_or("a buffer view runs past the end of the model's data")?;
        self.0.resize(self.0.len().next_multiple_of(4), 0);
        view["byteOffset"] = json!(self.0.len());
        view["buffer"] = json!(buffer);
        self.0.extend_from_slice(bytes);
        Ok(())
    }
}

/// `model` with only the data its parts draw, moved out of it: its geometry
/// into the returned first file, named `name`, and its images into the
/// second. Buffer 0 stays for the tile's own data.
fn split(mut model: Model, name: &str) -> Result<(Model, Vec<u8>, Vec<u8>), String> {
    let mut meshes = Kept::default();
    for part in &mut model.parts {
        let mut mesh = json!(part.mesh);
        meshes.keep(Some(&mut mesh));
        part.mesh = mesh.as_u64().unwrap_or_default();
    }
    let json = &mut model.json;
    let mut kept_meshes = meshes.take(&json["meshes"])?;
    let (mut accessors, mut views) = (Kept::default(), Kept::default());
    for primitive in kept_meshes
        .iter_mut()
        .filter_map(|mesh| mesh.get_mut("primitives")?.as_array_mut())
        .flatten()
    {
        accessors.keep(primitive.get_mut("indices"));
        let attributes = |set: &mut Value, accessors: &mut Kept| {
            for (_, accessor) in set.as_object_mut().into_iter().flatten() {
                accessors.keep(Some(accessor));
            }
        };
        attributes(&mut primitive["attributes"], &mut accessors);
        for target in primitive
            .get_mut("targets")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            attributes(target, &mut accessors);
        }
        views.keep(primitive.pointer_mut("/extensions/KHR_draco_mesh_compression/bufferView"));
    }
    let mut kept_accessors = accessors.take(&json["accessors"])?;
    for accessor in &mut kept_accessors {
        for path in ["/sparse/indices/bufferView", "/sparse/values/bufferView"] {
            views.keep(accessor.pointer_mut(path));
        }
    }
    // So far the views are read by something else than an accessor's elements.
    let whole: Vec<usize> = (0..views.items.len()).collect();
    for accessor in &mut kept_accessors {
        views.keep(accessor.get_mut("bufferView"));
    }
    let geometry_views = views.items.len();
    for image in json
        .get_mut("images")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        views.keep(image.get_mut("bufferView"));
    }
    let mut kept_views = views.take(&json["bufferViews"])?;
    narrow(
        &mut kept_accessors,
        &mut kept_views[..geometry_views],
        &whole,
    );
    let (mut geometry, mut textures) = (Packed::default(), Packed::default());
    for (i, view) in kept_views.iter_mut().enumerate() {
        if view.get("extensions").is_some() {
            return Err("compressed buffer views are not supported with \"lods\"".into());
        }
        if i < geometry_views {
            geometry.push(view, &model.bin, 1)?;
        } else {
            textures.push(view, &model.bin, 2)?;
        }
    }
    model.shared_buffers = vec![(name.to_string(), geometry.0.len())];
    if !textures.0.is_empty() {
        model
            .shared_buffers
            .push((TEXTURES.to_string(), textures.0.len()));
    }
    json["meshes"] = Value::Array(kept_meshes);
    json["accessors"] = Value::Array(kept_accessors);
    json["bufferViews"] = Value::Array(kept_views);
    model.bin = Vec::new();
    Ok((model, geometry.0, textures.0))
}

/// Removes `name` from the lists of extensions: its nodes are gone.
fn forget_extension(json: &mut Map<String, Value>, name: &str) {
    for key in ["extensionsUsed", "extensionsRequired"] {
        if let Some(list) = json.get_mut(key).and_then(Value::as_array_mut) {
            list.retain(|e| e != name);
            if list.is_empty() {
                json.remove(key);
            }
        }
    }
}

/// Reads a model's GLB and its levels of detail. A level with no fewer
/// triangles than the one before it is left out, so a model without levels,
/// or with no coarser one, is one level that keeps its data.
pub fn read_levels(bytes: &[u8]) -> Result<ModelLevels, String> {
    let (mut json, bin) = read_glb(bytes)?;
    check_model(&json)?;
    let count = 1 + json["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|node| coarser(node).len())
        .max()
        .unwrap_or(0);
    if let Some(object) = json.as_object_mut() {
        forget_extension(object, "MSFT_lod");
    }
    let mut levels: Vec<Model> = Vec::new();
    let mut sizes: Vec<usize> = Vec::new();
    for level in 0..count {
        let json = at_level(&json, level);
        let roots = scene_roots(&json)?;
        let model =
            model_of(json, bin, &roots).map_err(|e| format!("level of detail {level}: {e}"))?;
        let size = triangles(&model);
        if sizes.last().is_none_or(|&finer| size < finer) {
            levels.push(model);
            sizes.push(size);
        }
    }
    let mut files = Vec::new();
    if levels.len() > 1 {
        let mut images = Vec::new();
        levels = levels
            .into_iter()
            .enumerate()
            .map(|(i, model)| {
                let name = format!("lod{i}.bin");
                let (model, geometry, textures) = split(model, &name)?;
                files.push((name, geometry));
                images = textures;
                Ok(model)
            })
            .collect::<Result<_, String>>()?;
        if !images.is_empty() {
            files.push((TEXTURES.to_string(), images));
        }
    }
    Ok(ModelLevels {
        levels,
        triangles: sizes,
        files,
    })
}

#[cfg(test)]
mod tests {
    use navara_glb::write_glb;

    use super::*;
    use crate::model::tests::{lod_model, triangle_model};

    #[test]
    fn each_level_keeps_its_own_data_in_its_file_and_the_images_in_one() {
        let read = read_levels(&lod_model()).unwrap();
        assert_eq!(read.triangles, [3, 2, 1]);
        let files: Vec<(&str, &[u8])> = read
            .files
            .iter()
            .map(|(name, bytes)| (name.as_str(), bytes.as_slice()))
            .collect();
        assert_eq!(
            files,
            [
                ("lod0.bin", &[0u8; 108][..]),
                ("lod1.bin", &[1; 72]),
                ("lod2.bin", &[2; 36]),
                ("textures.bin", b"image"),
            ]
        );
        for (level, model) in read.levels.iter().enumerate() {
            assert!(model.bin.is_empty());
            assert_eq!(model.parts.len(), 1);
            assert_eq!(model.parts[0].mesh, 0, "the other levels' meshes are gone");
            assert_eq!(
                model.json["accessors"].as_array().map(Vec::len),
                Some(1),
                "level {level}"
            );
            let views = &model.json["bufferViews"];
            assert_eq!(views[0]["buffer"], 1);
            assert_eq!(views[0]["byteOffset"], 0);
            assert_eq!(views[1]["buffer"], 2);
            assert_eq!(model.json["images"][0]["bufferView"], 1);
            assert!(model.json.get("extensionsUsed").is_none());
        }
        // A level stands under the parent of the node it replaces.
        assert_eq!(read.levels[2].parts[0].translation.y, 1.0);
        assert_eq!(read.levels[2].height, 4.0);
    }

    #[test]
    fn a_model_without_a_coarser_level_keeps_its_data() {
        let plain = read_levels(&triangle_model()).unwrap();
        assert_eq!((plain.levels.len(), plain.files.len()), (1, 0));
        assert!(!plain.levels[0].bin.is_empty());
        // A level that is no lighter than the one before it is left out.
        let bytes = lod_model();
        let (mut json, bin) = read_glb(&bytes).unwrap();
        for level in [1, 2] {
            json["meshes"][level] = json["meshes"][0].clone();
        }
        let same = read_levels(&write_glb(&json, bin)).unwrap();
        assert_eq!((same.triangles, same.files.len()), (vec![3], 0));
        assert!(
            same.levels[0].json.get("extensionsUsed").is_none(),
            "the tiles hold no node with MSFT_lod"
        );
    }

    #[test]
    fn a_level_that_cannot_be_read_is_refused() {
        let bytes = lod_model();
        let (json, bin) = read_glb(&bytes).unwrap();
        let error = |edit: fn(&mut Value)| {
            let mut json = json.clone();
            edit(&mut json);
            read_levels(&write_glb(&json, bin)).err().unwrap()
        };
        assert_eq!(
            error(|json| json["nodes"][1]["extensions"]["MSFT_lod"]["ids"] = json!([9])),
            "level of detail 1: the model's nodes are malformed or form a cycle"
        );
        assert_eq!(
            error(|json| json["bufferViews"][3]["byteOffset"] = json!(1 << 20)),
            "a buffer view runs past the end of the model's data"
        );
        assert_eq!(
            error(|json| json["bufferViews"][1]["extensions"] = json!({})),
            "compressed buffer views are not supported with \"lods\""
        );
    }

    /// `lod_model` with indices of every level, 16-bit, in one buffer view, as
    /// glTF writers keep them.
    fn indexed_model() -> Vec<u8> {
        let bytes = lod_model();
        let (mut json, bin) = read_glb(&bytes).unwrap();
        let mut bin = bin.to_vec();
        let start = bin.len();
        for (level, triangles) in [3u16, 2, 1].into_iter().enumerate() {
            json["meshes"][level]["primitives"][0]["indices"] = json!(3 + level);
            let offset = bin.len() - start;
            json["accessors"].as_array_mut().unwrap().push(json!({
                "bufferView": 4, "byteOffset": offset, "componentType": 5123,
                "count": triangles * 3, "type": "SCALAR"
            }));
            for i in 0..triangles * 3 {
                bin.extend_from_slice(&i.to_le_bytes());
            }
        }
        json["bufferViews"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "buffer": 0, "byteOffset": start, "byteLength": bin.len() - start }));
        json["buffers"][0]["byteLength"] = json!(bin.len());
        write_glb(&json, &bin)
    }

    #[test]
    fn a_view_shared_by_the_levels_is_cut_for_each() {
        let read = read_levels(&indexed_model()).unwrap();
        for (level, count) in [9usize, 6, 3].into_iter().enumerate() {
            let model = &read.levels[level];
            let (_, file) = &read.files[level];
            let primitive = &model.json["meshes"][0]["primitives"][0];
            let accessor =
                &model.json["accessors"][primitive["indices"].as_u64().unwrap() as usize];
            let view =
                &model.json["bufferViews"][accessor["bufferView"].as_u64().unwrap() as usize];
            let at =
                view["byteOffset"].as_u64().unwrap() + accessor["byteOffset"].as_u64().unwrap();
            assert_eq!(at % 2, 0);
            let indices: Vec<u16> = file[at as usize..][..count * 2]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| u16::from_le_bytes(*c))
                .collect();
            assert_eq!(indices, (0..count as u16).collect::<Vec<_>>());
            // Its positions, its indices and at most the bytes that align them.
            assert!(
                file.len() <= count * 12 + count * 2 + 4,
                "level {level}: {} bytes",
                file.len()
            );
        }
    }

    #[test]
    fn strips_and_fans_count_the_triangles_they_draw() {
        let bytes = lod_model();
        let (json, bin) = read_glb(&bytes).unwrap();
        for (mode, expected) in [(4, 3), (5, 7), (6, 7), (1, 0)] {
            let mut json = json.clone();
            json["meshes"][0]["primitives"][0]["mode"] = json!(mode);
            json["nodes"][1]
                .as_object_mut()
                .unwrap()
                .remove("extensions");
            let read = read_levels(&write_glb(&json, bin)).unwrap();
            assert_eq!(read.triangles, [expected], "mode {mode}");
        }
    }

    #[test]
    fn an_interleaved_view_is_cut_at_whole_strides() {
        // Two levels of 2 and 1 triangles in one view of 12-byte positions
        // and 3-byte colors, padded to strides of 16.
        let bytes = lod_model();
        let (mut json, bin) = read_glb(&bytes).unwrap();
        let start = bin.len();
        let mut bin = bin.to_vec();
        bin.resize(start + 9 * 16, 7);
        json["bufferViews"].as_array_mut().unwrap().push(
            json!({ "buffer": 0, "byteOffset": start, "byteLength": 9 * 16, "byteStride": 16 }),
        );
        for (level, (first, count)) in [(1, (0, 6)), (2, (6, 3))] {
            let accessors = json["accessors"].as_array_mut().unwrap();
            accessors[level]["bufferView"] = json!(4);
            accessors[level]["byteOffset"] = json!(first * 16);
            accessors.push(json!({
                "bufferView": 4, "byteOffset": first * 16 + 12, "componentType": 5121,
                "normalized": true, "count": count, "type": "VEC3"
            }));
            let color = accessors.len() - 1;
            json["meshes"][level]["primitives"][0]["attributes"]["COLOR_0"] = json!(color);
        }
        json["buffers"][0]["byteLength"] = json!(bin.len());
        let read = read_levels(&write_glb(&json, &bin)).unwrap();
        for (level, count) in [(1, 6), (2, 3)] {
            let model = &read.levels[level].json;
            assert_eq!(read.files[level].1.len(), count * 16, "level {level}");
            assert_eq!(model["bufferViews"][0]["byteLength"], count * 16);
            assert_eq!(model["accessors"][0]["byteOffset"], 12, "colors");
            assert_eq!(model["accessors"][1]["byteOffset"], 0, "positions");
        }
        // Two arrays one after the other in a view of stride 12: the second
        // starts inside a row, and its last element ends past its own.
        let mut two = json.clone();
        two["bufferViews"][4]["byteStride"] = json!(12);
        two["accessors"][2]["byteOffset"] = json!(80);
        two["meshes"][2]["primitives"][0]["attributes"]
            .as_object_mut()
            .unwrap()
            .remove("COLOR_0");
        let read = read_levels(&write_glb(&two, &bin)).unwrap();
        let model = &read.levels[2].json;
        let start = model["accessors"][0]["byteOffset"].as_u64().unwrap();
        assert_eq!(start, 80 % 12);
        assert_eq!(model["bufferViews"][0]["byteLength"], start + 3 * 12);
        // A last element without padding, as a file may end, is read too.
        bin.truncate(bin.len() - 1);
        json["bufferViews"][4]["byteLength"] = json!(9 * 16 - 1);
        json["buffers"][0]["byteLength"] = json!(bin.len());
        let read = read_levels(&write_glb(&json, &bin)).unwrap();
        assert_eq!(read.files[2].1.len(), 3 * 16 - 1);
    }

    #[test]
    fn a_view_that_is_read_in_an_unknown_way_is_left_whole() {
        let bytes = indexed_model();
        let (json, bin) = read_glb(&bytes).unwrap();
        let whole = json["bufferViews"][4]["byteLength"].as_u64().unwrap() as usize;
        let edits: [fn(&mut Value); 3] = [
            |json| json["accessors"][5]["count"] = json!(1000),
            |json| json["accessors"][5]["type"] = json!("OTHER"),
            |json| {
                json["accessors"][2]["sparse"] = json!({
                    "count": 1, "indices": { "bufferView": 4, "componentType": 5123 },
                    "values": { "bufferView": 3 }
                });
            },
        ];
        for (i, edit) in edits.into_iter().enumerate() {
            let mut json = json.clone();
            edit(&mut json);
            // The coarsest level draws few triangles whatever the edit.
            json["accessors"][3]["count"] = json!(9000);
            json["accessors"][4]["count"] = json!(6000);
            let read = read_levels(&write_glb(&json, bin)).unwrap();
            let (_, coarsest) = read.files.iter().rfind(|(n, _)| n == "lod2.bin").unwrap();
            assert_eq!(coarsest.len(), 36 + whole, "edit {i}");
        }
    }

    #[test]
    fn the_elements_of_every_attribute_have_a_known_size() {
        for (component, bytes) in [
            (5120, 1),
            (5121, 1),
            (5122, 2),
            (5123, 2),
            (5125, 4),
            (5126, 4),
        ] {
            for (kind, count) in [("SCALAR", 1), ("VEC2", 2), ("VEC3", 3), ("VEC4", 4)] {
                let accessor = json!({ "componentType": component, "type": kind });
                assert_eq!(element_size(&accessor), Some(bytes * count), "{accessor}");
            }
        }
    }

    /// Every place in `value`, as a JSON pointer.
    fn places(value: &Value, at: &str, out: &mut Vec<String>) {
        out.push(at.to_string());
        match value {
            Value::Array(list) => {
                for (i, v) in list.iter().enumerate() {
                    places(v, &format!("{at}/{i}"), out);
                }
            }
            Value::Object(object) => {
                for (key, v) in object {
                    places(v, &format!("{at}/{key}"), out);
                }
            }
            _ => {}
        }
    }

    #[test]
    fn a_malformed_model_never_panics() {
        let bytes = indexed_model();
        let (mut json, bin) = read_glb(&bytes).unwrap();
        json["bufferViews"][1]["byteStride"] = json!(12);
        let json = json;
        let mut all = Vec::new();
        places(&json, "", &mut all);
        assert!(all.len() > 100);
        let mut refused = 0;
        for place in &all {
            for bad in [
                json!(null),
                json!(0),
                json!(7),
                json!(u64::MAX),
                json!(-1),
                json!("text"),
                json!([]),
                json!({}),
            ] {
                let mut json = json.clone();
                *json.pointer_mut(place).unwrap() = bad;
                refused += usize::from(read_levels(&write_glb(&json, bin)).is_err());
            }
        }
        assert!(refused > 100, "{refused} refused");
    }
}
