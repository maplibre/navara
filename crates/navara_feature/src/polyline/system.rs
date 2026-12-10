use bevy_ecs::{
    change_detection::DetectChanges,
    entity::Entity,
    query::{Added, With, Without},
    system::{Commands, Query, Res, ResMut},
};
use navara_buffer_store::BufferStore;
use navara_component::{Deleted, OrderByDistance};
use navara_core::CRS;
use navara_feature_component::{
    Dormant, DormantAfterCommit,
    batch::{BatchTable, BatchedFeature, FeatureBatchId, FeatureBatchIdMap, GlobalBatchIds},
    id::FeatureId,
    render::{PolylineRenderInformation, RenderableFeature},
};
use navara_layer::{LayerId, LayerStore};
use navara_material::{PolylineInternalMaterial, PolylineMaterial};
use navara_math::{FloatType, Transform, Vec3};

use navara_feature_component::polyline::PolylineMarker;
use navara_tile_component::{
    OverscaledTileHandle, TerrainExaggeration, TerrainTileQuadtree, TileExtent, TileMeshMarker,
    sample_terrain_height_within_extent,
};
use navara_worker::{
    WorkerTaskResultConsumed,
    construct_polyline_batched_feature::{
        ConstructPolylineBatchedFeatureMarker, ConstructPolylineBatchedFeatureParameters,
        ConstructPolylineBatchedFeatureResult, ConstructPolylineBatchedFeatureWorkerTaskBundle,
    },
};

/// The components of a polyline's batched feature that its transfer reads.
type PolylineBatchedFeatureData = (
    Entity,
    &'static LayerId,
    &'static PolylineMaterial,
    &'static mut BatchedFeature,
    &'static FeatureBatchId,
    &'static GlobalBatchIds,
    Option<&'static mut FeatureId>,
    Option<&'static OverscaledTileHandle>,
    Option<&'static TileExtent>,
    Option<&'static OrderByDistance>,
);

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn transfer_batched_mesh(
    mut commands: Commands,
    mut feature_batch_id_map: ResMut<FeatureBatchIdMap>,
    mut batched_features: Query<
        PolylineBatchedFeatureData,
        (With<PolylineMarker>, Without<Deleted>, Without<Dormant>),
    >,
    mut dormant_features: Query<
        PolylineBatchedFeatureData,
        (With<PolylineMarker>, Without<Deleted>, With<Dormant>),
    >,
    mut layer_store: ResMut<LayerStore>,
    construct_polyline_feature_tasks: Query<
        (Entity, &ConstructPolylineBatchedFeatureResult),
        Without<Deleted>,
    >,
    landed: Query<
        (Entity, &ConstructPolylineBatchedFeatureParameters),
        (
            With<ConstructPolylineBatchedFeatureResult>,
            Without<Deleted>,
        ),
    >,
    #[cfg(test)] mut visits: Option<ResMut<crate::FeatureVisits>>,
) {
    for (
        batched_feature_entity,
        layer_id,
        material,
        mut batched_feature,
        feature_batch_id,
        global_batch_ids,
        feature_id,
        tile_coordinates,
        tile_extent_component,
        order,
    ) in &mut batched_features
    {
        #[cfg(test)]
        if let Some(visits) = visits.as_mut() {
            visits.polyline_transfer += 1;
        }
        // Keyed on the missing task, not on the frame the feature was added:
        // a feature pooled in that frame starts once its tile is in view.
        let needs_update = batched_feature.construct_polyline_feature.is_none_or(|c| {
            construct_polyline_feature_tasks.contains(c)
                && feature_id.as_ref().is_none_or(|f| f.0.is_none())
        });
        if !needs_update {
            continue;
        }

        let Some(task_entity) = batched_feature.construct_polyline_feature else {
            let order = order.cloned().unwrap_or(OrderByDistance {
                sse: 0.,
                distance: 0.,
            });
            let task_entity = commands
                .spawn((
                    ConstructPolylineBatchedFeatureWorkerTaskBundle::new(
                        ConstructPolylineBatchedFeatureMarker,
                        ConstructPolylineBatchedFeatureParameters {
                            batched_feature: batched_feature_entity,
                            // If it uses `clamp_to_ground` and it is tile, it should be flat.
                            flat: material.clamp_to_ground && tile_coordinates.is_some(),
                            tile_extent: tile_extent_component.map(|t| t.extent),
                        },
                    ),
                    order,
                ))
                .id();
            batched_feature.construct_polyline_feature = Some(task_entity);
            continue;
        };

        let entity = spawn_renderable(
            &mut commands,
            batched_feature_entity,
            layer_id,
            material,
            &batched_feature,
            feature_batch_id,
            global_batch_ids,
            tile_coordinates,
            construct_polyline_feature_tasks.get(task_entity).unwrap(),
        );
        if let Some(mut feature_id) = feature_id {
            feature_id.0 = Some(entity);
        }
        layer_store.add(layer_id.0.clone(), entity);
        feature_batch_id_map.add(entity, global_batch_ids.clone());
    }

    // A construction that lands while its tile is pooled is handed over at
    // once; the feature it makes sleeps with the tile once its add is out.
    for (task_entity, parameters) in &landed {
        let Ok((
            batched_feature_entity,
            layer_id,
            material,
            batched_feature,
            feature_batch_id,
            global_batch_ids,
            feature_id,
            tile_coordinates,
            _,
            _,
        )) = dormant_features.get_mut(parameters.batched_feature)
        else {
            continue;
        };
        // A feature takes one task, set when it is spawned, and the transfer
        // marks it `Deleted`: a landed one is this feature's, not transferred.
        debug_assert!(
            batched_feature.construct_polyline_feature == Some(task_entity)
                && feature_id.as_ref().is_none_or(|f| f.0.is_none())
        );
        let entity = spawn_renderable(
            &mut commands,
            batched_feature_entity,
            layer_id,
            material,
            &batched_feature,
            feature_batch_id,
            global_batch_ids,
            tile_coordinates,
            construct_polyline_feature_tasks.get(task_entity).unwrap(),
        );
        commands.entity(entity).insert(DormantAfterCommit);
        if let Some(mut feature_id) = feature_id {
            feature_id.0 = Some(entity);
        }
        layer_store.add(layer_id.0.clone(), entity);
        feature_batch_id_map.add(entity, global_batch_ids.clone());
    }
}

/// Spawns the `RenderableFeature` of a constructed polyline and marks its task
/// consumed. Returns the feature.
#[allow(clippy::too_many_arguments)]
fn spawn_renderable(
    commands: &mut Commands,
    batched_feature_entity: Entity,
    layer_id: &LayerId,
    material: &PolylineMaterial,
    batched_feature: &BatchedFeature,
    feature_batch_id: &FeatureBatchId,
    global_batch_ids: &GlobalBatchIds,
    tile_coordinates: Option<&OverscaledTileHandle>,
    (task_entity, ConstructPolylineBatchedFeatureResult { extent, geometry }): (
        Entity,
        &ConstructPolylineBatchedFeatureResult,
    ),
) -> Entity {
    let mut material = material.clone();
    material.internal = Some(PolylineInternalMaterial {
        min_max_heights: vec![0., 0.],
    });

    let clamp_to_ground = material.clamp_to_ground;
    let mut entity_cmd = commands.spawn((
        PolylineMarker,
        layer_id.clone(),
        RenderableFeature::Polyline {
            // TODO: Calculate coordinate to update transform
            coordinates: Vec3::new(0., 0., 0.),
            crs: CRS::Geocentric,
            material,
            geometry: geometry.clone(),
            extent: *extent,
            transform: Transform::default(),
            feature_id: batched_feature_entity,
            render_info: PolylineRenderInformation {
                should_recalculate_height: true,
                is_rendered: false,
                should_be_texturized: clamp_to_ground && tile_coordinates.is_some(),
            },
            active: batched_feature.default_active,
            feature_batch_id: feature_batch_id.0,
            batch_length: global_batch_ids.batch_length,
        },
    ));

    if let Some(coords) = tile_coordinates {
        entity_cmd.insert(coords.clone());
    }

    let entity = entity_cmd.id();

    // The result's geometry handles now live in the spawned feature, so
    // mark the task consumed or its `on_remove` hook would free live
    // buffers when the worker plugin despawns it.
    commands
        .entity(task_entity)
        .insert((Deleted, WorkerTaskResultConsumed));
    entity
}

// TODO: This system is executed whenever a tile is added.
//       This isn't efficient, so we need to update this system
//       to execute only when the layer's bounding box is within the camera frustum.
#[allow(clippy::too_many_arguments)]
pub fn update_height_by_terrain(
    qt: Res<TerrainTileQuadtree>,
    mut renderable_features: Query<(&PolylineMarker, &mut RenderableFeature), Without<Dormant>>,
    tile_meshes: Query<&TileMeshMarker, Added<TileMeshMarker>>,
    exaggeration: Res<TerrainExaggeration>,
    #[cfg(test)] mut visits: Option<ResMut<crate::FeatureVisits>>,
) {
    let is_terrain_unchanged = tile_meshes.is_empty() && !exaggeration.is_changed();

    for (_, mut feature) in &mut renderable_features {
        #[cfg(test)]
        if let Some(visits) = visits.as_mut() {
            visits.polyline_height += 1;
        }
        match feature.as_ref() {
            RenderableFeature::Polyline {
                render_info,
                material,
                active,
                ..
            } => {
                if render_info.should_be_texturized {
                    continue;
                }

                if is_terrain_unchanged && material.clamp_to_ground {
                    continue;
                }

                if !material.clamp_to_ground && !render_info.should_recalculate_height {
                    continue;
                }

                if !material.show || !active {
                    continue;
                }
            }
            _ => continue,
        };
        match feature.as_mut() {
            RenderableFeature::Polyline {
                material,
                extent,
                render_info,
                ..
            } => {
                render_info.should_recalculate_height = false;

                let (min_height, max_height) =
                    if material.clamp_to_ground && !render_info.should_be_texturized {
                        clamp_volume_height_range(
                            sample_terrain_height_within_extent(&qt, &exaggeration, *extent),
                            &exaggeration,
                        )
                    } else {
                        (0., 0.)
                    };

                let internal = material.internal.as_mut().unwrap();
                internal.min_max_heights = vec![min_height, max_height];
            }
            _ => unreachable!(),
        };
    }
}

/// Height range `(min, max)` of the volume a clamped polyline extrudes through
/// the terrain: the terrain's range, taken up to the rendered height 0 and
/// padded upward, or a fixed band around the rendered height 0 when that
/// range is near-flat or the terrain is not loaded. Taken up to the rendered
/// height 0, a sea floor more than about 1.5 km below it counts as relief
/// instead of falling back to the band.
fn clamp_volume_height_range(
    terrain: Option<(FloatType, FloatType)>,
    exaggeration: &TerrainExaggeration,
) -> (FloatType, FloatType) {
    const MIN_VOLUME_HEIGHT: FloatType = 2000.;
    let surface = exaggeration.apply(0.);
    match terrain.map(|(min, max)| {
        let max = max.max(surface);
        (min, max + (max - min) * 0.3)
    }) {
        Some((min, max)) if max - min > MIN_VOLUME_HEIGHT => (min, max),
        _ => (
            surface - MIN_VOLUME_HEIGHT / 2.,
            surface + MIN_VOLUME_HEIGHT,
        ),
    }
}

#[allow(clippy::type_complexity)]
pub fn remove_batched_feature(
    mut commands: Commands,
    mut removed_renderable_features: Query<&mut RenderableFeature>,
    removed_features: Query<
        (
            Entity,
            &FeatureId,
            &BatchedFeature,
            &FeatureBatchId,
            &GlobalBatchIds,
            Option<&navara_feature_component::batched_geometry::BatchedPolylineGeometry>,
        ),
        (With<PolylineMarker>, With<Deleted>),
    >,
    mut buf: ResMut<BufferStore>,
    mut batch_table_res: ResMut<BatchTable>,
    mut feature_batch_id_map: ResMut<FeatureBatchIdMap>,
) {
    for (
        feature_id,
        rendered_feature_id,
        batched_feature,
        feature_batch_id,
        global_batch_ids,
        batched_geom,
    ) in &removed_features
    {
        // Clean up RenderableFeature if it exists (tessellation completed and transferred)
        if let Some(rendered_feature_id) = rendered_feature_id.0 {
            if let Ok(mut feature) = removed_renderable_features.get_mut(rendered_feature_id) {
                feature.destroy(&mut buf, &mut batch_table_res);
            }
            feature_batch_id_map.remove(&rendered_feature_id, &mut buf, &mut batch_table_res);
            // Mark RenderableFeature as Deleted so event::despawn will clean it up
            commands.entity(rendered_feature_id).insert(Deleted);
        } else if let Some(task_entity) = batched_feature.construct_polyline_feature {
            // The tessellation was never transferred: cancel the task. An
            // unconsumed result frees its buffers via the component's
            // `on_remove` hook when the worker plugin despawns the entity
            // (freeing it here instead would race that despawn), and a result
            // arriving after this lands is freed by the worker plugin's
            // `handle_completed_event`.
            let _ = commands
                .get_entity(task_entity)
                .as_mut()
                .map(|e| e.insert(Deleted));
        }

        // Clean up BatchedPolylineGeometry handles in BufferStore
        if let Some(geom) = batched_geom {
            geom.remove_from_buf(&mut buf);
        }

        // Always clean up BatchTable, GlobalBatchIds, and despawn the BatchedFeature entity
        batch_table_res.remove(&feature_batch_id.0);
        global_batch_ids.destroy(&mut buf, &mut batch_table_res);
        commands.entity(feature_id).despawn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_volume_pads_the_terrain_range_upward() {
        // Scale 5 around 2000 m maps terrain at 0..1500 m to -8000..-500 m.
        let exaggeration = TerrainExaggeration::new(5., 2000.);
        assert_eq!(
            clamp_volume_height_range(Some((-8000., -500.)), &exaggeration),
            (-8000., 1750.)
        );
    }

    #[test]
    fn clamp_volume_falls_back_to_a_band_around_the_rendered_height_zero() {
        let exaggeration = TerrainExaggeration::new(5., 2000.);
        assert_eq!(
            clamp_volume_height_range(None, &exaggeration),
            (-9000., -6000.)
        );
        assert_eq!(
            clamp_volume_height_range(Some((100., 200.)), &exaggeration),
            (-9000., -6000.)
        );
    }

    /// A sea floor's range is often near-flat and far below the rendered sea
    /// level; the volume still encloses it.
    #[test]
    fn clamp_volume_encloses_a_deep_sea_floor() {
        let (min, max) =
            clamp_volume_height_range(Some((-3600., -3100.)), &TerrainExaggeration::default());
        assert!(min <= -3600. && max >= -3100., "({min}, {max})");
    }
}
