use navara_glb::read_glb;
use navara_math::{Mat4, Quat, Vec3};
use serde_json::{Value, json};

use crate::model::tests::{lod_model, triangle_model};
use crate::tileset::ecef;
use crate::{Config, ScatterTiles, build_scatter_tiles};

/// 40 points, every third a pine, each with its height and id.
fn geojson() -> String {
    let features: Vec<Value> = (0..40)
        .map(|i| {
            json!({
                "type": "Feature",
                "geometry": { "type": "Point", "coordinates": [
                    139.75 + f64::from(i % 7) * 2e-4,
                    35.68 + f64::from(i / 7) * 2e-4,
                    40 + i,
                ]},
                "properties": {
                    "id": i,
                    "name": format!("tree {i}"),
                    "attrs": { "leaf": if i % 3 == 0 { "needle" } else { "broad" } },
                    "height": 6 + i % 5,
                },
            })
        })
        .collect();
    json!({ "type": "FeatureCollection", "features": features }).to_string()
}

fn build() -> ScatterTiles {
    let config: Config = serde_json::from_value(json!({
        "models": [
            { "url": "models/oak.glb", "values": ["broad"] },
            { "url": "models/pine.glb", "values": ["needle"] },
        ],
        "modelProperty": ["attrs", "leaf"],
        "sizeProperty": "height",
        "properties": ["id", "name"],
        "maxPerTile": 4,
    }))
    .unwrap();
    build_scatter_tiles(&geojson(), &[triangle_model(), triangle_model()], &config).unwrap()
}

fn json_file(tiles: &ScatterTiles, path: &str) -> Value {
    let (_, bytes) = tiles
        .files
        .iter()
        .find(|(p, _)| p == path)
        .unwrap_or_else(|| panic!("no file {path}"));
    serde_json::from_slice(bytes).unwrap()
}

/// The bytes of buffer view `view` of a tile.
fn view_bytes<'a>(gltf: &Value, bin: &'a [u8], view: &Value) -> &'a [u8] {
    let view = &gltf["bufferViews"][view.as_u64().unwrap() as usize];
    let at = view["byteOffset"].as_u64().unwrap() as usize;
    &bin[at..at + view["byteLength"].as_u64().unwrap() as usize]
}

#[test]
fn one_tileset_per_model_under_the_root() {
    let tiles = build();
    let root = json_file(&tiles, "tileset.json");
    assert_eq!(root["root"]["refine"], "ADD");
    let uris: Vec<_> = root["root"]["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["content"]["uri"].clone())
        .collect();
    assert_eq!(
        uris,
        [json!("oak/tileset.json"), json!("pine/tileset.json")]
    );
    let counts: Vec<_> = tiles.models.iter().map(|m| m.instances).collect();
    assert_eq!(counts, [26, 14]);
    assert!(tiles.models.iter().all(|m| m.levels > 1));
    assert_eq!(tiles.files.last().unwrap().0, "tileset.json");
}

#[test]
fn every_instance_stands_at_its_point_with_its_properties() {
    let tiles = build();
    let mut seen = Vec::new();
    for model in &tiles.models {
        let mut stack = vec![(
            json_file(&tiles, &format!("{}/tileset.json", model.directory))["root"].clone(),
            Mat4::IDENTITY,
        )];
        while let Some((tile, parent)) = stack.pop() {
            let transform: Vec<f64> = serde_json::from_value(tile["transform"].clone()).unwrap();
            let world = parent * Mat4::from_cols_slice(&transform);
            for child in tile["children"].as_array().into_iter().flatten() {
                stack.push((child.clone(), world));
            }
            let Some(uri) = tile["content"]["uri"].as_str() else {
                continue;
            };
            let path = format!("{}/{uri}", model.directory);
            let (_, bytes) = tiles.files.iter().find(|(p, _)| *p == path).unwrap();
            let (gltf, bin) = read_glb(bytes).unwrap();
            let node = &gltf["nodes"][0]["extensions"];
            let attributes = &node["EXT_mesh_gpu_instancing"]["attributes"];
            let f32s = |accessor: &Value| -> Vec<f32> {
                let view = &gltf["accessors"][accessor.as_u64().unwrap() as usize]["bufferView"];
                let bytes = view_bytes(&gltf, bin, view);
                bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|c| f32::from_le_bytes(*c))
                    .collect()
            };
            let translation = f32s(&attributes["TRANSLATION"]);
            let scale = f32s(&attributes["SCALE"]);
            let table =
                &gltf["extensions"]["EXT_structural_metadata"]["propertyTables"][0]["properties"];
            let ids: Vec<f64> = view_bytes(&gltf, bin, &table["id"]["values"])
                .as_chunks::<8>()
                .0
                .iter()
                .map(|c| f64::from_le_bytes(*c))
                .collect();
            assert_eq!(
                node["EXT_instance_features"],
                json!({ "featureIds": [{ "featureCount": ids.len(), "propertyTable": 0 }] })
            );
            for (k, id) in ids.iter().enumerate() {
                let i = *id as i32;
                seen.push(i);
                // The model's part sits 1 above its origin, scaled by 2: the
                // foot is the translation minus the scaled offset, straight up.
                let s = f64::from(scale[k * 3]) / 2.0;
                assert!(
                    (s - f64::from(6 + i % 5) / 3.0).abs() < 1e-5,
                    "height from the property"
                );
                let local = Vec3::new(
                    f64::from(translation[k * 3]),
                    -f64::from(translation[k * 3 + 2]),
                    f64::from(translation[k * 3 + 1]) - s,
                );
                let foot = world.transform_point3(local);
                let expected = ecef(
                    139.75 + f64::from(i % 7) * 2e-4,
                    35.68 + f64::from(i / 7) * 2e-4,
                    f64::from(40 + i),
                );
                assert!(
                    foot.distance(expected) < 1e-2,
                    "instance {i} stands {} m off",
                    foot.distance(expected)
                );
            }
        }
    }
    seen.sort_unstable();
    assert_eq!(seen, (0..40).collect::<Vec<_>>());
}

/// The first tile of the first model's tileset, as JSON and BIN.
fn first_tile(tiles: &ScatterTiles) -> (Value, Vec<u8>) {
    let model = &tiles.models[0];
    let mut tile = json_file(tiles, &format!("{}/tileset.json", model.directory))["root"].clone();
    while tile["content"]["uri"].is_null() {
        tile = tile["children"][0].clone();
    }
    let path = format!(
        "{}/{}",
        model.directory,
        tile["content"]["uri"].as_str().unwrap()
    );
    let (_, bytes) = tiles.files.iter().find(|(p, _)| *p == path).unwrap();
    let (gltf, bin) = read_glb(bytes).unwrap();
    (gltf, bin.to_vec())
}

#[test]
fn a_model_faces_its_heading_as_the_scatter_material_draws_it() {
    // The scatter material turns a model's +Z to the heading: north at 0.
    let one = r#"{ "type": "FeatureCollection", "features": [
        { "type": "Feature", "properties": {}, "geometry": { "type": "Point", "coordinates": [139.75, 35.68] } }
    ]}"#;
    for (heading, east, north) in [(0.0, 0.0, 1.0), (90.0, 1.0, 0.0), (180.0, 0.0, -1.0)] {
        let config: Config =
            serde_json::from_value(json!({ "url": "a.glb", "heading": heading })).unwrap();
        let tiles = build_scatter_tiles(one, &[triangle_model()], &config).unwrap();
        let (gltf, bin) = first_tile(&tiles);
        let rotation =
            &gltf["nodes"][0]["extensions"]["EXT_mesh_gpu_instancing"]["attributes"]["ROTATION"];
        let view = &gltf["accessors"][rotation.as_u64().unwrap() as usize]["bufferView"];
        let q: Vec<f64> = view_bytes(&gltf, &bin, view)
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| f64::from(f32::from_le_bytes(*c)))
            .collect();
        // The tile frame is Y up: east is +X, north is -Z.
        let front = Quat::from_slice(&q[..4]) * Vec3::Z;
        assert!(
            (front.x - east).abs() < 1e-6 && (-front.z - north).abs() < 1e-6,
            "heading {heading}: +Z faces {front:?}"
        );
    }
}

#[test]
fn an_empty_string_column_still_has_a_buffer_view_of_bytes() {
    let one = r#"{ "type": "FeatureCollection", "features": [
        { "type": "Feature", "properties": { "name": "" }, "geometry": { "type": "Point", "coordinates": [139.75, 35.68] } }
    ]}"#;
    let config: Config = serde_json::from_value(json!({ "url": "a.glb" })).unwrap();
    let tiles = build_scatter_tiles(one, &[triangle_model()], &config).unwrap();
    let (gltf, _) = first_tile(&tiles);
    // glTF: a buffer view's byteLength is at least 1.
    for view in gltf["bufferViews"].as_array().unwrap() {
        assert!(view["byteLength"].as_u64().unwrap() >= 1, "{view}");
    }
}

#[test]
fn a_tileset_of_one_tree_refines_while_the_tree_is_seen() {
    // The error with nothing drawn is at least the tree's height (3 m),
    // not the size of the area its one point covers.
    let one = r#"{ "type": "FeatureCollection", "features": [
        { "type": "Feature", "properties": {}, "geometry": { "type": "Point", "coordinates": [179.99999, 89.99999] } }
    ]}"#;
    let config: Config = serde_json::from_value(json!({ "url": "a.glb", "size": 15 })).unwrap();
    let tiles = build_scatter_tiles(one, &[triangle_model()], &config).unwrap();
    let root = json_file(&tiles, "tileset.json");
    assert!(root["geometricError"].as_f64().unwrap() >= 15.0, "{root}");
    // A region stays in range near the antimeridian and a pole.
    let region: Vec<f64> =
        serde_json::from_value(root["root"]["boundingVolume"]["region"].clone()).unwrap();
    let (pi, half) = (std::f64::consts::PI, std::f64::consts::FRAC_PI_2);
    assert!(
        region[0] >= -pi && region[2] <= pi && region[1] >= -half && region[3] <= half,
        "{region:?}"
    );
}

#[test]
fn a_mirrored_instance_still_has_a_region_around_it() {
    // A negative size, as the material takes it: the instances draw
    // mirrored.
    let one = r#"{ "type": "FeatureCollection", "features": [
        { "type": "Feature", "properties": {}, "geometry": { "type": "Point", "coordinates": [139.75, 35.68] } }
    ]}"#;
    let config: Config = serde_json::from_value(json!({ "url": "a.glb", "size": -10 })).unwrap();
    let tiles = build_scatter_tiles(one, &[triangle_model()], &config).unwrap();
    let root = json_file(&tiles, "tileset.json");
    let r: Vec<f64> =
        serde_json::from_value(root["root"]["boundingVolume"]["region"].clone()).unwrap();
    assert!(r[0] < r[2] && r[1] < r[3] && r[4] < r[5], "{r:?}");
}

#[test]
fn a_model_count_that_does_not_match_is_refused() {
    let config: Config = serde_json::from_value(json!({ "url": "a.glb" })).unwrap();
    assert!(build_scatter_tiles(&geojson(), &[], &config).is_err());
}

/// The 40 points with `lod_model`, under `config`.
fn build_lods(config: Value) -> Result<ScatterTiles, String> {
    let config: Config = serde_json::from_value(config).unwrap();
    build_scatter_tiles(&geojson(), &[lod_model()], &config)
}

/// Every tile of the first model's tileset, outer first.
fn tiles_of(tiles: &ScatterTiles) -> Vec<Value> {
    let path = format!("{}/tileset.json", tiles.models[0].directory);
    let mut out = vec![json_file(tiles, &path)["root"].clone()];
    let mut at = 0;
    while at < out.len() {
        let children = out[at]["children"].as_array().cloned();
        out.extend(children.unwrap_or_default());
        at += 1;
    }
    out
}

#[test]
fn with_lods_far_tiles_draw_the_coarsest_level_from_a_file_tiles_share() {
    let tiles = build_lods(json!({
        "url": "oak.glb", "lods": true, "maxPerTile": 4, "sizeProperty": "height",
    }))
    .unwrap();
    assert_eq!(tiles.models[0].lods, [3, 2, 1]);
    let all = tiles_of(&tiles);
    assert_eq!(all[0]["refine"], "REPLACE");
    let file = |path: &str| tiles.files.iter().find(|(p, _)| p == path).map(|(_, b)| b);
    let mut drawn = 0;
    for tile in &all {
        let uri = tile["content"]["uri"].as_str().unwrap();
        let (gltf, bin) = read_glb(file(&format!("oak/{uri}")).unwrap()).unwrap();
        let buffers = gltf["buffers"].as_array().unwrap();
        assert_eq!(buffers.len(), 3);
        assert_eq!(buffers[0]["byteLength"], bin.len());
        // The shared files exist where the tile looks for them.
        for shared in &buffers[1..] {
            let name = shared["uri"].as_str().unwrap().strip_prefix("../").unwrap();
            let bytes = file(&format!("oak/{name}")).unwrap();
            assert_eq!(shared["byteLength"], bytes.len());
        }
        let level = buffers[1]["uri"].as_str().unwrap();
        let instances = &gltf["nodes"][0]["extensions"]["EXT_instance_features"]["featureIds"][0];
        let count = instances["featureCount"].as_u64().unwrap();
        if tile.get("children").is_none() {
            assert_eq!(level, "../lod0.bin");
            drawn += count;
        } else if count == 4 && tile["children"].as_array().unwrap().len() > 1 {
            assert_eq!(level, "../lod2.bin");
        }
    }
    assert_eq!(drawn, 40);
    let mut paths: Vec<&String> = tiles.files.iter().map(|(p, _)| p).collect();
    paths.sort_unstable();
    paths.dedup();
    assert_eq!(paths.len(), tiles.files.len(), "no two files share a path");
}

#[test]
fn an_instance_keeps_its_scale_and_lies_in_the_region_at_every_level() {
    // The coarsest level is 4 m tall and the finest 3 m: 6 m instances are the
    // finest scaled by 2, so the coarsest reaches 8 m.
    let tiles = build_lods(json!({ "url": "oak.glb", "lods": true, "size": 6 })).unwrap();
    for tile in tiles_of(&tiles) {
        let path = format!("oak/{}", tile["content"]["uri"].as_str().unwrap());
        let (_, bytes) = tiles.files.iter().find(|(p, _)| *p == path).unwrap();
        let (gltf, bin) = read_glb(bytes).unwrap();
        let scale =
            &gltf["nodes"][0]["extensions"]["EXT_mesh_gpu_instancing"]["attributes"]["SCALE"];
        let view = &gltf["accessors"][scale.as_u64().unwrap() as usize]["bufferView"];
        let first = view_bytes(&gltf, bin, view).first_chunk::<4>().unwrap();
        // The node's own scale of 2, times the instance's.
        assert_eq!(f32::from_le_bytes(*first), 4.0, "{path}");
        let region = &tile["boundingVolume"]["region"];
        assert_eq!(region[5], 79.0 + 8.0, "the highest foot is at 79 m");
    }
}

#[test]
fn lods_are_off_by_default_and_set_per_model() {
    let refused = build_lods(json!({ "url": "oak.glb" })).unwrap_err();
    assert!(refused.contains("set \"lods\" to true"), "{refused}");
    let entry = |lods: bool| json!([{ "url": "oak.glb", "lods": lods }]);
    assert!(build_lods(json!({ "models": entry(false), "lods": true })).is_err());
    let on = build_lods(json!({ "models": entry(true) })).unwrap();
    assert_eq!(on.models[0].lods.len(), 3);
    // Without coarser levels a model is written as without `lods`.
    let files = |lods: bool| {
        let config: Config =
            serde_json::from_value(json!({ "url": "a.glb", "lods": lods, "maxPerTile": 4 }))
                .unwrap();
        build_scatter_tiles(&geojson(), &[triangle_model()], &config)
            .unwrap()
            .files
    };
    assert!(files(true) == files(false));
}
