use navara_glb::read_glb;
use navara_math::{Mat4, Vec3};
use serde_json::{Value, json};

use crate::model::tests::triangle_model;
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

#[test]
fn a_model_count_that_does_not_match_is_refused() {
    let config: Config = serde_json::from_value(json!({ "url": "a.glb" })).unwrap();
    assert!(build_scatter_tiles(&geojson(), &[], &config).is_err());
}
