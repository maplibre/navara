#![doc = include_str!("../README.md")]

pub mod config;
pub mod input;
pub mod levels;
pub mod model;
pub mod properties;
pub mod quadtree;
pub mod tile;
pub mod tileset;

use serde::Serialize;
use serde_json::json;

pub use config::Config;
use input::{Instance, read_instances};
use levels::{ModelLevels, read_levels};
use model::read_model;
use properties::{PropertyColumn, property_columns};
use tileset::{GENERATOR, model_tileset, union_region};

/// The tileset of one model, under the root tileset.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTileset {
    pub url: String,
    /// Directory of its tileset, relative to the output.
    pub directory: String,
    pub instances: usize,
    pub tiles: usize,
    pub levels: u32,
    /// Triangles of each level of detail it is drawn with, finest first;
    /// empty when its tiles all draw the model as it is.
    pub lods: Vec<usize>,
}

/// A built tileset and what it holds.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScatterTiles {
    /// Files by path relative to the output directory, the root
    /// `tileset.json` last.
    #[serde(skip)]
    pub files: Vec<(String, Vec<u8>)>,
    /// The models that have instances, in the configuration's order.
    pub models: Vec<ModelTileset>,
    pub properties: Vec<PropertyColumn>,
    /// Features that are not points.
    pub skipped: usize,
    /// Points where no model may be placed.
    pub unplaced: usize,
}

/// A directory name per model, from its file name: `models/oak.glb` is
/// `oak`, and a name that is not plain is `model-<index>`. A name already
/// taken, in any case (file systems may ignore it), gets `-2`, `-3`…
fn directories(urls: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (index, url) in urls.iter().enumerate() {
        let file = url.rsplit(['/', '\\']).next().unwrap_or(url);
        let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
        let plain = !stem.is_empty()
            && stem
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        let base = if plain {
            stem.to_string()
        } else {
            format!("model-{index}")
        };
        let taken = |name: &str| out.iter().any(|d| d.eq_ignore_ascii_case(name));
        let mut name = base.clone();
        for n in 2.. {
            if !taken(&name) {
                break;
            }
            name = format!("{base}-{n}");
        }
        out.push(name);
    }
    out
}

/// Builds a 3D Tiles 1.1 tileset of the instances that `config` makes from
/// the points of `geojson`: one tileset per model, of that model instanced
/// with `EXT_mesh_gpu_instancing`, under a root `tileset.json` that holds
/// them all. `models` are the GLB files of `config`'s models, in its order.
pub fn build_scatter_tiles(
    geojson: &str,
    models: &[Vec<u8>],
    config: &Config,
) -> Result<ScatterTiles, String> {
    let list = config.model_list()?;
    if models.len() != list.len() {
        return Err(format!(
            "{} models configured, {} given",
            list.len(),
            models.len()
        ));
    }
    let read: Vec<_> = list
        .iter()
        .zip(models)
        .map(|(entry, bytes)| {
            let levels = if entry.lods.unwrap_or(config.lods) {
                read_levels(bytes)
            } else {
                read_model(bytes).map(ModelLevels::of_one)
            };
            levels.map_err(|e| format!("{}: {e}", entry.url))
        })
        .collect::<Result<_, _>>()?;
    let heights: Vec<f64> = read.iter().map(|m| m.levels[0].height).collect();
    let input = read_instances(geojson, config, &list, &heights)?;
    if input.instances.is_empty() {
        return Err("no instances: the input has no points where a model may be placed".into());
    }
    let features: Vec<usize> = input.instances.iter().map(|i| i.feature).collect();
    let columns = property_columns(&input.properties, &features, config.properties.as_ref())?;
    let urls: Vec<&str> = list.iter().map(|m| m.url.as_str()).collect();
    let directories = directories(&urls);

    let mut files = Vec::new();
    let mut summaries = Vec::new();
    let mut children = Vec::new();
    let mut regions = Vec::new();
    let mut geometric_error = 0f64;
    for (index, model) in read.into_iter().enumerate() {
        let instances: Vec<&Instance> = input
            .instances
            .iter()
            .filter(|i| i.model == index)
            .collect();
        if instances.is_empty() {
            continue;
        }
        let directory = &directories[index];
        let built = model_tileset(
            &instances,
            &model.levels,
            &model.triangles,
            &columns,
            &input.properties,
            config.max_per_tile,
            directory,
            &mut files,
        );
        files.extend(
            model
                .files
                .into_iter()
                .map(|(name, bytes)| (format!("{directory}/{name}"), bytes)),
        );
        let error = built.json["geometricError"].as_f64().unwrap_or(0.0);
        geometric_error = geometric_error.max(error);
        children.push(json!({
            "boundingVolume": { "region": built.region },
            "geometricError": error,
            "content": { "uri": format!("{directory}/tileset.json") },
        }));
        regions.push(built.region);
        files.push((
            format!("{directory}/tileset.json"),
            built.json.to_string().into_bytes(),
        ));
        summaries.push(ModelTileset {
            url: list[index].url.clone(),
            directory: directory.clone(),
            instances: instances.len(),
            tiles: built.tiles,
            levels: built.levels,
            lods: if model.levels.len() > 1 {
                model.triangles
            } else {
                Vec::new()
            },
        });
    }
    let root = json!({
        "asset": { "version": "1.1", "generator": GENERATOR },
        "geometricError": geometric_error,
        "root": {
            "boundingVolume": { "region": union_region(regions) },
            "geometricError": geometric_error,
            "refine": "ADD",
            "children": children,
        },
    });
    files.push(("tileset.json".into(), root.to_string().into_bytes()));
    Ok(ScatterTiles {
        files,
        models: summaries,
        properties: columns,
        skipped: input.skipped,
        unplaced: input.unplaced,
    })
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod directory_tests {
    use super::directories;

    #[test]
    fn every_model_gets_its_own_directory() {
        assert_eq!(
            directories(&[
                "a/oak.glb",
                "b/oak.glb",
                "model-2.glb",
                "x y.glb",
                "Pine.glb",
                "pine.glb"
            ]),
            ["oak", "oak-2", "model-2", "model-3", "Pine", "pine-2"],
            "repeated names, even in another case, get a number"
        );
    }
}
