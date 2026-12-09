//! glTF Features (3D Tiles 1.1) format parser implementation for the `TileContentParser` trait.

use bevy_log::warn;
use navara_core::CRS;
use navara_feature_component::batch::{
    BatchProperty, BatchTableValue, FeatureBatchId, GlobalBatchIds, GltfFeatureIdSet,
    GltfPropertyTable,
};
use navara_feature_component::model::TileFeatureIdSets;
use navara_material::ModelInternalMaterial;
use navara_math::Vec3;
use navara_parser::cesium3dtiles::property_table::{
    FeatureIdLabels, FeatureIdSet, GlbSchemaParser, primary_first,
};

use crate::tile_content_parser::{
    ParseContext, ParsedTileContent, TileContentParser, gltf_placement,
};

use super::{
    RenderedCesium3dTileContentGltfFeaturesMarker, requester::GltfFeaturesDataRequesterMarker,
};

/// glTF Features (3D Tiles 1.1) tile content parser.
///
/// Parses `EXT_mesh_features` and `EXT_structural_metadata` extensions
/// from GLB data to extract feature IDs and property tables.
pub struct GltfFeaturesParser;

impl TileContentParser for GltfFeaturesParser {
    type RenderedMarker = RenderedCesium3dTileContentGltfFeaturesMarker;
    type RequesterMarker = GltfFeaturesDataRequesterMarker;
    const BIN_IS_GLTF: bool = true;

    fn parse(ctx: &mut ParseContext) -> Option<ParsedTileContent> {
        let glb_bin = ctx.buf.get_u8(&ctx.requester_handle)?;

        let glb_parser = match GlbSchemaParser::new(glb_bin) {
            Some(parser) => parser,
            None => {
                warn!("Failed to parse GLB binary");
                return None;
            }
        };

        let declared = declared_sets(&glb_parser);
        let Exposed {
            sets,
            feature_count,
            labeled,
            property_table_index,
        } = match ctx.feature_id_labels {
            Some(labels) => labeled_sets(&glb_parser, labels),
            None => default_set(&glb_parser),
        };

        // Generate global batch IDs from active feature set. With labels, the
        // feature-giving set's null ID is no feature: 0 leaves it unpicked.
        let primary_null = labeled
            .then(|| sets.first().and_then(|set| set.null_feature_id))
            .flatten();
        let mut global_batch_ids = Vec::with_capacity(feature_count as usize);
        for ordinal in 0..feature_count {
            let g_id = if primary_null == Some(ordinal.into()) {
                0
            } else {
                ctx.batch_table.gen_global_batch_id().unwrap_or(0)
            };
            global_batch_ids.push(g_id);
        }

        let gltf_feature_id_labels =
            labeled.then(|| sets.iter().map(|set| set.label.clone()).collect());
        let gltf_feature_id_tables = labeled.then(|| {
            sets.iter()
                .map(|set| set.property_table.map_or(u32::MAX, |table| table as u32))
                .collect()
        });

        // Extract and register property tables if available
        let feature_batch_id = if feature_count > 0 {
            let sets: Vec<GltfFeatureIdSet> = sets
                .into_iter()
                .map(|set| GltfFeatureIdSet {
                    label: set.label,
                    table: set
                        .property_table
                        .and_then(|index| glb_parser.property_table(index, ctx.tileset_schema)),
                    null_feature_id: set.null_feature_id,
                })
                .collect();

            let batch_property = sets.iter().any(|set| set.table.is_some()).then(|| {
                BatchProperty::Cesium3dTilesetV11(GltfPropertyTable {
                    sets,
                    labeled,
                    feature_count: feature_count as usize,
                    handle: ctx.requester_handle,
                    bin_data_start: glb_parser.bin_data_start,
                    rows: Vec::new(),
                })
            });

            ctx.batch_table
                .add(Some(BatchTableValue {
                    properties: batch_property,
                    layer_id: Some(ctx.layer_id.to_owned()),
                }))
                .unwrap_or(0)
        } else {
            0
        };

        let batch_length = global_batch_ids.len();
        let ids_handle = ctx.buf.new_u32(global_batch_ids);

        let (coords, transform) = gltf_placement(ctx.tile_transform, Vec3::ZERO);

        Some(ParsedTileContent {
            coords,
            crs: CRS::Geocentric,
            model_bin_handle: ctx.requester_handle,
            transform,
            feature_batch_id: FeatureBatchId(feature_batch_id),
            global_batch_ids: GlobalBatchIds {
                handle: ids_handle,
                batch_length: batch_length as u32,
                instance_feature_indices: None,
            },
            appearance_modifier: Some(Box::new(
                move |material: &mut navara_material::ModelMaterial| {
                    material.internal = Some(ModelInternalMaterial {
                        draco_attributes: None,
                        point_cloud: false,
                        point_cloud_geodetic_normal: Vec3::ZERO,
                        point_cloud_layout: None,
                        gltf_feature_ids: true,
                        gltf_property_table: property_table_index.map(|index| index as u32),
                        gltf_feature_id_labels,
                        gltf_feature_id_tables,
                    });
                },
            )),
            extra_components: declared.map(|declared| {
                Box::new(move |entity: &mut bevy_ecs::system::EntityCommands| {
                    entity.insert(declared);
                }) as crate::tile_content_parser::ExtraComponentsInserter
            }),
        })
    }
}

/// Every `EXT_mesh_features` set the glTF declares, whatever the source
/// selects, so an application can choose `featureIdLabels`; `None` without
/// any.
fn declared_sets(glb: &GlbSchemaParser) -> Option<TileFeatureIdSets> {
    let sets: Vec<serde_json::Value> = glb
        .feature_id_sets(&FeatureIdLabels::All)
        .into_iter()
        .map(|set| serde_json::json!({ "label": set.label, "featureCount": set.feature_count }))
        .collect();
    (!sets.is_empty()).then(|| TileFeatureIdSets(serde_json::Value::from(sets).to_string().into()))
}

/// The feature ID sets a tile exposes, the one giving the batch IDs first.
struct Exposed {
    sets: Vec<FeatureIdSet>,
    feature_count: u32,
    /// Selected by the source's `featureIdLabels`.
    labeled: bool,
    /// The property table the default sets read; `None` with labels.
    property_table_index: Option<usize>,
}

/// The first set of each primitive or node that reads the first property
/// table any of them names, as CesiumJS reads by default.
fn default_set(glb: &GlbSchemaParser) -> Exposed {
    let property_table_index = glb.property_table_index();
    let feature_count = glb.feature_count();
    Exposed {
        sets: vec![FeatureIdSet {
            label: String::new(),
            texture: false,
            feature_count,
            property_table: property_table_index,
            null_feature_id: None,
        }],
        feature_count,
        labeled: false,
        property_table_index,
    }
}

/// The sets `labels` selects. Their IDs are matched per vertex, so a set
/// read from a texture joins no other.
fn labeled_sets(glb: &GlbSchemaParser, labels: &FeatureIdLabels) -> Exposed {
    let mut sets = glb.feature_id_sets(labels);
    if sets.len() > 1 && sets.iter().any(|set| set.texture) {
        warn!("Feature ID sets read from a texture cannot combine with other sets; skipped");
        sets.retain(|set| !set.texture);
    }
    primary_first(&mut sets);
    Exposed {
        feature_count: sets.first().map_or(0, |set| set.feature_count),
        sets,
        labeled: true,
        property_table_index: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use navara_buffer_store::BufferStore;
    use navara_feature_component::batch::BatchTable;
    use serde_json::json;

    fn parser(feature_ids: serde_json::Value) -> GlbSchemaParser<'static> {
        GlbSchemaParser {
            json: json!({
                "meshes": [{ "primitives": [{
                    "extensions": { "EXT_mesh_features": { "featureIds": feature_ids } }
                }] }]
            }),
            binary: None,
            bin_data_start: 0,
        }
    }

    fn labels(exposed: &Exposed) -> Vec<&str> {
        exposed.sets.iter().map(|set| set.label.as_str()).collect()
    }

    /// A minimal GLB of `json` alone, without a BIN chunk.
    fn glb(json: serde_json::Value) -> Vec<u8> {
        let mut text = json.to_string().into_bytes();
        while !text.len().is_multiple_of(4) {
            text.push(b' ');
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"glTF");
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&((12 + 8 + text.len()) as u32).to_le_bytes());
        out.extend_from_slice(&(text.len() as u32).to_le_bytes());
        out.extend_from_slice(&0x4E4F_534Au32.to_le_bytes());
        out.extend_from_slice(&text);
        out
    }

    // standard: EXT_mesh_features "Feature ID" (nullFeatureId)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features#feature-id
    /// With labels, the feature-giving set's null ID gets no global batch
    /// ID, so its vertices are no feature to pick or style.
    #[test]
    fn the_primary_null_id_gets_no_global_batch_id() {
        let mut buf = BufferStore::default();
        let mut batch_table = BatchTable::default();
        let requester_handle = buf.new_u8(glb(json!({
            "asset": { "version": "2.0" },
            "meshes": [{ "primitives": [{ "extensions": { "EXT_mesh_features": { "featureIds": [
                { "label": "part", "featureCount": 3, "attribute": 0, "nullFeatureId": 1 }
            ] } } }] }]
        })));
        let labels = FeatureIdLabels::All;
        let mut ctx = ParseContext {
            buf: &mut buf,
            batch_table: &mut batch_table,
            requester_handle,
            layer_id: "layer",
            tile_transform: None,
            tile_aabb: None,
            tileset_schema: None,
            feature_id_labels: Some(&labels),
        };
        let parsed = GltfFeaturesParser::parse(&mut ctx).unwrap();

        let ids = buf.get_u32(&parsed.global_batch_ids.handle).unwrap();
        assert_eq!(ids.len(), 3);
        assert_eq!(ids[1], 0);
        assert!(ids[0] != 0 && ids[2] != 0);
    }

    /// Labels the source did not select are listed too.
    #[test]
    fn declared_sets_list_every_set_with_its_feature_count() {
        let glb = parser(json!([
            { "label": "facade", "texture": { "index": 0 }, "featureCount": 9 },
            { "attribute": 0, "featureCount": 2 }
        ]));

        let declared = declared_sets(&glb).unwrap();
        let declared: serde_json::Value = serde_json::from_str(&declared.0).unwrap();
        assert_eq!(
            declared,
            json!([
                { "label": "facade", "featureCount": 9 },
                { "label": "featureId_1", "featureCount": 2 }
            ])
        );
        assert!(declared_sets(&parser(json!([]))).is_none());
    }

    /// Texture IDs cannot be matched per vertex with another set's.
    #[test]
    fn a_texture_set_is_skipped_when_combined_and_read_alone() {
        let glb = parser(json!([
            { "label": "facade", "texture": { "index": 0 }, "featureCount": 9 },
            { "label": "building", "attribute": 0, "featureCount": 2 },
            { "label": "part", "attribute": 1, "featureCount": 5 }
        ]));

        let all = labeled_sets(&glb, &FeatureIdLabels::All);
        assert_eq!(labels(&all), ["part", "building"]);
        assert_eq!(all.feature_count, 5);
        assert!(all.labeled);

        let alone = labeled_sets(&glb, &FeatureIdLabels::Labels(vec!["facade".into()]));
        assert_eq!(labels(&alone), ["facade"]);
        assert_eq!(alone.feature_count, 9);
    }
}
