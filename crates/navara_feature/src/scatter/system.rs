//! A tile's scatter (`Appearance::Scatter`): one renderable per batched feature,
//! its positions lifted onto the terrain as the terrain refines.

use bevy_ecs::{
    change_detection::DetectChanges,
    entity::Entity,
    query::{Added, With, Without},
    system::{Commands, Query, Res, ResMut},
};
use navara_buffer_store::BufferStore;
use navara_component::Deleted;
use navara_feature_component::{
    BatchedFeatureMarker,
    batch::{BatchTable, BatchedFeature, FeatureBatchId, FeatureBatchIdMap, GlobalBatchIds},
    batched_geometry::BatchedPointGeometry,
    id::FeatureId,
    render::{PointRenderInformation, RenderableFeature, TransferablePointGeometry},
    scatter::ScatterMarker,
};
use navara_layer::{LayerId, LayerStore};
use navara_material::ScatterMaterial;
use navara_tile_component::{
    TerrainExaggeration, TerrainTileQuadtree, TileExtent, TileMeshMarker,
    TileTerrainDataRequesterQuery,
};

use crate::geometry::point::{
    PositionBuffer, collect_changed_tile_extents, resolve_tiled_heights_and_build_positions,
    should_update_for_changed_terrain,
};

#[allow(clippy::type_complexity)]
pub fn transfer_batched_mesh(
    mut commands: Commands,
    mut feature_batch_id_map: ResMut<FeatureBatchIdMap>,
    mut batched_features: Query<
        (
            Entity,
            &LayerId,
            &ScatterMaterial,
            &BatchedFeature,
            &BatchedPointGeometry,
            &FeatureBatchId,
            &GlobalBatchIds,
            &mut FeatureId,
        ),
        (With<ScatterMarker>, Added<BatchedFeature>, Without<Deleted>),
    >,
    mut layer_store: ResMut<LayerStore>,
    mut buf: ResMut<BufferStore>,
) {
    for (
        batched_feature_entity,
        layer_id,
        material,
        batched_feature,
        geometry,
        feature_batch_id,
        global_batch_ids,
        mut feature_id,
    ) in &mut batched_features
    {
        let instance_count = geometry.coords.len();
        let entity = commands
            .spawn((
                ScatterMarker,
                BatchedFeatureMarker,
                layer_id.clone(),
                RenderableFeature::Scatter {
                    active: batched_feature.default_active,
                    material: material.clone(),
                    transform: geometry.transform,
                    feature_id: batched_feature_entity,
                    render_info: PointRenderInformation {
                        terrain_heights: buf.new_f64(vec![0.0; instance_count]),
                        is_rendered: false,
                        should_recalculate_height: true,
                    },
                    geometry: TransferablePointGeometry::from(geometry),
                    feature_batch_id: feature_batch_id.0,
                    batch_length: instance_count as u32,
                },
            ))
            .id();
        feature_id.0 = Some(entity);
        layer_store.add(layer_id.0.clone(), entity);
        feature_batch_id_map.add(entity, global_batch_ids.clone());
    }
}

/// Lifts a tile's scatter onto the terrain covering it: once rendered, and
/// again whenever a finer terrain tile overlapping it arrives or the
/// exaggeration changes.
#[allow(clippy::type_complexity)]
pub fn update_height_by_terrain_for_batched(
    mut qt: ResMut<TerrainTileQuadtree>,
    mut buf: ResMut<BufferStore>,
    mut renderable_features: Query<
        &mut RenderableFeature,
        (With<ScatterMarker>, With<BatchedFeatureMarker>),
    >,
    batched_features: Query<
        (&BatchedPointGeometry, &TileExtent),
        (With<ScatterMarker>, Without<Deleted>),
    >,
    tile_meshes: Query<&TileMeshMarker, Added<TileMeshMarker>>,
    terrain_data_requester: TileTerrainDataRequesterQuery,
    exaggeration: Res<TerrainExaggeration>,
) {
    let changed_extents = collect_changed_tile_extents(&qt, tile_meshes.iter());
    for mut feature in &mut renderable_features {
        let RenderableFeature::Scatter {
            material,
            active,
            feature_id,
            render_info,
            ..
        } = feature.as_ref()
        else {
            continue;
        };
        if !render_info.is_rendered || !material.show || !*active {
            continue;
        }
        let Ok((geometry, tile_extent)) = batched_features.get(*feature_id) else {
            continue;
        };
        let clamp_to_ground = material.clamp_to_ground;
        if !render_info.should_recalculate_height
            && !(clamp_to_ground && exaggeration.is_changed())
            && !should_update_for_changed_terrain(
                clamp_to_ground,
                &changed_extents,
                geometry,
                Some(tile_extent),
            )
        {
            continue;
        }

        let RenderableFeature::Scatter {
            render_info,
            geometry: transferable,
            transform,
            ..
        } = feature.as_mut()
        else {
            unreachable!();
        };
        render_info.should_recalculate_height = false;
        let mut positions = PositionBuffer::new(Some(transform.translation), geometry.coords.len());
        let mut heights = buf.remove_f64(&render_info.terrain_heights).unwrap();
        resolve_tiled_heights_and_build_positions(
            &geometry.coords,
            &geometry.crs,
            clamp_to_ground,
            &mut heights,
            &mut qt,
            &mut buf,
            &terrain_data_requester,
            &exaggeration,
            &mut positions,
        );
        buf.set_f64(render_info.terrain_heights, heights);
        positions.apply_to(&mut buf, transferable);
    }
}

#[allow(clippy::type_complexity)]
pub fn remove_batched_feature(
    mut commands: Commands,
    mut renderable_features: Query<&mut RenderableFeature>,
    removed_features: Query<
        (
            Entity,
            &FeatureId,
            &FeatureBatchId,
            &GlobalBatchIds,
            &BatchedPointGeometry,
        ),
        (With<BatchedFeature>, With<ScatterMarker>, With<Deleted>),
    >,
    mut buf: ResMut<BufferStore>,
    mut batch_table: ResMut<BatchTable>,
    mut feature_batch_id_map: ResMut<FeatureBatchIdMap>,
) {
    for (entity, renderable_id, feature_batch_id, global_batch_ids, geometry) in &removed_features {
        if let Some(renderable_id) = renderable_id.0 {
            if let Ok(mut feature) = renderable_features.get_mut(renderable_id) {
                feature.destroy(&mut buf, &mut batch_table);
            }
            feature_batch_id_map.remove(&renderable_id, &mut buf, &mut batch_table);
            // `event::despawn` despawns it once the removed event is out.
            commands.entity(renderable_id).insert(Deleted);
        }
        geometry.remove_from_buf(&mut buf);
        batch_table.remove(&feature_batch_id.0);
        global_batch_ids.destroy(&mut buf, &mut batch_table);
        commands.entity(entity).despawn();
    }
}
