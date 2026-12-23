use bevy_ecs::prelude::*;
use navara_buffer_store::BufferStore;
use navara_component::{Deleted, OrderByDistance, Rendered};
use navara_core::{TileXYZ, WGS84_64};
use navara_data_requester::{DataManager, DataRequester};
use navara_feature_component::{
    Dormant, DormantAfterCommit, batch::BatchTable, batch::BatchedFeature, id::FeatureId,
    render::RenderableFeature,
};
use navara_fog::{DynamicSse, Fog};
use navara_frame::FrameManager;
use navara_globe::Globe;
use navara_math::Transform;

use navara_occluder::ellipsoidal_occluder::EllipsoidalOccluder;

use navara_camera::{CameraFrustum, CameraMarker};
use navara_layer::{LayerId, LayerStore, TerrainLayer};
use navara_memory::{
    GPU_GEOMETRY_RESIDENCY_FACTOR, MemoryLedger, RetainedEntry, SseDegrade, SsePressure, TileCost,
};
use navara_tile_component::{
    TerrainExaggeration, TerrainInformationQuadtree, TerrainTileQuadtree, TileHandle, VectorTile,
    VectorTileQuadtree,
};
use navara_window::Window;
use rustc_hash::FxHashSet;

use crate::{
    VectorResolveRevision, VectorTileFeatureMarker, VectorTileSourceResources,
    data_requester::{ChangedVectorTileDataRequesterQuery, VectorTileDataRequesterQuery},
    layer::{resource::LayerResources, tile_cache_manager::TileCacheManager},
    source::{TileSource, VectorTileSource},
};

use super::render::{OwningVectorTile, RenderedTile, VectorTileGpuCost};
use super::traverse::{
    FEATURE_HEIGHT_MARGIN, PendingActivations, TakeBack, TraversalResult, activate_if_changed,
    are_all_renderable_features_active, are_all_renderable_features_rendered, spawn_tile_entity,
    take_back, take_over_once_built, traverse_tile, write_activation,
};

/// Generic tile update system that delegates to `TileSource::prepare_tile`.
///
/// Iterates all sources with a `TileSource` component, performing quadtree traversal
/// and tile preparation via the source's trait implementation.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn update_tiles(
    mut commands: Commands,
    // `.0` (TerrainInformationQuadtree) is kept only as the re-traversal change-detection
    // trigger (see `needs_update`); `.1` (the real TerrainTileQuadtree) supplies terrain
    // heights read by extent — the scheme-agnostic source the raster traverse uses, so the
    // vector SSE follows the terrain's subdivision depth. `.2` is bumped whenever a traverse
    // changed a drape source so the drape source hand-over re-resolves only then. `.3` maps
    // those heights onto the rendered surface. Bundled
    // as one tuple param to stay within Bevy's per-system parameter limit.
    mut terrain: (
        Res<TerrainInformationQuadtree>,
        Res<TerrainTileQuadtree>,
        ResMut<VectorResolveRevision>,
        Res<TerrainExaggeration>,
    ),
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tcs: Query<&mut TileCacheManager>,
    // Bundled to stay within Bevy's per-system parameter limit.
    (mut buf, mut data_manager): (ResMut<BufferStore>, ResMut<DataManager>),
    frame: Res<FrameManager>,
    window: Res<Window>,
    mut source_query: Query<(Ref<VectorTileSourceResources>, &mut TileSource), Without<Deleted>>,
    mut camera_set: ParamSet<(
        Query<(&CameraMarker, Ref<Transform>, Ref<CameraFrustum>)>,
        Query<(Ref<Fog>, Ref<DynamicSse>)>,
    )>,
    mut data_requester: ParamSet<(
        VectorTileDataRequesterQuery,
        ChangedVectorTileDataRequesterQuery,
    )>,
    occluder: Query<&EllipsoidalOccluder>,
    rendered_tiles: Query<&RenderedTile>,
    mut features: ParamSet<(
        Query<&FeatureId, With<VectorTileFeatureMarker>>,
        Query<&FeatureId, (With<VectorTileFeatureMarker>, Changed<FeatureId>)>,
    )>,
    mut renderable_features: ParamSet<(
        Query<&mut RenderableFeature>,
        // TODO: This detects all `RenderableFeature` that has `Rendered`, but this isn't efficient.
        //       We should use another marker to detect if it is MVT's RenderableFeature.
        Query<(), (With<RenderableFeature>, Changed<Rendered>)>,
    )>,
    terrain_layer: Query<&TerrainLayer>,
    // Bundled to stay within Bevy's per-system parameter limit.
    globe: (Res<Globe>, Res<SsePressure>),
) {
    let (globe, pressure) = globe;
    let is_data_requester_changed = !data_requester.p1().is_empty();
    let are_features_changed = !features.p1().is_empty();
    let are_renderable_features_rendered = !renderable_features.p1().is_empty();

    let occluder = occluder.iter().next().unwrap();

    let (fog, dynamic_sse, is_fog_changed) = {
        let fog_query = camera_set.p1();
        let (fog, dynamic_sse) = fog_query.single().unwrap();
        (
            Fog::clone(&fog),
            DynamicSse::clone(&dynamic_sse),
            fog.is_changed() || dynamic_sse.is_changed(),
        )
    };
    let camera = camera_set.p0();

    // TODO: Think how to support multiple terrain layer.(Is it possible?)
    let terrain_layer = terrain_layer.iter().next();

    let mut renderable_features = renderable_features.p0();
    let data_requester = data_requester.p0();
    let features = features.p0();

    for (source, mut tile_source) in &mut source_query {
        let Ok(mut qt) = qts.get_mut(source.quadtree) else {
            continue;
        };
        let Ok(mut tc) = tcs.get_mut(source.tile_cache_manager) else {
            continue;
        };
        let drapes = source.source_id.traversal_config().has_clamp_to_ground;
        if tc.drape_changes.recording != drapes {
            tc.drape_changes.recording = drapes;
        }

        // A layer update can raise its features, so tiles culled below them
        // are tested again.
        let feature_height_margin = tile_source
            .0
            .max_feature_height()
            .max(FEATURE_HEIGHT_MARGIN);
        if tc.feature_height_margin != feature_height_margin {
            tc.feature_height_margin = feature_height_margin;
            tc.needs_update = true;
        }

        for (_, camera, frustum) in &camera {
            let needs_update = is_data_requester_changed
                || tc.needs_update
                || camera.is_added()
                || camera.is_changed()
                || frustum.is_changed()
                || are_features_changed
                || are_renderable_features_rendered
                || source.is_added()
                || terrain.0.is_changed()
                || terrain.3.is_changed()
                || is_fog_changed
                || pressure.is_changed();
            if !needs_update {
                continue;
            }

            tc.needs_update = false;

            // Every camera's traversal in a frame adds to the same set.
            if tc.last_rendered_frame != frame.rendered_frame() {
                tc.wanted_data.clear();
                tc.previous_pass_frame = tc.last_rendered_frame;
            }
            tc.kept_off_view.clear();
            tc.is_updated_in_this_frame = true;
            tc.last_rendered_frame = frame.rendered_frame();

            // Memory-pressure LOD degrade, same factor shape as terrain so
            // texturized-vector subdivision stays aligned for draping.
            let camera_pos = camera.transform_point(navara_math::Vec3::ZERO);
            let camera_height = WGS84_64
                .xyz_to_lle(navara_core::vec3_to_xyz(camera_pos))
                .height
                .val();
            let degrade = SseDegrade::new(
                pressure.multiplier,
                camera_height,
                pressure.min,
                pressure.max,
            );
            let dynamic_sse = dynamic_sse.term(camera_pos, camera.forward(), camera_height);

            // TODO: Use `root_handles` to cover geographic tiles.
            let zero_tile = match qt.qt.zero() {
                Some(z) => z,
                None => {
                    qt.qt
                        .initialize_zero(&|(x, y, z)| VectorTile::new(TileXYZ { x, y, z }, 0., 0.));
                    tc.drape_changes.record(TileXYZ::default());
                    qt.qt
                        .zero()
                        .expect("Failed to initialize a level zero tile unexpectedly")
                }
            };
            let zero_tile_handle = zero_tile.handle();
            let is_rendered = matches!(
                are_all_renderable_features_active(
                    &tc,
                    &zero_tile_handle,
                    &rendered_tiles,
                    &features,
                    &mut renderable_features,
                ),
                Some(true)
            );

            qt.qt.get_mut(zero_tile_handle).unwrap().is_rendered = false;

            tc.min_zoom_descent.refill();
            let mut activations = PendingActivations::default();
            match traverse_tile(
                &mut commands,
                &source.source_id,
                zero_tile_handle,
                &mut qt,
                &mut tc,
                &frame,
                &camera,
                &frustum,
                &window,
                &WGS84_64,
                occluder,
                &data_requester,
                &rendered_tiles,
                &features,
                &mut renderable_features,
                &mut activations,
                &fog,
                dynamic_sse,
                degrade,
                false,
                false,
                &terrain_layer,
                &terrain.1,
                &terrain.3,
                is_rendered.then_some(zero_tile_handle),
                &globe,
                &mut *tile_source.0,
                &mut buf,
                &mut data_manager,
                None,
            ) {
                TraversalResult::TileRendered => {
                    spawn_tile_entity(
                        &mut commands,
                        &mut tc,
                        qt.qt.get_mut(zero_tile_handle).unwrap(),
                        &frame,
                        zero_tile_handle,
                    );
                    let is_built = are_all_renderable_features_rendered(
                        &tc,
                        &zero_tile_handle,
                        &rendered_tiles,
                        &features,
                        &mut renderable_features,
                    );
                    let run = 0..activations.mark();
                    take_over_once_built(
                        &mut qt,
                        &mut tc,
                        &mut activations,
                        zero_tile_handle,
                        None,
                        run,
                        true,
                        is_built,
                        &rendered_tiles,
                        &features,
                        &mut renderable_features,
                    );
                    if is_built {
                        qt.qt.get_mut(zero_tile_handle).unwrap().is_rendered = is_rendered;
                    }
                }
                // Nothing is drawn, and nothing above stands in.
                TraversalResult::Absent => {
                    let run = 0..activations.mark();
                    take_back(
                        &mut qt,
                        &mut tc,
                        &mut activations,
                        run,
                        TakeBack::NoData {
                            under: zero_tile_handle,
                        },
                        &rendered_tiles,
                        &features,
                        &mut renderable_features,
                    );
                }
                TraversalResult::ChildrenMeshPrepared => {
                    write_activation(
                        &mut tc,
                        &zero_tile_handle,
                        &rendered_tiles,
                        &features,
                        &mut renderable_features,
                        false,
                    );
                }
                _ => {}
            };
            activations.drop_drape_sources_where_nothing_is_drawn(&mut qt, &mut tc);
            activations.apply(
                &mut qt,
                &mut tc,
                &rendered_tiles,
                &features,
                &mut renderable_features,
            );

            // Only draped layers are drape sources: a revision bumped for the
            // others re-resolves every shown terrain tile while the camera moves.
            // The records are taken (and cleared) for every layer.
            if tc.take_drape_sources_changed(&qt)
                && source.source_id.traversal_config().has_clamp_to_ground
            {
                terrain.2.bump();
            }
        }
    }
}

/// Generic mesh transfer system that delegates to `TileSource::construct_geometry`.
///
/// For each newly-rendered tile, calls the source's `construct_geometry` to create
/// feature entities, then inserts the `Rendered` marker.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn transfer_mesh(
    mut commands: Commands,
    mut batch_table: ResMut<BatchTable>,
    mut buf: ResMut<BufferStore>,
    qts: Query<&VectorTileQuadtree>,
    tcs: Query<&TileCacheManager>,
    mut source_query: Query<
        (Entity, &VectorTileSourceResources, &mut TileSource),
        Without<Deleted>,
    >,
    mut rendered_tiles: Query<(Entity, &mut RenderedTile, &OrderByDistance), Without<Rendered>>,
    data_requester: VectorTileDataRequesterQuery,
    mut estimates: ResMut<navara_memory::ReserveEstimates>,
) {
    for (source_entity, source, mut tile_source) in &mut source_query {
        let Ok(qt) = qts.get(source.quadtree) else {
            continue;
        };
        let Ok(tc) = tcs.get(source.tile_cache_manager) else {
            continue;
        };

        if !tc.is_updated_in_this_frame {
            continue;
        }

        for (rendered_tile_id, mut rendered_tile, order) in
            rendered_tiles.iter_mut().sort::<&OrderByDistance>()
        {
            let needs_update = rendered_tile.is_added();
            if !needs_update {
                continue;
            }

            if !tc.has_same_rendered_tile(&rendered_tile.tile_handle, &rendered_tile_id) {
                continue;
            }

            let tile = qt.qt.get(rendered_tile.tile_handle).unwrap();

            commands.entity(rendered_tile_id).insert(Rendered);

            let data_req = tile
                .data_requester_entity_id
                .and_then(|e| data_requester.get(e).ok())
                .map(|(_, dr)| dr);

            if rendered_tile.feature_ids.is_some() {
                panic!("It should be cleaned before new feature is added");
            }
            if let Some(geometry_bytes) = build_tile_features(
                &mut commands,
                &mut batch_table,
                &mut buf,
                &mut *tile_source.0,
                tile,
                rendered_tile_id,
                &mut rendered_tile,
                order,
                data_req,
                None,
            ) {
                // Feed the per-source reservation estimator with the landed
                // actual cost — this is the finalize point the dispatch-time
                // `ReservedCost` was protecting until. Failed fetches never
                // reach here (no geometry is constructed), and an
                // evicted-then-refetched tile simply records again.
                estimates.record(
                    navara_memory::ReserveKey::VectorLayer(source_entity),
                    geometry_bytes,
                );
            }
        }
    }
}

/// Builds the features of `tile` for `only_layers` (or every layer of the
/// source) into `rendered_tile`, the component of `entity`, and charges their
/// geometry to `entity`. Returns the geometry's bytes, or `None` when the
/// source builds nothing now: a worker's result fills `entity` later.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_tile_features(
    commands: &mut Commands,
    batch_table: &mut BatchTable,
    buf: &mut BufferStore,
    source: &mut dyn VectorTileSource,
    tile: &VectorTile,
    entity: Entity,
    rendered_tile: &mut RenderedTile,
    order: &OrderByDistance,
    data_req: Option<&DataRequester>,
    only_layers: Option<&[String]>,
) -> Option<u64> {
    // The geometry buffers `construct_geometry` writes into the store
    // are handed to Three.js and removed from `BufferStore` a frame
    // later, so they leave the CPU byte count but persist on the GPU.
    // Measure their size here to charge the real per-tile GPU cost
    // rather than a flat guess.
    //
    // The store total alone is not a clean proxy: the synchronous MVT
    // path removes its source pbf from the store *inside*
    // `construct_geometry` (see `MvtSource::construct_geometry`), so the
    // net delta would be `geometry − pbf` and saturate toward zero when
    // the pbf is larger than the built geometry. Capture the pbf's byte
    // length up front (it is still resident here) and add it back so we
    // recover the geometry bytes alone. Sources with no store-resident
    // pbf (e.g. GeoJSON) contribute 0, leaving a plain additive delta.
    // A `DataManager`-shared pbf is read, not taken, by the parse.
    let pbf_bytes_before = data_req
        .filter(|dr| !dr.managed_by_data_manager)
        .and_then(|dr| buf.get(&dr.handle).map(|b| b.byte_len()))
        .unwrap_or(0) as u64;
    let buf_before = buf.total_bytes() as u64;

    let feature_ids = source.construct_geometry(
        commands,
        batch_table,
        buf,
        tile,
        rendered_tile.tile_handle,
        entity,
        order,
        data_req,
        only_layers,
    )?;
    // Point each feature back at its owning tile so JS-side
    // per-feature memory reports (batch data textures, billboard
    // atlases) can land on this tile's cost (see
    // `App::report_feature_gpu_bytes`).
    for feature_entity in &feature_ids {
        commands
            .entity(*feature_entity)
            .insert(OwningVectorTile(entity));
    }
    rendered_tile.feature_ids = Some(feature_ids);

    // geometry = (total_after + pbf_removed) − total_before.
    let geometry_bytes = (buf.total_bytes() as u64 + pbf_bytes_before).saturating_sub(buf_before);
    let cost = estimate_vector_tile_cost(geometry_bytes);
    commands
        .entity(entity)
        .insert((cost, VectorTileGpuCost::new(cost.gpu_est)));
    Some(geometry_bytes)
}

/// GPU cost estimate for a rendered vector tile: the geometry buffer bytes,
/// scaled by [`GPU_GEOMETRY_RESIDENCY_FACTOR`] (now 1). Three.js releases the
/// handed-off geometry's CPU-side typed array via `onUpload` after the first
/// upload (see the web `releaseGeometryArraysAfterUpload`), so only the GPU
/// copy stays resident (the WASM `BufferStore` copy is freed a frame after
/// upload, so unlike terrain it is not in `cpu_bytes`).
///
/// Neither the composite atlas nor the vector drape bake targets are charged here:
/// the atlas is owned per *terrain* tile (not per vector tile) and scales with
/// terrain subdivision past the vector `maxZoom`, which per-vector-tile
/// accounting cannot see; it is reported from JS against
/// `TerrainTileGpuCost.drape` (see `report_terrain_drape_gpu_bytes`). The
/// vector bake targets are shared by every terrain tile and count as fixed GPU
/// memory.
///
/// What each feature's JS mesh allocates and grows lazily (its batch data
/// texture, and a billboard's image atlas) is also not charged here; it is
/// folded into this tile's cost later via [`VectorTileGpuCost`] when JS
/// reports the measured footprint (see `App::report_feature_gpu_bytes`).
pub fn estimate_vector_tile_cost(geometry_bytes: u64) -> TileCost {
    TileCost {
        cpu: 0,
        gpu_est: geometry_bytes.saturating_mul(GPU_GEOMETRY_RESIDENCY_FACTOR),
    }
}

/// Destroys a rendered tile and everything hanging off it: the entity, its
/// features, the quadtree node (which despawns the data requester), the
/// source's internal cache entry, and the layer-store features. This is the
/// single destroy path shared by `clear_caches` (budget disabled) and
/// `enforce_memory_budget` (eviction).
#[allow(clippy::too_many_arguments)]
pub(crate) fn destroy_rendered_tile(
    commands: &mut Commands,
    layer_store: &mut LayerStore,
    qt: &mut VectorTileQuadtree,
    tc: &mut TileCacheManager,
    tile_sources: &mut Query<&mut TileSource>,
    source_entity: Entity,
    handle: TileHandle,
    rendered_tiles: &mut Query<&mut RenderedTile>,
    features: &Query<(&FeatureId, &LayerId)>,
    batched_features: &Query<&BatchedFeature>,
) {
    let rendered_tile_entity_id = tc.rendered_tile_caches.remove(&handle).unwrap();
    commands.entity(rendered_tile_entity_id).despawn();
    tc.requested_tile_caches.remove(&handle);
    tc.retained.remove(&handle);
    tc.active_handles.remove(&handle);
    tc.kept_off_view.remove(&handle);
    tc.supplements.cancel_tile(
        commands,
        layer_store,
        &handle,
        rendered_tiles,
        features,
        batched_features,
    );

    let removed_by_layer = rendered_tiles
        .get_mut(rendered_tile_entity_id)
        .unwrap()
        .destroy(commands, features, batched_features);
    let mut tile = qt.qt.remove(handle).unwrap();
    tc.drape_changes.record(tile.coords);
    tile.destroy(commands);

    if let Ok(mut ts) = tile_sources.get_mut(source_entity) {
        ts.0.evict_tile(handle);
    }

    // Remove features from each layer's store
    for (layer_id, removed_features) in removed_by_layer {
        layer_store.remove_features(&layer_id, &removed_features);
    }
}

/// Hides the features of a tile entering the retention pool and has them turn
/// [`Dormant`] once this frame's feature events are out
/// ([`DormantAfterCommit`]), so the per-frame feature systems skip them while
/// the tile is pooled.
fn pool_rendered_tile_features(
    commands: &mut Commands,
    rendered_tile: &RenderedTile,
    features: &Query<(&FeatureId, &LayerId)>,
    renderable_features: &mut Query<&mut RenderableFeature>,
) {
    let Some(feature_ids) = rendered_tile.feature_ids.as_ref() else {
        return;
    };
    for feature_entity in feature_ids {
        commands
            .entity(*feature_entity)
            .try_insert(DormantAfterCommit);
        if let Ok((feature_id, _)) = features.get(*feature_entity)
            && let Some(renderable_entity) = feature_id.0
        {
            if let Ok(renderable) = renderable_features.get_mut(renderable_entity) {
                activate_if_changed(renderable, false);
            }
            commands
                .entity(renderable_entity)
                .try_insert(DormantAfterCommit);
        }
    }
}

/// Wakes the features of a pooled tile the traversal reached again.
fn wake_rendered_tile_features(
    commands: &mut Commands,
    rendered_tile: &RenderedTile,
    features: &Query<(&FeatureId, &LayerId)>,
) {
    let Some(feature_ids) = rendered_tile.feature_ids.as_ref() else {
        return;
    };
    for feature_entity in feature_ids {
        commands
            .entity(*feature_entity)
            .try_remove::<(Dormant, DormantAfterCommit)>();
        if let Ok((feature_id, _)) = features.get(*feature_entity)
            && let Some(renderable_entity) = feature_id.0
        {
            commands
                .entity(renderable_entity)
                .try_remove::<(Dormant, DormantAfterCommit)>();
        }
    }
}

/// Clears tile caches for tiles that are no longer visible.
///
/// When a memory budget is set, non-visited tiles are deactivated and moved
/// to the retention pool instead of being destroyed; `enforce_memory_budget`
/// evicts them later if the budget is exceeded.
#[allow(clippy::too_many_arguments)]
pub fn clear_caches(
    mut commands: Commands,
    mut layer_store: ResMut<LayerStore>,
    ledger: Res<MemoryLedger>,
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tcs: Query<&mut TileCacheManager>,
    layers: Query<&LayerResources>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    tile_costs: Query<&TileCost>,
    batched_features: Query<&BatchedFeature>,
    features: Query<(&FeatureId, &LayerId)>,
    mut renderable_features: Query<&mut RenderableFeature>,
    mut tile_sources: Query<&mut TileSource>,
) {
    // Track which sources we've already processed to avoid duplicate work.
    let mut processed_sources = FxHashSet::default();

    for resources in &layers {
        // Skip if we've already processed this source
        if !processed_sources.insert(resources.source) {
            continue;
        }

        let Ok(mut qt) = qts.get_mut(resources.quadtree) else {
            continue;
        };
        let Ok(mut tc) = tcs.get_mut(resources.tile_cache_manager) else {
            continue;
        };

        // If the budget was disabled at runtime (`setCacheBytes(undefined)`),
        // retained tiles would otherwise leak forever: the loop below only runs
        // for tiles the latest traversal touched, and `enforce_memory_budget`
        // returns early with no budget. Destroy the whole retention pool so the
        // original destroy-on-unvisited behavior is restored. Mirrors the raster
        // layer's drain in `clear_raster_caches`; runs regardless of
        // `is_updated_in_this_frame` so an idle page is not left holding the pool
        // until the next traversal. (Kept per-layer per project convention
        // rather than sharing a cross-layer abstraction.)
        if !ledger.enabled() && !tc.retained.is_empty() {
            let retained: Vec<navara_tile_component::TileHandle> =
                tc.retained.keys().copied().collect();
            for handle in retained {
                let Some(entity) = tc.rendered_tile_caches.get(&handle).copied() else {
                    tc.retained.remove(&handle);
                    continue;
                };
                if !rendered_tiles.contains(entity) {
                    tc.retained.remove(&handle);
                    continue;
                }
                destroy_rendered_tile(
                    &mut commands,
                    &mut layer_store,
                    &mut qt,
                    &mut tc,
                    &mut tile_sources,
                    resources.source,
                    handle,
                    &mut rendered_tiles,
                    &features,
                    &batched_features,
                );
            }
        }

        for handle in std::mem::take(&mut tc.woken) {
            if let Some(entity) = tc.rendered_tile_caches.get(&handle)
                && let Ok(rendered_tile) = rendered_tiles.get(*entity)
            {
                wake_rendered_tile_features(&mut commands, rendered_tile, &features);
            }
        }

        if !tc.is_updated_in_this_frame {
            continue;
        }

        // Only the tiles the traversal visited can have left the view since:
        // the pooled ones are not walked.
        #[cfg(test)]
        {
            let n = tc.active_handles.len();
            tc.examined.clear_caches += n;
        }
        let last_rendered_frame = tc.last_rendered_frame;
        let stale: Vec<TileHandle> = tc
            .active_handles
            .iter()
            .copied()
            .filter(|handle| {
                qt.qt.get(*handle).is_none_or(|tile| {
                    // Under a budget a drawn tile enters the pool only past
                    // the one-frame revisit grace, as on terrain, so an
                    // immediate pan-back never refetches. Without one there is
                    // no pool, so no grace.
                    if ledger.enabled() && tc.rendered_tile_caches.contains_key(handle) {
                        navara_memory::eviction::is_past_revisit_grace(
                            tile.visited_at,
                            last_rendered_frame,
                        )
                    } else {
                        last_rendered_frame > tile.visited_at
                    }
                })
            })
            .collect();

        for handle in stale {
            tc.active_handles.remove(&handle);
            let Some(entity) = tc.rendered_tile_caches.get(&handle).copied() else {
                // A requested tile that was never drawn: drop its node.
                if tc.requested_tile_caches.contains_key(&handle)
                    && remove_unvisited_tile(
                        &mut commands,
                        &mut qt,
                        &mut tc,
                        &mut tile_sources,
                        resources.source,
                        handle,
                    )
                {
                    tc.requested_tile_caches.remove(&handle);
                }
                continue;
            };
            debug_assert!(
                qt.qt.get(handle).is_some() && rendered_tiles.contains(entity),
                "a cached tile keeps its node and its RenderedTile until it is destroyed"
            );
            let Ok(rendered_tile) = rendered_tiles.get(entity) else {
                continue;
            };

            // A tile still missing the features of a layer that joined its
            // source is destroyed: the pool holds complete tiles only.
            if ledger.enabled() && !tc.supplements.contains_tile(&handle) {
                // Retain: hide the tile's features but keep the entity, the
                // quadtree node, and the data requester alive so a revisit
                // reactivates it without refetching.
                pool_rendered_tile_features(
                    &mut commands,
                    rendered_tile,
                    &features,
                    &mut renderable_features,
                );
                let cost = tile_costs.get(entity).copied().unwrap_or_default();
                tc.retained.insert(
                    handle,
                    RetainedEntry {
                        retained_at: last_rendered_frame,
                        cost,
                    },
                );
                continue;
            }

            destroy_rendered_tile(
                &mut commands,
                &mut layer_store,
                &mut qt,
                &mut tc,
                &mut tile_sources,
                resources.source,
                handle,
                &mut rendered_tiles,
                &features,
                &batched_features,
            );
        }
    }

    // Reset the update flag for all sources - need to iterate again since
    // we may have skipped some sources above due to !is_updated_in_this_frame
    let mut reset_sources = FxHashSet::default();
    for resources in &layers {
        if reset_sources.insert(resources.source)
            && let Ok(mut tc) = tcs.get_mut(resources.tile_cache_manager)
        {
            tc.is_updated_in_this_frame = false;
        }
    }
}

/// Removes the quadtree node of a requested tile that the last traversal did
/// not visit, and evicts the tile from its source. Returns whether it did.
///
/// A retained tile's node stays alive until eviction, and a rendered tile's
/// node is handled (retained or destroyed) with the rendered tile:
/// destroying it here would corrupt them.
pub(crate) fn remove_unvisited_tile(
    commands: &mut Commands,
    qt: &mut VectorTileQuadtree,
    tc: &mut TileCacheManager,
    tile_sources: &mut Query<&mut TileSource>,
    source_entity: Entity,
    handle: navara_tile_component::TileHandle,
) -> bool {
    if tc.retained.contains_key(&handle) || tc.rendered_tile_caches.contains_key(&handle) {
        return false;
    }
    if qt
        .qt
        .get(handle)
        .is_none_or(|tile| tc.last_rendered_frame <= tile.visited_at)
    {
        return false;
    }

    let mut tile = qt.qt.remove(handle).unwrap();
    tc.drape_changes.record(tile.coords);
    tile.destroy(commands);
    if let Ok(mut ts) = tile_sources.get_mut(source_entity) {
        ts.0.evict_tile(handle);
    }
    true
}

struct EvictionCandidate {
    /// Kept drawn only for an area outside the view: evicted after the
    /// pooled tiles.
    is_kept_off_view: bool,
    source: Entity,
    quadtree: Entity,
    tile_cache_manager: Entity,
    handle: TileHandle,
    visited_at: usize,
    distance: f64,
    gpu_est: u64,
}

/// Evicts retained vector tiles, oldest-visited first, until usage drops to
/// the hysteresis target. Runs right after `clear_caches`.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn enforce_memory_budget(
    mut commands: Commands,
    mut ledger: ResMut<MemoryLedger>,
    pressure: Res<navara_memory::SsePressure>,
    buf: Res<BufferStore>,
    frame: Res<FrameManager>,
    mut layer_store: ResMut<LayerStore>,
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tcs: Query<&mut TileCacheManager>,
    layers: Query<&LayerResources>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    orders: Query<&OrderByDistance>,
    batched_features: Query<&BatchedFeature>,
    features: Query<(&FeatureId, &LayerId)>,
    mut tile_sources: Query<&mut TileSource>,
    tile_costs: Query<&TileCost>,
    changed_costs: Query<(Entity, &TileCost), (Changed<TileCost>, With<RenderedTile>)>,
) {
    let current_frame = frame.rendered_frame();

    // A pooled tile's cost still changes (its features' JS reports grow, and a
    // removed layer's features drop their terms), so the eviction credit below
    // reads the live cost, not the pooling-time snapshot. Only the costs that
    // changed are looked at: a revisited tile left the pool where the
    // traversal reached it (`TileCacheManager::visit`), and every destroy path
    // drops its tile's entry. This runs regardless of the budget, so it
    // precedes the under-budget early-out below.
    for (entity, cost) in &changed_costs {
        let Ok(rendered_tile) = rendered_tiles.get(entity) else {
            continue;
        };
        let handle = rendered_tile.tile_handle;
        for mut tc in &mut tcs {
            if !tc.has_same_rendered_tile(&handle, &entity) {
                continue;
            }
            #[cfg(test)]
            {
                tc.examined.purge += 1;
            }
            if let Some(entry) = tc.retained.get_mut(&handle) {
                entry.cost = *cost;
            }
            break;
        }
    }

    if ledger.budget_bytes.is_none() {
        return;
    }

    // While the load gate is closed, evict down to the reopen target even when
    // not over budget, or usage stranded in the hysteresis band would keep the
    // gate closed (and all new tile loads blocked) forever.
    let cpu_total = buf.total_bytes() as u64;
    let usage_est = ledger.usage(cpu_total);
    if !ledger.needs_eviction(usage_est, pressure.load_gate_closed) {
        return;
    }

    // Collect eviction candidates only now that we know we are over budget.
    let mut candidates: Vec<EvictionCandidate> = vec![];
    let mut processed_sources = FxHashSet::default();
    for resources in &layers {
        if !processed_sources.insert(resources.source) {
            continue;
        }

        let Ok(qt) = qts.get(resources.quadtree) else {
            continue;
        };
        let Ok(tc) = tcs.get(resources.tile_cache_manager) else {
            continue;
        };

        // The pooled tiles past their grace, then the tiles kept drawn only
        // for an area outside the view (the drape of a clamp-to-ground layer):
        // those are drawn, but a closed load gate must not hold them forever.
        let pooled = tc
            .retained
            .iter()
            .filter(|(_, entry)| {
                // Never evict tiles that were only just retained; an immediate
                // pan-back must not refetch.
                navara_memory::eviction::is_evictable(entry.retained_at, current_frame)
            })
            .map(|(handle, entry)| (*handle, false, Some(entry.cost.gpu_est)));
        let kept = tc.kept_off_view.iter().map(|handle| (*handle, true, None));
        for (handle, is_kept_off_view, pooled_gpu_est) in pooled.chain(kept) {
            let Some(entity) = tc.rendered_tile_caches.get(&handle).copied() else {
                continue;
            };
            let Some(tile) = qt.qt.get(handle) else {
                continue;
            };
            let distance = orders.get(entity).map_or(0., |order| order.distance);
            let cost_of = |e: Entity| tile_costs.get(e).map_or(0, |cost| cost.gpu_est);
            // A pooled tile has no supplement.
            let gpu_est = pooled_gpu_est.unwrap_or_else(|| {
                let supplements = tc.supplements.of(&handle).iter();
                cost_of(entity) + supplements.map(|s| cost_of(s.entity)).sum::<u64>()
            });
            candidates.push(EvictionCandidate {
                is_kept_off_view,
                source: resources.source,
                quadtree: resources.quadtree,
                tile_cache_manager: resources.tile_cache_manager,
                handle,
                visited_at: tile.visited_at,
                distance,
                gpu_est,
            });
        }
    }

    // The pooled tiles before the kept ones; then oldest visit first, the
    // farthest tiles first among equals.
    candidates.sort_by(|a, b| {
        a.is_kept_off_view.cmp(&b.is_kept_off_view).then_with(|| {
            navara_memory::eviction::order((a.visited_at, a.distance), (b.visited_at, b.distance))
        })
    });

    let mut budget = navara_memory::eviction::EvictBudget::new(usage_est, ledger.evict_target());
    for candidate in candidates {
        if !budget.over_target() {
            break;
        }

        let Ok(mut qt) = qts.get_mut(candidate.quadtree) else {
            continue;
        };
        let Ok(mut tc) = tcs.get_mut(candidate.tile_cache_manager) else {
            continue;
        };

        // Snapshot the exact store total around the destroy so we can credit
        // whatever CPU bytes it frees *synchronously*. In practice a rendered
        // vector tile's geometry buffers were already handed to Three.js and
        // removed from the store a frame after upload, and its feature/batch
        // buffers are torn down through deferred commands — so this delta is
        // usually ~0 and the tile's lasting cost is its GPU geometry estimate
        // (`candidate.gpu_est`, made real by the finalize/transfer accounting).
        // The exact `BufferStore` total re-reads next frame and corrects any
        // deferred frees that land later.
        let store_before = buf.total_bytes() as u64;

        destroy_rendered_tile(
            &mut commands,
            &mut layer_store,
            &mut qt,
            &mut tc,
            &mut tile_sources,
            candidate.source,
            candidate.handle,
            &mut rendered_tiles,
            &features,
            &batched_features,
        );

        // Credit each evicted tile with its OWN cost: its real GPU estimate plus
        // any bytes its destroy freed synchronously from the store. Never a
        // BufferStore-wide share — in a mixed scene the store is dominated by
        // terrain/DEM/3D Tiles payloads, so a share would over-credit each
        // vector eviction, stop the loop early while real memory stayed over
        // budget, and (by advancing `evicted_count` every frame) keep resetting
        // the SSE-pressure stall window so the degrade never fired.
        let freed_cpu = store_before.saturating_sub(buf.total_bytes() as u64);
        budget.credit(candidate.gpu_est, freed_cpu);
        // Credit the ledger so the other pipelines' enforce systems this frame
        // exclude this eviction (their `EvictBudget` is stack-local); the feature
        // despawn subtracting `gpu_est` from `gpu_bytes_est` is deferred.
        ledger.credit_pending_eviction(candidate.gpu_est);
        ledger.evicted_count += 1;
    }
}

#[cfg(test)]
mod memory_budget_tests {
    use super::*;
    use crate::source::{ReadyState, VectorTileSource};
    use crate::{AddedSourceLayers, tile::supplement::supplement_source_tiles};
    use bevy_app::{App, PreUpdate, Update};
    use navara_component::Priority;
    use navara_frame::FramePlugin;
    use navara_memory::MIN_RETAIN_FRAMES;
    use std::any::Any;

    struct MockSource;

    impl VectorTileSource for MockSource {
        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }

        fn prepare_tile(
            &mut self,
            _commands: &mut Commands,
            _tile: &mut VectorTile,
            _handle: navara_tile_component::TileHandle,
            _tc: &mut TileCacheManager,
            _buf: &mut BufferStore,
            _data_manager: &mut DataManager,
            _data_requesters: &VectorTileDataRequesterQuery,
            _priority: Priority,
        ) -> bool {
            false
        }

        fn construct_geometry(
            &mut self,
            _commands: &mut Commands,
            _batch_table: &mut BatchTable,
            _buf: &mut BufferStore,
            _tile: &VectorTile,
            _tile_handle: navara_tile_component::TileHandle,
            _rendered_tile: Entity,
            _order: &OrderByDistance,
            _data_requester: Option<&navara_data_requester::DataRequester>,
            _only_layers: Option<&[String]>,
        ) -> Option<Vec<Entity>> {
            None
        }

        fn ready_state(
            &self,
            _tile: &VectorTile,
            _data_requesters: &VectorTileDataRequesterQuery,
        ) -> ReadyState {
            ReadyState::Pending
        }
    }

    struct Setup {
        rendered_tile_entity: Entity,
        tile_cache_manager: Entity,
        quadtree: Entity,
        handle: navara_tile_component::TileHandle,
    }

    /// One source with one rendered, non-visited tile (`visited_at == 0`,
    /// `last_rendered_frame == 2` to clear the +1 revisit grace).
    fn setup(app: &mut App, gpu_est: u64) -> Setup {
        let mut qt = VectorTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| VectorTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = qt.qt.zero().unwrap().handle();
        let quadtree = app.world_mut().spawn(qt).id();

        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    feature_ids: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                TileCost { cpu: 0, gpu_est },
            ))
            .id();

        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(handle, rendered_tile_entity);
        tc.active_handles.insert(handle);
        tc.last_rendered_frame = 2;
        tc.is_updated_in_this_frame = true;
        let tile_cache_manager = app.world_mut().spawn(tc).id();

        let source = app.world_mut().spawn(TileSource(Box::new(MockSource))).id();

        app.world_mut().spawn(LayerResources {
            layer_id: "test".to_string(),
            source,
            quadtree,
            tile_cache_manager,
        });

        Setup {
            rendered_tile_entity,
            tile_cache_manager,
            quadtree,
            handle,
        }
    }

    fn new_app(budget_bytes: Option<u64>) -> App {
        let mut app = App::new();
        app.add_plugins(FramePlugin);
        app.init_resource::<LayerStore>();
        app.init_resource::<BufferStore>();
        app.init_resource::<navara_memory::SsePressure>();
        app.insert_resource(MemoryLedger {
            budget_bytes,
            ..Default::default()
        });
        app
    }

    #[test]
    fn it_should_keep_the_drawn_tiles_of_a_source_a_layer_joins() {
        use crate::source_cache::{SourceId, TraversalConfig};

        let mut app = new_app(None);
        let setup = setup(&mut app, 100);

        // Attach the shared resources + the added layer to a source entity, as
        // `prepare_layer_resource` does when a layer joins a cached source.
        let source_entity = app
            .world_mut()
            .query_filtered::<Entity, With<TileSource>>()
            .single(app.world())
            .unwrap();
        app.world_mut().entity_mut(source_entity).insert((
            VectorTileSourceResources::new(
                SourceId::new(
                    "https://example.com/tiles".to_string(),
                    TraversalConfig::default(),
                ),
                setup.quadtree,
                setup.tile_cache_manager,
                vec![],
            ),
            AddedSourceLayers {
                layer_ids: vec!["added".to_string()],
            },
        ));

        app.add_systems(Update, supplement_source_tiles);
        app.update();

        assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        let tc = app
            .world()
            .get::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        assert_eq!(
            tc.rendered_tile_caches.get(&setup.handle),
            Some(&setup.rendered_tile_entity)
        );
        let supplements = tc.supplements.of(&setup.handle);
        assert_eq!(supplements.len(), 1);
        assert_eq!(supplements[0].layer_ids, ["added"]);
        assert!(
            app.world()
                .get::<AddedSourceLayers>(source_entity)
                .is_none()
        );
    }

    /// Evicting a tile kept off view frees the features built for a layer that
    /// joined its source, not joined to the tile yet: they are credited too.
    #[test]
    fn it_should_credit_the_supplements_of_an_evicted_tile() {
        let mut app = new_app(Some(10));
        let setup = setup(&mut app, 100);
        let world = app.world_mut();
        let held = world
            .spawn((
                RenderedTile {
                    tile_handle: setup.handle,
                    feature_ids: None,
                },
                TileCost {
                    cpu: 0,
                    gpu_est: 50,
                },
            ))
            .id();
        let requester = world.spawn_empty().id();
        let mut tc = world
            .get_mut::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        tc.kept_off_view.insert(setup.handle);
        tc.supplements
            .insert_requested(setup.handle, held, requester, "added");
        app.add_systems(Update, enforce_memory_budget);

        app.update();

        let ledger = app.world().resource::<MemoryLedger>();
        assert_eq!(ledger.gpu_bytes_est, 0);
        assert_eq!(ledger.pending_evicted_gpu_bytes, 150);
    }

    #[test]
    fn clear_caches_destroys_when_budget_disabled() {
        let mut app = new_app(None);
        let setup = setup(&mut app, 100);
        app.add_systems(Update, clear_caches);

        app.update();

        assert!(
            app.world().get_entity(setup.rendered_tile_entity).is_err(),
            "rendered tile entity should be despawned without a budget"
        );
        let tc = app
            .world()
            .get::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        assert!(tc.rendered_tile_caches.is_empty());
        assert!(tc.retained.is_empty());
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(setup.quadtree)
            .unwrap();
        assert!(qt.qt.get(setup.handle).is_none());
        // The TileCost hook must have subtracted the despawned tile.
        assert_eq!(app.world().resource::<MemoryLedger>().gpu_bytes_est, 0);
    }

    #[test]
    fn clear_caches_retains_when_budget_enabled() {
        let mut app = new_app(Some(u64::MAX));
        let setup = setup(&mut app, 100);
        app.add_systems(Update, clear_caches);

        app.update();

        assert!(
            app.world().get_entity(setup.rendered_tile_entity).is_ok(),
            "rendered tile entity should stay alive under a budget"
        );
        let tc = app
            .world()
            .get::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        assert!(tc.rendered_tile_caches.contains_key(&setup.handle));
        assert!(tc.retained.contains_key(&setup.handle));
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(setup.quadtree)
            .unwrap();
        assert!(qt.qt.get(setup.handle).is_some());
    }

    /// FIX 3: when the budget is disabled at runtime (`setCacheBytes(undefined)`)
    /// after tiles were already retained, `clear_caches` must drain the whole
    /// retention pool — otherwise those tiles leak forever (the eviction system
    /// returns early with no budget, and the unvisited-cleanup loop no longer
    /// sees them). The drain runs even on an idle page.
    #[test]
    fn clear_caches_drains_retention_pool_when_budget_disabled_at_runtime() {
        // Budget disabled, but a tile is already sitting in the retention pool
        // (retained under a previous budget). It must be destroyed.
        let mut app = new_app(None);
        let setup = setup(&mut app, 100);
        {
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(setup.tile_cache_manager)
                .unwrap();
            tc.retained.insert(
                setup.handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost {
                        cpu: 0,
                        gpu_est: 100,
                    },
                },
            );
            // Idle page: nothing traversed this frame. The drain must still run.
            tc.is_updated_in_this_frame = false;
        }
        app.add_systems(Update, clear_caches);

        app.update();

        assert!(
            app.world().get_entity(setup.rendered_tile_entity).is_err(),
            "retained tile must be destroyed when the budget is disabled"
        );
        let tc = app
            .world()
            .get::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        assert!(tc.retained.is_empty(), "retention pool must be drained");
        assert!(tc.rendered_tile_caches.is_empty());
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(setup.quadtree)
            .unwrap();
        assert!(qt.qt.get(setup.handle).is_none());
        // The TileCost hook must have credited the ledger back to zero.
        assert_eq!(app.world().resource::<MemoryLedger>().gpu_bytes_est, 0);
    }

    /// A pooled tile's cost keeps changing after it is pooled (its features'
    /// batch data textures and atlases report growth, and a removed layer's
    /// features drop their terms), so eviction must credit the live cost.
    #[test]
    fn enforce_memory_budget_refreshes_pooled_cost() {
        let mut app = new_app(None);
        let setup = setup(&mut app, 100);
        app.world_mut()
            .get_mut::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap()
            .retained
            .insert(
                setup.handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost {
                        cpu: 0,
                        gpu_est: 100,
                    },
                },
            );
        app.world_mut()
            .entity_mut(setup.rendered_tile_entity)
            .insert(TileCost {
                cpu: 0,
                gpu_est: 300,
            });
        app.add_systems(Update, enforce_memory_budget);

        app.update();

        let tc = app
            .world()
            .get::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        assert_eq!(tc.retained[&setup.handle].cost.gpu_est, 300);
    }

    /// FIX 2: each evicted tile is credited only with its OWN cost, never a
    /// BufferStore-wide share. A large unrelated store total (terrain / DEM /
    /// 3D Tiles payloads in a mixed scene) must NOT be attributed to vector
    /// evictions — otherwise a single eviction appears to free enormous memory,
    /// the loop stops while real memory stays over budget, and the per-frame
    /// `evicted_count` bump keeps resetting the SSE-pressure stall window.
    #[test]
    fn enforce_memory_budget_credits_only_own_cost_in_mixed_scene() {
        // Two retained vector tiles of 100 GPU bytes each (ledger gpu 200), plus
        // a large unrelated BufferStore payload (10_000 CPU bytes) standing in
        // for terrain/DEM/3D Tiles. Budget 6_100 (target ~5_185) is far above a
        // single tile's real cost, so a correct loop must evict *both* retained
        // tiles. The old share heuristic credited ~5_000 CPU per eviction and
        // stopped after one, leaving ~10_000 bytes resident and over budget.
        let mut app = new_app(Some(6_100));
        // Unrelated store payload not owned by any vector tile.
        app.world_mut()
            .resource_mut::<BufferStore>()
            .new_u8(vec![0u8; 10_000]);

        let old = setup(&mut app, 100);
        let new = setup(&mut app, 100);
        {
            let mut qt = app
                .world_mut()
                .get_mut::<VectorTileQuadtree>(new.quadtree)
                .unwrap();
            qt.qt.get_mut(new.handle).unwrap().visited_at = 1;
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(new.tile_cache_manager)
                .unwrap();
            // last_rendered_frame = 3 clears the +1 grace for visited_at == 1
            // (1 + 1 < 3), so this newer tile is still an eviction candidate.
            tc.last_rendered_frame = 3;
        }
        for s in [&old, &new] {
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(s.tile_cache_manager)
                .unwrap();
            tc.retained.insert(
                s.handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost {
                        cpu: 0,
                        gpu_est: 100,
                    },
                },
            );
        }
        app.add_systems(Update, enforce_memory_budget);

        for _ in 0..MIN_RETAIN_FRAMES {
            app.update();
        }

        assert!(
            app.world().get_entity(old.rendered_tile_entity).is_err(),
            "older retained tile must be evicted"
        );
        assert!(
            app.world().get_entity(new.rendered_tile_entity).is_err(),
            "the second retained tile must also be evicted — a single eviction \
             must not appear to free the whole store"
        );
        assert_eq!(app.world().resource::<MemoryLedger>().evicted_count, 2);
        assert_eq!(app.world().resource::<MemoryLedger>().gpu_bytes_est, 0);
    }

    /// The pool entries carry their tiles' live costs while those change in
    /// the pool (the features' JS reports), as the full rescan of the pool
    /// every frame did, across sources: eviction then credits what each tile
    /// really frees and brings the pooled bytes to the hysteresis target.
    #[test]
    fn pooled_costs_follow_the_live_costs_and_eviction_reaches_the_target() {
        const TILES: usize = 20;
        const BUDGET: u64 = 1500;
        let mut app = new_app(Some(BUDGET));
        app.add_systems(PreUpdate, navara_memory::reset_pending_evicted_gpu_bytes);
        app.add_systems(Update, enforce_memory_budget);
        let mut tiles = vec![];
        for i in 0..TILES {
            let tile = setup(&mut app, 100);
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(tile.tile_cache_manager)
                .unwrap();
            tc.active_handles.clear();
            tc.retained.insert(
                tile.handle,
                RetainedEntry {
                    retained_at: i,
                    cost: TileCost {
                        cpu: 0,
                        gpu_est: 100,
                    },
                },
            );
            tiles.push(tile);
        }

        let mut evicted = 0;
        // Per frame: evictions so far and pooled bytes, to compare runs.
        let mut trace = vec![];
        for frame in 0..60 {
            // A pooled tile's cost changes every frame.
            let tile = tiles[frame * 7 % TILES].rendered_tile_entity;
            if let Ok(mut entity) = app.world_mut().get_entity_mut(tile) {
                entity.insert(TileCost {
                    cpu: 0,
                    gpu_est: 20 + (frame as u64 * 37) % 200,
                });
            }
            app.update();

            let world = app.world();
            let now = world.resource::<FrameManager>().rendered_frame();
            let mut pooled = 0;
            let mut evictable = false;
            for tile in &tiles {
                let tc = world
                    .get::<TileCacheManager>(tile.tile_cache_manager)
                    .unwrap();
                let Some(entry) = tc.retained.get(&tile.handle) else {
                    continue;
                };
                let live = world.get::<TileCost>(tile.rendered_tile_entity).unwrap();
                assert_eq!(entry.cost.gpu_est, live.gpu_est, "frame {frame}");
                pooled += live.gpu_est;
                evictable |= navara_memory::eviction::is_evictable(entry.retained_at, now);
            }
            let ledger = world.resource::<MemoryLedger>();
            // Over the budget, eviction stops at the target, or once nothing
            // is left to evict.
            let limit = if ledger.evicted_count > evicted {
                ledger.evict_target()
            } else {
                BUDGET
            };
            assert!(
                pooled <= limit || !evictable,
                "frame {frame}: {pooled} bytes pooled, limit {limit}"
            );
            evicted = ledger.evicted_count;
            trace.push((evicted, pooled));
        }
        eprintln!("pool trace: {trace:?}");
        assert!(evicted > 0, "precondition: the budget evicted");
    }

    #[test]
    fn enforce_memory_budget_evicts_oldest_down_to_target() {
        // Two retained tiles of 100 GPU bytes each; budget 150 forces one
        // eviction (target 127), and the older visit goes first.
        let mut app = new_app(Some(150));
        let old = setup(&mut app, 100);
        let new = setup(&mut app, 100);
        {
            let mut qt = app
                .world_mut()
                .get_mut::<VectorTileQuadtree>(new.quadtree)
                .unwrap();
            qt.qt.get_mut(new.handle).unwrap().visited_at = 1;
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(new.tile_cache_manager)
                .unwrap();
            // last_rendered_frame = 3 clears the +1 grace for visited_at == 1
            // (1 + 1 < 3), so this newer tile is still an eviction candidate.
            tc.last_rendered_frame = 3;
        }
        for s in [&old, &new] {
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(s.tile_cache_manager)
                .unwrap();
            tc.retained.insert(
                s.handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost {
                        cpu: 0,
                        gpu_est: 100,
                    },
                },
            );
        }
        app.add_systems(Update, enforce_memory_budget);

        // Advance past MIN_RETAIN_FRAMES; earlier frames must not evict.
        for _ in 0..MIN_RETAIN_FRAMES - 1 {
            app.update();
            assert!(app.world().get_entity(old.rendered_tile_entity).is_ok());
        }
        app.update();

        assert!(
            app.world().get_entity(old.rendered_tile_entity).is_err(),
            "older tile should be evicted"
        );
        assert!(
            app.world().get_entity(new.rendered_tile_entity).is_ok(),
            "newer tile should survive"
        );
        let ledger = app.world().resource::<MemoryLedger>();
        assert_eq!(ledger.evicted_count, 1);
        assert_eq!(ledger.gpu_bytes_est, 100);
    }

    /// Eviction takes pooled tiles (and tiles kept only for an area outside
    /// the view) alone: a tile that left the pool when the traversal reached
    /// it again stays, however far over the budget. That it leaves the pool
    /// is `a_pooled_tile_in_view_leaves_the_pool_when_the_traversal_reaches_it`.
    #[test]
    fn enforce_memory_budget_keeps_a_revisited_tile_over_budget() {
        let mut app = new_app(Some(0));
        let setup = setup(&mut app, 100);
        {
            // Mark the tile as visited in the current frame.
            let mut qt = app
                .world_mut()
                .get_mut::<VectorTileQuadtree>(setup.quadtree)
                .unwrap();
            qt.qt.get_mut(setup.handle).unwrap().visited_at = 1;
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(setup.tile_cache_manager)
                .unwrap();
            tc.retained.insert(
                setup.handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost::default(),
                },
            );
            // As the traversal records the visit.
            tc.visit(setup.handle);
        }
        app.add_systems(Update, enforce_memory_budget);

        for _ in 0..MIN_RETAIN_FRAMES + 1 {
            app.update();
        }

        // Revisited tiles leave the pool and are never evicted, even when
        // the budget is exceeded.
        assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        let tc = app
            .world()
            .get::<TileCacheManager>(setup.tile_cache_manager)
            .unwrap();
        assert!(tc.retained.is_empty());
        assert_eq!(app.world().resource::<MemoryLedger>().evicted_count, 0);
    }
}

#[cfg(test)]
pub(crate) mod keep_drawn_descendants_tests {
    use super::*;
    use crate::data_requester::VectorTileDataRequesterMarker;
    use crate::source::{ReadyState, SupplementRequest, VectorTileSource};
    use crate::source_cache::{SourceId, TraversalConfig};
    use bevy_app::{App, Update};
    use navara_component::Priority;
    use navara_core::WGS84_A_64;
    use navara_feature_component::render::PointRenderInformation;
    use navara_frame::FramePlugin;
    use navara_math::Vec3;
    use navara_tile_component::{MinZoomDescentBudget, Tile};
    use std::any::Any;

    pub(crate) type Coords = (usize, usize, usize);

    const ROOT: Coords = (0, 0, 0);
    /// The z1 tile under test (lng 0°..180°, north), its z2 child that is in
    /// view from lng 0° (lng 0°..90°), and its z2 child that comes over the
    /// horizon when the camera turns east (lng 90°..180°).
    const PARENT: Coords = (1, 0, 1);
    const DRAWN_CHILD: Coords = (2, 1, 2);
    const NEW_CHILD: Coords = (3, 1, 2);

    /// Every tile is loaded, except the `absent`, `pending` and `failed`
    /// ones. With `loaded` set, only those tiles are, and an evicted tile
    /// drops out.
    #[derive(Default)]
    pub(crate) struct MockSource {
        /// The source has no data there, like a PMTiles archive without the
        /// tile.
        pub(crate) absent: FxHashSet<Coords>,
        pub(crate) pending: FxHashSet<Coords>,
        pub(crate) failed: FxHashSet<Coords>,
        pub(crate) loaded: Option<FxHashSet<Coords>>,
        max_feature_height: f64,
        /// Every `prepare_tile` call, in order.
        pub(crate) requests: Vec<(Coords, Priority)>,
        /// How many `evict_tile` calls there were.
        pub(crate) evictions: usize,
        /// Tiles whose request was cancelled by an eviction and not made
        /// again.
        pub(crate) cancelled: FxHashSet<Coords>,
        /// The layers of the source.
        pub(crate) layers: Vec<String>,
        /// The builds a worker has in flight: the layers per `RenderedTile`
        /// entity they fill.
        pub(crate) builds: rustc_hash::FxHashMap<Entity, Vec<String>>,
        requested_handles: rustc_hash::FxHashMap<navara_tile_component::TileHandle, Coords>,
    }

    impl VectorTileSource for MockSource {
        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }

        fn prepare_tile(
            &mut self,
            _commands: &mut Commands,
            tile: &mut VectorTile,
            handle: navara_tile_component::TileHandle,
            tc: &mut TileCacheManager,
            _buf: &mut BufferStore,
            _data_manager: &mut DataManager,
            _data_requesters: &VectorTileDataRequesterQuery,
            priority: Priority,
        ) -> bool {
            let coords = (tile.coords.x, tile.coords.y, tile.coords.z);
            self.requests.push((coords, priority));
            self.requested_handles.insert(handle, coords);
            self.cancelled.remove(&coords);
            // Like the real sources: an unvisited requested tile is removed.
            if self.loaded.is_some() {
                tc.requested_tile_caches
                    .entry(handle)
                    .or_insert(Entity::PLACEHOLDER);
            }
            false
        }

        fn evict_tile(&mut self, handle: navara_tile_component::TileHandle) {
            self.evictions += 1;
            if let (Some(loaded), Some(coords)) =
                (&mut self.loaded, self.requested_handles.get(&handle))
            {
                loaded.remove(coords);
                self.cancelled.insert(*coords);
            }
        }

        fn construct_geometry(
            &mut self,
            _commands: &mut Commands,
            _batch_table: &mut BatchTable,
            _buf: &mut BufferStore,
            _tile: &VectorTile,
            _tile_handle: navara_tile_component::TileHandle,
            rendered_tile: Entity,
            _order: &OrderByDistance,
            _data_requester: Option<&navara_data_requester::DataRequester>,
            only_layers: Option<&[String]>,
        ) -> Option<Vec<Entity>> {
            let layers = self
                .layers
                .iter()
                .filter(|l| only_layers.is_none_or(|only| only.contains(l)));
            self.builds.insert(rendered_tile, layers.cloned().collect());
            None
        }

        fn request_supplement(
            &mut self,
            commands: &mut Commands,
            _tile: &VectorTile,
            handle: navara_tile_component::TileHandle,
            _buf: &mut BufferStore,
            _data_manager: &mut DataManager,
            _priority: Priority,
        ) -> SupplementRequest {
            SupplementRequest::Requested(
                commands
                    .spawn((
                        VectorTileDataRequesterMarker(handle),
                        DataRequester::default(),
                    ))
                    .id(),
            )
        }

        fn ready_state(
            &self,
            tile: &VectorTile,
            _data_requesters: &VectorTileDataRequesterQuery,
        ) -> ReadyState {
            let coords = (tile.coords.x, tile.coords.y, tile.coords.z);
            if self.absent.contains(&coords) {
                ReadyState::Absent
            } else if self.pending.contains(&coords) {
                ReadyState::Pending
            } else if self.failed.contains(&coords) {
                ReadyState::Failed
            } else if self
                .loaded
                .as_ref()
                .is_none_or(|loaded| loaded.contains(&coords))
            {
                ReadyState::Success
            } else {
                ReadyState::Pending
            }
        }

        fn max_feature_height(&self) -> f64 {
            self.max_feature_height
        }
    }

    pub(crate) struct Scene {
        pub(crate) quadtree: Entity,
        pub(crate) tile_cache_manager: Entity,
        pub(crate) source: Entity,
        pub(crate) camera: Entity,
        pub(crate) occluder: Entity,
    }

    /// A source that always subdivides down to z2, seen from twice the Earth
    /// radius above the equator at lng 0°: the horizon is 60° away.
    pub(crate) fn setup() -> (App, Scene) {
        let mut app = App::new();
        app.add_plugins(FramePlugin);
        app.insert_resource(TerrainInformationQuadtree::new_with_linear_qt());
        app.insert_resource(TerrainTileQuadtree::new_with_linear_qt());
        app.init_resource::<VectorResolveRevision>();
        app.init_resource::<TerrainExaggeration>();
        app.init_resource::<BufferStore>();
        app.init_resource::<DataManager>();
        app.init_resource::<Globe>();
        app.init_resource::<SsePressure>();
        app.insert_resource(Window {
            width: 800.,
            height: 800.,
            pixel_ratio: 1.,
        });

        let world = app.world_mut();
        let quadtree = world.spawn(VectorTileQuadtree::new_with_linear_qt()).id();
        let tile_cache_manager = world.spawn(TileCacheManager::default()).id();
        let source = world
            .spawn((
                VectorTileSourceResources::new(
                    SourceId::new(
                        "test".to_string(),
                        TraversalConfig {
                            max_zoom: 2,
                            max_sse_bits: 0f32.to_bits(),
                            ..Default::default()
                        },
                    ),
                    quadtree,
                    tile_cache_manager,
                    vec![],
                ),
                TileSource(Box::new(MockSource::default())),
            ))
            .id();
        world.spawn((
            Fog {
                enabled: false,
                density: 0.,
                sse_factor: 1.,
            },
            DynamicSse::disabled(),
        ));
        let transform = Transform::from_translation(Vec3::X);
        let camera = world
            .spawn((
                CameraMarker,
                transform,
                CameraFrustum::new(&transform, 0.1, 1e9, 1., 1.),
            ))
            .id();
        let occluder = world
            .spawn(EllipsoidalOccluder::new(&Vec3::X, WGS84_64))
            .id();

        let scene = Scene {
            quadtree,
            tile_cache_manager,
            source,
            camera,
            occluder,
        };
        look_from(&mut app, &scene, 0.);
        app.add_systems(Update, update_tiles);
        (app, scene)
    }

    /// Moves the camera above the equator at `lng` degrees.
    fn look_from(app: &mut App, scene: &Scene, lng: f64) {
        look_with_fov(app, scene, lng, 90.);
    }

    /// Like [`look_from`], with a `fov` degrees wide view.
    pub(crate) fn look_with_fov(app: &mut App, scene: &Scene, lng: f64, fov: f64) {
        let lng = lng.to_radians();
        let position = Vec3::new(lng.cos(), lng.sin(), 0.) * (WGS84_A_64 * 2.);
        let transform = Transform::from_translation(position).looking_at(Vec3::ZERO, Vec3::Z);
        let world = app.world_mut();
        world.entity_mut(scene.camera).insert((
            transform,
            CameraFrustum::new(&transform, 0.1, 1e9, fov.to_radians(), 1.),
        ));
        world
            .entity_mut(scene.occluder)
            .insert(EllipsoidalOccluder::new(&position, WGS84_64));
    }

    fn set_pending(app: &mut App, scene: &Scene, coords: Coords, pending: bool) {
        let mut source = app.world_mut().get_mut::<TileSource>(scene.source).unwrap();
        let mock = source.0.as_any_mut().downcast_mut::<MockSource>().unwrap();
        if pending {
            mock.pending.insert(coords);
        } else {
            mock.pending.remove(&coords);
        }
    }

    fn set_failed(app: &mut App, scene: &Scene, coords: Coords) {
        let mut source = app.world_mut().get_mut::<TileSource>(scene.source).unwrap();
        let mock = source.0.as_any_mut().downcast_mut::<MockSource>().unwrap();
        mock.failed.insert(coords);
    }

    pub(crate) fn set_max_sse(app: &mut App, scene: &Scene, max_sse: f64) {
        traversal_config(app, scene).max_sse_bits = (max_sse as f32).to_bits();
    }

    pub(crate) fn traversal_config<'a>(app: &'a mut App, scene: &Scene) -> &'a mut TraversalConfig {
        &mut app
            .world_mut()
            .get_mut::<VectorTileSourceResources>(scene.source)
            .unwrap()
            .into_inner()
            .source_id
            .traversal_config
    }

    pub(crate) fn traverse(app: &mut App, scene: &Scene) {
        app.world_mut()
            .get_mut::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap()
            .needs_update = true;
        app.update();
    }

    /// Builds the meshes of the selected tiles, as the frontend reports them
    /// rendered.
    fn build_meshes(app: &mut App) {
        let world = app.world_mut();
        let unbuilt: Vec<Entity> = world
            .query::<(Entity, &RenderedTile)>()
            .iter(world)
            .filter(|(_, tile)| tile.feature_ids.is_none())
            .map(|(e, _)| e)
            .collect();
        for e in unbuilt {
            let renderable = world
                .spawn(RenderableFeature::Point {
                    coordinates: Default::default(),
                    crs: Default::default(),
                    active: false,
                    material: Default::default(),
                    transform: Default::default(),
                    feature_id: Entity::PLACEHOLDER,
                    render_info: PointRenderInformation {
                        is_rendered: true,
                        ..Default::default()
                    },
                    geometry: Default::default(),
                    feature_batch_id: 0,
                    batch_length: 0,
                })
                .id();
            let feature = world
                .spawn((FeatureId(Some(renderable)), VectorTileFeatureMarker))
                .id();
            world.get_mut::<RenderedTile>(e).unwrap().feature_ids = Some(vec![feature]);
        }
    }

    /// Traverses and builds until every selected tile is built and drawn.
    fn settle(app: &mut App, scene: &Scene) {
        for _ in 0..4 {
            traverse(app, scene);
            build_meshes(app);
        }
        traverse(app, scene);
    }

    fn tile<'a>(app: &'a App, scene: &Scene, coords: Coords) -> &'a VectorTile {
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(scene.quadtree)
            .unwrap();
        qt.qt.get(qt.qt.leaf(coords).unwrap().handle()).unwrap()
    }

    fn rendered_tile<'a>(app: &'a App, scene: &Scene, coords: Coords) -> Option<&'a RenderedTile> {
        let world = app.world();
        let qt = world.get::<VectorTileQuadtree>(scene.quadtree).unwrap();
        let handle = qt.qt.leaf(coords)?.handle();
        let tc = world.get::<TileCacheManager>(scene.tile_cache_manager)?;
        world.get::<RenderedTile>(*tc.rendered_tile_caches.get(&handle)?)
    }

    fn is_drawn(app: &App, scene: &Scene, coords: Coords) -> bool {
        let world = app.world();
        rendered_tile(app, scene, coords)
            .and_then(|tile| tile.feature_ids.as_ref())
            .is_some_and(|ids| {
                ids.iter().any(|id| {
                    let renderable = world.get::<FeatureId>(*id).unwrap().0.unwrap();
                    world
                        .get::<RenderableFeature>(renderable)
                        .unwrap()
                        .is_active()
                })
            })
    }

    /// `DRAWN_CHILD` is on screen, then the camera turns east: `NEW_CHILD`
    /// comes into view while it is still loading.
    fn scene_with_a_loading_child() -> (App, Scene) {
        let (mut app, scene) = setup();
        settle(&mut app, &scene);
        set_pending(&mut app, &scene, NEW_CHILD, true);
        look_from(&mut app, &scene, 45.);
        settle(&mut app, &scene);
        (app, scene)
    }

    #[test]
    fn it_should_keep_the_drawn_tiles_while_a_child_that_came_into_view_loads() {
        let (mut app, scene) = scene_with_a_loading_child();
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, NEW_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));
        assert!(!is_drawn(&app, &scene, ROOT));

        set_pending(&mut app, &scene, NEW_CHILD, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(is_drawn(&app, &scene, NEW_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));
    }

    /// A drawn child leaves the view in the pass where a loading one comes
    /// into it. The parent is not on screen, so it does not take over: the
    /// area stays empty until the child loads.
    #[test]
    fn it_should_leave_the_area_empty_when_the_drawn_child_leaves_the_view() {
        let (mut app, scene) = setup();
        settle(&mut app, &scene);
        set_pending(&mut app, &scene, NEW_CHILD, true);

        look_from(&mut app, &scene, 170.);
        traverse(&mut app, &scene);

        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));

        set_pending(&mut app, &scene, NEW_CHILD, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, NEW_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));
    }

    /// The parent is not loaded when a zoom-out selects it: the kept tiles
    /// stay on screen, and visited so that the cache keeps them, until it is.
    #[test]
    fn it_should_keep_the_drawn_tiles_on_a_zoom_out_until_the_parent_is_ready() {
        let (mut app, scene) = setup();
        set_pending(&mut app, &scene, PARENT, true);
        settle(&mut app, &scene);
        set_pending(&mut app, &scene, NEW_CHILD, true);
        look_from(&mut app, &scene, 45.);
        settle(&mut app, &scene);

        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        set_max_sse(&mut app, &scene, max_sse);
        traverse(&mut app, &scene);

        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        let last_rendered_frame = app
            .world()
            .get::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap()
            .last_rendered_frame;
        assert_eq!(
            tile(&app, &scene, DRAWN_CHILD).visited_at,
            last_rendered_frame
        );
        assert!(!is_drawn(&app, &scene, PARENT));

        set_pending(&mut app, &scene, PARENT, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, PARENT));
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));
    }

    /// More children are missing than drawn, and the parent is loaded and
    /// built: the drawn child still stays. A parent at a lower zoom can hold
    /// far fewer features than the child it would replace.
    #[test]
    fn it_should_keep_the_drawn_tiles_when_more_children_are_missing_than_drawn() {
        const OTHER_NEW_CHILD: Coords = (2, 0, 2);
        let (mut app, scene) = setup();
        settle(&mut app, &scene);
        assert!(!is_drawn(&app, &scene, OTHER_NEW_CHILD));
        set_pending(&mut app, &scene, NEW_CHILD, true);
        set_pending(&mut app, &scene, OTHER_NEW_CHILD, true);
        look_from(&mut app, &scene, 45.);
        settle(&mut app, &scene);

        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));
    }

    /// The tiles one pass asked data for, with the priority.
    fn take_requests(app: &mut App, scene: &Scene) -> Vec<(Coords, Priority)> {
        let mut source = app.world_mut().get_mut::<TileSource>(scene.source).unwrap();
        let mock = source.0.as_any_mut().downcast_mut::<MockSource>().unwrap();
        std::mem::take(&mut mock.requests)
    }

    /// A tile that meets the screen-space error but isn't loaded, while its
    /// children stay drawn, is asked for once per pass, and is wanted at that
    /// priority.
    #[test]
    fn it_should_request_a_tile_once_per_pass() {
        let (mut app, scene) = setup();
        set_pending(&mut app, &scene, PARENT, true);
        settle(&mut app, &scene);
        set_pending(&mut app, &scene, NEW_CHILD, true);
        look_from(&mut app, &scene, 45.);
        settle(&mut app, &scene);

        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        set_max_sse(&mut app, &scene, max_sse);
        take_requests(&mut app, &scene);
        traverse(&mut app, &scene);

        let parent_requests: Vec<Priority> = take_requests(&mut app, &scene)
            .into_iter()
            .filter(|(coords, _)| *coords == PARENT)
            .map(|(_, priority)| priority)
            .collect();
        assert_eq!(parent_requests, vec![Priority::Medium]);

        let handle = app
            .world()
            .get::<VectorTileQuadtree>(scene.quadtree)
            .unwrap()
            .qt
            .leaf(PARENT)
            .unwrap()
            .handle();
        let tc = app
            .world()
            .get::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap();
        assert_eq!(tc.wanted_data.get(&handle), Some(&Priority::Medium));
    }

    /// With the load gate closed the missing child cannot load: the drawn
    /// tiles stay as they are (frozen), not traded for the coarser parent.
    #[test]
    fn it_should_keep_the_drawn_tiles_while_the_load_gate_is_closed() {
        let (mut app, scene) = scene_with_a_loading_child();

        app.world_mut()
            .resource_mut::<SsePressure>()
            .load_gate_closed = true;
        traverse(&mut app, &scene);

        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));
    }

    /// The source has tiles from z2 only and the descent budget covers the
    /// root and one z1 tile: that tile's children are drawn, and the other
    /// z1 tiles stay undivided without holding them back.
    #[test]
    fn it_should_draw_the_tiles_reached_before_the_min_zoom_descent_budget_is_spent() {
        const REACHED_CHILD: Coords = (1, 1, 2);
        let (mut app, scene) = setup();
        let world = app.world_mut();
        let mut source = world
            .get_mut::<VectorTileSourceResources>(scene.source)
            .unwrap();
        source.source_id.traversal_config.min_zoom = 2;
        source.source_id.traversal_config.max_sse_bits = f32::MAX.to_bits();
        world
            .get_mut::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap()
            .min_zoom_descent = MinZoomDescentBudget::with_limit(2);

        settle(&mut app, &scene);

        assert!(is_drawn(&app, &scene, REACHED_CHILD));
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(scene.quadtree)
            .unwrap();
        assert!(qt.qt.leaf(DRAWN_CHILD).is_none());
    }

    /// Under `DRAWN_CHILD`, seen through a narrow view at lng 0°: the tile in
    /// view (lng 0°..45°), and its sibling east of it (lng 45°..90°), outside
    /// the frustum but above the horizon.
    const IN_VIEW: Coords = (4, 3, 3);
    const OUT_OF_VIEW: Coords = (5, 3, 3);
    /// In view, under another z2 tile (lng 0°..45°, south).
    const OTHER_IN_VIEW: Coords = (4, 4, 3);

    fn narrow_scene(max_zoom: usize) -> (App, Scene) {
        let (mut app, scene) = setup();
        traversal_config(&mut app, &scene).max_zoom = max_zoom;
        look_with_fov(&mut app, &scene, 0., 20.);
        (app, scene)
    }

    fn is_only_outside_the_frustum(app: &App, scene: &Scene, coords: Coords) -> bool {
        let world = app.world();
        let tile = tile(app, scene, coords);
        !tile.intersect_with_camera_frustum(world.get::<CameraFrustum>(scene.camera).unwrap())
            && !tile
                .is_occluded_by_horizon(world.get::<EllipsoidalOccluder>(scene.occluder).unwrap())
    }

    fn requested(app: &mut App, scene: &Scene) -> Vec<Coords> {
        take_requests(app, scene)
            .into_iter()
            .map(|(coords, _)| coords)
            .collect()
    }

    #[test]
    fn it_should_not_draw_a_tile_outside_the_frustum() {
        let (mut app, scene) = narrow_scene(3);
        settle(&mut app, &scene);

        assert!(is_only_outside_the_frustum(&app, &scene, OUT_OF_VIEW));
        assert!(!is_drawn(&app, &scene, OUT_OF_VIEW));
        assert!(is_drawn(&app, &scene, IN_VIEW));
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));
    }

    /// On a zoom-in, the drawn tile gives way once its children in view are
    /// ready, without requesting or waiting for the one outside the frustum.
    #[test]
    fn it_should_hand_over_without_waiting_for_a_child_outside_the_frustum() {
        let (mut app, scene) = narrow_scene(2);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));

        set_pending(&mut app, &scene, OUT_OF_VIEW, true);
        traversal_config(&mut app, &scene).max_zoom = 3;
        take_requests(&mut app, &scene);
        settle(&mut app, &scene);

        assert!(is_drawn(&app, &scene, IN_VIEW));
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!requested(&mut app, &scene).contains(&OUT_OF_VIEW));
    }

    #[test]
    fn it_should_keep_the_drawn_tile_on_a_zoom_in_until_its_children_in_view_are_ready() {
        let (mut app, scene) = narrow_scene(2);
        settle(&mut app, &scene);

        set_pending(&mut app, &scene, IN_VIEW, true);
        traversal_config(&mut app, &scene).max_zoom = 3;
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, IN_VIEW));

        set_pending(&mut app, &scene, IN_VIEW, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, IN_VIEW));
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));
    }

    /// Nothing is on screen, so no ancestor stands in for a loading tile: the
    /// tiles meeting the error are the only ones requested, and each is drawn
    /// once it is ready.
    #[test]
    fn it_should_request_only_the_tiles_meeting_the_error_on_a_cold_start() {
        // The error `IN_VIEW` has, read from another scene's pass.
        let in_view_sse = {
            let (mut app, scene) = narrow_scene(5);
            traverse(&mut app, &scene);
            let sse = tile(&app, &scene, IN_VIEW).sse;
            assert!(sse < tile(&app, &scene, DRAWN_CHILD).sse * 0.9);
            sse
        };
        let (mut app, scene) = narrow_scene(5);
        set_max_sse(&mut app, &scene, in_view_sse * 1.01);
        for coords in [ROOT, PARENT, DRAWN_CHILD, IN_VIEW] {
            set_pending(&mut app, &scene, coords, true);
        }
        settle(&mut app, &scene);

        let requests = take_requests(&mut app, &scene);
        assert!(requests.contains(&(IN_VIEW, Priority::Medium)));
        for coords in [ROOT, PARENT, DRAWN_CHILD] {
            assert!(!requests.iter().any(|(requested, _)| *requested == coords));
            assert!(!is_drawn(&app, &scene, coords));
        }
        assert!(!requests.iter().any(|((_, _, z), _)| *z > 3));

        set_pending(&mut app, &scene, IN_VIEW, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, IN_VIEW));
    }

    /// A layer update that draws the features higher tests the tiles again
    /// with the AABB raised that far, without a camera move.
    #[test]
    fn it_should_traverse_again_when_the_features_are_drawn_higher() {
        let (mut app, scene) = setup();
        settle(&mut app, &scene);
        // The margin, and the frame of the last traversal.
        let tc = |app: &App| {
            let tc = app
                .world()
                .get::<TileCacheManager>(scene.tile_cache_manager)
                .unwrap();
            (tc.feature_height_margin, tc.last_rendered_frame)
        };
        let (margin, traversed_at) = tc(&app);
        assert_eq!(margin, FEATURE_HEIGHT_MARGIN);
        app.update();
        assert_eq!(tc(&app).1, traversed_at);

        let mut source = app.world_mut().get_mut::<TileSource>(scene.source).unwrap();
        let mock = source.0.as_any_mut().downcast_mut::<MockSource>().unwrap();
        mock.max_feature_height = 2000.;
        app.update();

        let (margin, now) = tc(&app);
        assert_eq!(margin, 2000.);
        assert!(now > traversed_at);
    }

    /// Every child of `DRAWN_CHILD` in view failed, and the other one is
    /// outside the frustum: `DRAWN_CHILD` is the finest data there, so it is
    /// requested and drawn.
    #[test]
    fn it_should_draw_the_tile_whose_children_in_view_failed_on_a_cold_start() {
        let (mut app, scene) = narrow_scene(3);
        for coords in [(4, 2, 3), (5, 2, 3), IN_VIEW, OUT_OF_VIEW] {
            set_failed(&mut app, &scene, coords);
        }
        set_pending(&mut app, &scene, DRAWN_CHILD, true);
        settle(&mut app, &scene);
        assert!(is_only_outside_the_frustum(&app, &scene, OUT_OF_VIEW));
        assert!(requested(&mut app, &scene).contains(&DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));

        set_pending(&mut app, &scene, DRAWN_CHILD, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(!is_drawn(&app, &scene, PARENT));
        assert!(is_drawn(&app, &scene, OTHER_IN_VIEW));
    }

    /// Only z2 has data, as in an archive without the coarser levels: a
    /// zoom-out that selects `PARENT` hides the tiles drawn under it, and
    /// nothing is drawn or fetched there.
    #[test]
    fn it_should_hide_the_drawn_tiles_when_the_selected_tile_has_no_data() {
        let (mut app, scene) = setup();
        {
            let mut source = app.world_mut().get_mut::<TileSource>(scene.source).unwrap();
            let mock = source.0.as_any_mut().downcast_mut::<MockSource>().unwrap();
            mock.absent.insert(ROOT);
            for x in 0..2 {
                for y in 0..2 {
                    mock.absent.insert((x, y, 1));
                }
            }
        }
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));

        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        set_max_sse(&mut app, &scene, max_sse);
        take_requests(&mut app, &scene);
        settle(&mut app, &scene);

        for z in 0..=2 {
            for x in 0..1 << z {
                for y in 0..1 << z {
                    assert!(
                        !is_drawn(&app, &scene, (x, y, z)),
                        "{:?} is drawn",
                        (x, y, z)
                    );
                }
            }
        }
        assert!(requested(&mut app, &scene).is_empty());
    }

    fn set_absent(app: &mut App, scene: &Scene, coords: Coords) {
        let mut source = app.world_mut().get_mut::<TileSource>(scene.source).unwrap();
        let mock = source.0.as_any_mut().downcast_mut::<MockSource>().unwrap();
        mock.absent.insert(coords);
    }

    fn children_of((x, y, z): Coords) -> [Coords; 4] {
        [
            (2 * x, 2 * y, z + 1),
            (2 * x + 1, 2 * y, z + 1),
            (2 * x, 2 * y + 1, z + 1),
            (2 * x + 1, 2 * y + 1, z + 1),
        ]
    }

    /// On a zoom-in, the source has no data for any child of `PARENT`:
    /// `PARENT` is the finest data there, so it stays drawn.
    #[test]
    fn it_should_keep_the_drawn_tile_when_the_source_has_no_data_for_its_children() {
        let (mut app, scene) = setup();
        traverse(&mut app, &scene);
        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        set_max_sse(&mut app, &scene, max_sse);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, PARENT));

        for child in children_of(PARENT) {
            set_absent(&mut app, &scene, child);
        }
        set_max_sse(&mut app, &scene, 0.);
        take_requests(&mut app, &scene);
        settle(&mut app, &scene);

        assert!(is_drawn(&app, &scene, PARENT));
        for child in children_of(PARENT) {
            assert!(!is_drawn(&app, &scene, child), "{child:?} is drawn");
        }
        let requested = requested(&mut app, &scene);
        assert!(children_of(PARENT).iter().all(|c| !requested.contains(c)));
    }

    /// A zoom-out selects `DRAWN_CHILD`, which the source has no data for,
    /// nor for its siblings: their parent stands in. The tiles drawn under
    /// `DRAWN_CHILD` stay while it loads and are hidden once it is drawn.
    #[test]
    fn it_should_draw_the_parent_for_a_selected_tile_without_data_and_hide_the_tiles_under_it() {
        let (mut app, scene) = setup();
        traversal_config(&mut app, &scene).max_zoom = 3;
        settle(&mut app, &scene);
        let under: Vec<Coords> = children_of(DRAWN_CHILD)
            .into_iter()
            .filter(|c| is_drawn(&app, &scene, *c))
            .collect();
        assert!(!under.is_empty());
        for child in children_of(PARENT) {
            set_absent(&mut app, &scene, child);
        }

        set_pending(&mut app, &scene, PARENT, true);
        let max_sse = (tile(&app, &scene, PARENT).sse + tile(&app, &scene, DRAWN_CHILD).sse) / 2.;
        set_max_sse(&mut app, &scene, max_sse);
        take_requests(&mut app, &scene);
        settle(&mut app, &scene);
        assert!(under.iter().all(|c| is_drawn(&app, &scene, *c)));
        assert!(requested(&mut app, &scene).contains(&PARENT));

        set_pending(&mut app, &scene, PARENT, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, PARENT));
        for c in under {
            assert!(!is_drawn(&app, &scene, c), "{c:?} is drawn");
        }
    }

    /// A clamp-to-ground layer whose source has no data at z1: a zoom-out
    /// selects z1, so the root stands in. Once it is drawn, the drape of the
    /// z1 area takes the root's scene, not those of the z2 tiles it replaced.
    #[test]
    fn it_should_drape_the_tile_standing_in_for_tiles_without_data() {
        let (mut app, scene) = clamp_to_ground_scene();
        for x in 0..2 {
            for y in 0..2 {
                set_absent(&mut app, &scene, (x, y, 1));
            }
        }
        settle(&mut app, &scene);
        assert!(
            children_of(PARENT)
                .iter()
                .any(|c| is_drawn(&app, &scene, *c))
        );

        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        app.world_mut().resource_mut::<Globe>().max_sse = max_sse as f32;
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, ROOT));

        assert_eq!(draped(&app, &scene, PARENT), vec![ROOT]);
    }

    /// The vector tiles draped over the extent of `coords`, for a terrain
    /// tile at its zoom.
    pub(crate) fn draped(app: &App, scene: &Scene, (x, y, z): Coords) -> Vec<Coords> {
        use navara_core::{TileXYZ, TilingScheme};
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(scene.quadtree)
            .unwrap();
        let extent = TilingScheme::WebMercator { tms: false }.tile_extent(TileXYZ { x, y, z });
        crate::resolve::resolve_vector_tiles(qt, &extent, z, 4)
            .into_iter()
            .map(|t| {
                let c = qt.qt.get(t.tile_handle).unwrap().coords;
                (c.x, c.y, c.z)
            })
            .collect()
    }

    fn clamp_to_ground_scene() -> (App, Scene) {
        let (mut app, scene) = setup();
        let config = traversal_config(&mut app, &scene);
        config.has_clamp_to_ground = true;
        config.overscaled_max_zoom = 2;
        app.world_mut().resource_mut::<Globe>().max_sse = 0.;
        (app, scene)
    }

    /// A clamp-to-ground layer: on a zoom-out, `PARENT` takes over from the
    /// z2 tiles drawn under it. Their scenes stay built, so a terrain tile at
    /// z2 still drapes the finer scene, not `PARENT`'s; one at z1 drapes
    /// `PARENT`.
    #[test]
    fn it_should_keep_draping_the_finer_scenes_after_a_hand_over() {
        let (mut app, scene) = clamp_to_ground_scene();
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));

        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        app.world_mut().resource_mut::<Globe>().max_sse = max_sse as f32;
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, PARENT));
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));

        assert_eq!(draped(&app, &scene, DRAWN_CHILD), vec![DRAWN_CHILD]);
        assert_eq!(draped(&app, &scene, PARENT), vec![PARENT]);
    }

    /// A clamp-to-ground layer whose source has no data for the root, and
    /// whose z1 tiles never load: a zoom-out selects the root over the z2
    /// tiles drawn alone, and nothing is drawn. Their scenes are not draped
    /// either.
    #[test]
    fn it_should_drape_nothing_when_the_selected_root_has_no_data() {
        let (mut app, scene) = clamp_to_ground_scene();
        set_absent(&mut app, &scene, ROOT);
        for c in children_of(ROOT) {
            set_pending(&mut app, &scene, c, true);
        }
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));

        app.world_mut().resource_mut::<Globe>().max_sse = f32::MAX;
        settle(&mut app, &scene);
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));

        assert_eq!(draped(&app, &scene, ROOT), vec![]);
        assert_eq!(draped(&app, &scene, DRAWN_CHILD), vec![]);
    }

    /// Like [`it_should_drape_nothing_when_the_selected_root_has_no_data`],
    /// with the z1 tiles built as the texturized fallback before the z2
    /// tiles took over.
    #[test]
    fn it_should_drape_nothing_when_the_selected_root_has_no_data_over_built_fallbacks() {
        let (mut app, scene) = clamp_to_ground_scene();
        set_absent(&mut app, &scene, ROOT);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));

        app.world_mut().resource_mut::<Globe>().max_sse = f32::MAX;
        settle(&mut app, &scene);
        assert!(!is_drawn(&app, &scene, DRAWN_CHILD));

        assert_eq!(draped(&app, &scene, ROOT), vec![]);
    }

    /// A clamp-to-ground layer: a zoom-out selects `DRAWN_CHILD`, which the
    /// source has no data for, nor for its siblings, while `PARENT`, which
    /// stands in, loads. The tiles drawn under `DRAWN_CHILD` stay drawn, and
    /// a terrain tile there still drapes their scenes.
    #[test]
    fn it_should_keep_draping_the_drawn_tiles_under_a_selected_tile_without_data_while_its_parent_loads()
     {
        let (mut app, scene) = clamp_to_ground_scene();
        {
            let config = traversal_config(&mut app, &scene);
            config.max_zoom = 3;
            config.overscaled_max_zoom = 3;
        }
        settle(&mut app, &scene);
        let under: Vec<Coords> = children_of(DRAWN_CHILD)
            .into_iter()
            .filter(|c| is_drawn(&app, &scene, *c))
            .collect();
        assert!(!under.is_empty());
        for child in children_of(PARENT) {
            set_absent(&mut app, &scene, child);
        }

        set_pending(&mut app, &scene, PARENT, true);
        let max_sse = (tile(&app, &scene, PARENT).sse + tile(&app, &scene, DRAWN_CHILD).sse) / 2.;
        app.world_mut().resource_mut::<Globe>().max_sse = max_sse as f32;
        settle(&mut app, &scene);

        for c in under {
            assert!(is_drawn(&app, &scene, c), "{c:?} is not drawn");
            assert_eq!(draped(&app, &scene, c), vec![c]);
        }
    }

    /// A clamp-to-ground layer: `PARENT` is drawn, then `min_zoom` rises
    /// past it and the source turns out to have no data for its children.
    /// `PARENT` is then the finest data below `min_zoom`, so nothing is drawn
    /// there, and from the first pass on the drape there shows no scene of
    /// it or of a tile under it (a built tile above it may back it).
    #[test]
    fn it_should_drape_nothing_where_the_finest_data_lies_below_min_zoom() {
        let (mut app, scene) = clamp_to_ground_scene();
        traverse(&mut app, &scene);
        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        app.world_mut().resource_mut::<Globe>().max_sse = max_sse as f32;
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, PARENT));

        for child in children_of(PARENT) {
            set_absent(&mut app, &scene, child);
        }
        traversal_config(&mut app, &scene).min_zoom = 2;
        app.world_mut().resource_mut::<Globe>().max_sse = 0.;
        for pass in 0..5 {
            traverse(&mut app, &scene);
            build_meshes(&mut app);
            if !is_drawn(&app, &scene, PARENT) {
                let draped = draped(&app, &scene, PARENT);
                assert!(
                    draped.iter().all(|c| c.2 < PARENT.2),
                    "pass {pass}: {draped:?}"
                );
            }
        }
        assert!(!is_drawn(&app, &scene, PARENT));
    }

    /// A clamp-to-ground layer: a zoom-out selects the root, which loads but
    /// is not built yet. The built z1 scenes stay the drape until it is.
    #[test]
    fn it_should_keep_draping_the_built_scenes_while_the_root_is_built() {
        let (mut app, scene) = clamp_to_ground_scene();
        set_pending(&mut app, &scene, ROOT, true);
        traverse(&mut app, &scene);
        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        app.world_mut().resource_mut::<Globe>().max_sse = max_sse as f32;
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, PARENT));

        app.world_mut().resource_mut::<Globe>().max_sse = f32::MAX;
        set_pending(&mut app, &scene, ROOT, false);
        traverse(&mut app, &scene);
        assert!(rendered_tile(&app, &scene, ROOT).is_some_and(|t| t.feature_ids.is_none()));

        assert_eq!(draped(&app, &scene, PARENT), vec![PARENT]);
    }

    /// A zoom-out selects `PARENT` while it loads, over tiles drawn under
    /// `DRAWN_CHILD`, which the source has no data for; then `PARENT` fails
    /// for good. The tiles under it stay drawn: the selected tile failed.
    #[test]
    fn it_should_keep_the_drawn_tiles_under_a_failed_tile_above_a_tile_without_data() {
        let (mut app, scene) = setup();
        traversal_config(&mut app, &scene).max_zoom = 3;
        settle(&mut app, &scene);
        let under: Vec<Coords> = children_of(DRAWN_CHILD)
            .into_iter()
            .filter(|c| is_drawn(&app, &scene, *c))
            .collect();
        assert!(!under.is_empty());
        set_absent(&mut app, &scene, DRAWN_CHILD);

        set_pending(&mut app, &scene, PARENT, true);
        let max_sse = (tile(&app, &scene, ROOT).sse + tile(&app, &scene, PARENT).sse) / 2.;
        set_max_sse(&mut app, &scene, max_sse);
        settle(&mut app, &scene);
        assert!(under.iter().all(|c| is_drawn(&app, &scene, *c)));

        set_pending(&mut app, &scene, PARENT, false);
        set_failed(&mut app, &scene, PARENT);
        settle(&mut app, &scene);
        assert!(under.iter().all(|c| is_drawn(&app, &scene, *c)));
        assert!(!is_drawn(&app, &scene, PARENT));
    }

    /// On a zoom-in, the drawn tile stays when its children in view failed.
    #[test]
    fn it_should_keep_the_drawn_tile_when_its_children_in_view_failed() {
        let (mut app, scene) = narrow_scene(2);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));

        for coords in [(4, 2, 3), (5, 2, 3), IN_VIEW, OUT_OF_VIEW] {
            set_failed(&mut app, &scene, coords);
        }
        traversal_config(&mut app, &scene).max_zoom = 3;
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
        assert!(is_drawn(&app, &scene, OTHER_IN_VIEW));
    }

    /// The error wants tiles past `max_zoom`: the tile at `max_zoom` is the
    /// finest data, so it is requested and drawn.
    #[test]
    fn it_should_request_the_max_zoom_tile_when_the_error_wants_finer() {
        let (mut app, scene) = setup();
        set_pending(&mut app, &scene, DRAWN_CHILD, true);
        settle(&mut app, &scene);
        assert!(requested(&mut app, &scene).contains(&DRAWN_CHILD));

        set_pending(&mut app, &scene, DRAWN_CHILD, false);
        settle(&mut app, &scene);
        assert!(is_drawn(&app, &scene, DRAWN_CHILD));
    }

    /// The tiles load nearest first whatever their error, clamp-to-ground
    /// layers included.
    #[test]
    fn it_should_load_the_tiles_nearest_first() {
        for has_clamp_to_ground in [false, true] {
            let (mut app, scene) = narrow_scene(3);
            traversal_config(&mut app, &scene).has_clamp_to_ground = has_clamp_to_ground;
            traverse(&mut app, &scene);

            let world = app.world_mut();
            let mut orders: Vec<(f64, OrderByDistance)> = world
                .query::<(&RenderedTile, &OrderByDistance)>()
                .iter(world)
                .map(|(rendered, order)| {
                    let qt = world.get::<VectorTileQuadtree>(scene.quadtree).unwrap();
                    (
                        qt.qt
                            .get(rendered.tile_handle)
                            .unwrap()
                            .distance_from_camera,
                        order.clone(),
                    )
                })
                .collect();
            assert!(orders.len() > 1);
            orders.sort_by(|(_, a), (_, b)| a.cmp(b));
            assert!(orders.is_sorted_by(|(a, _), (b, _)| a <= b));
        }
    }

    /// A clamp-to-ground layer backs the drape of terrain tiles outside the
    /// frustum too.
    #[test]
    fn it_should_bump_the_drape_revision_only_for_a_draped_layer() {
        for draped in [false, true] {
            let (mut app, scene) = setup();
            traversal_config(&mut app, &scene).has_clamp_to_ground = draped;
            settle(&mut app, &scene);
            let revision = app.world().resource::<VectorResolveRevision>().0;
            assert_eq!(revision != 0, draped, "draped: {draped}");
        }
    }

    #[test]
    fn it_should_draw_a_texturized_tile_outside_the_frustum() {
        let (mut app, scene) = narrow_scene(3);
        traversal_config(&mut app, &scene).has_clamp_to_ground = true;
        settle(&mut app, &scene);

        let world = app.world_mut();
        let drawn: Vec<Coords> = world
            .query::<&RenderedTile>()
            .iter(world)
            .map(|tile| {
                let qt = world.get::<VectorTileQuadtree>(scene.quadtree).unwrap();
                let coords = qt.qt.get(tile.tile_handle).unwrap().coords;
                (coords.x, coords.y, coords.z)
            })
            .collect();
        assert!(drawn.into_iter().any(|coords| {
            is_drawn(&app, &scene, coords) && is_only_outside_the_frustum(&app, &scene, coords)
        }));
    }
}

/// The per-frame cache passes cost what is in view, not what the retention
/// pool holds.
#[cfg(test)]
mod pool_cost_tests {
    use super::keep_drawn_descendants_tests::{MockSource, Scene, look_with_fov, setup, traverse};
    use super::*;
    use bevy_app::{App, Update};

    /// Tiles of a past view in the retention pool.
    const POOLED: usize = 2000;
    /// Every tile the scene's traversal can reach: z0 to z2.
    const SCENE_TILES: usize = 1 + 4 + 16;

    /// The traversal scene under a memory budget it never exceeds, with
    /// [`POOLED`] tiles far from the view pooled as `clear_caches` leaves them:
    /// rendered, still requested, deactivated, last visited two passes ago or
    /// earlier.
    fn scene_with_a_large_pool() -> (App, Scene, Vec<Entity>) {
        let (mut app, scene) = setup();
        app.init_resource::<LayerStore>();
        app.insert_resource(MemoryLedger {
            budget_bytes: Some(u64::MAX),
            ..Default::default()
        });
        app.world_mut().spawn(LayerResources {
            layer_id: "test".to_string(),
            source: scene.source,
            quadtree: scene.quadtree,
            tile_cache_manager: scene.tile_cache_manager,
        });
        app.add_systems(
            Update,
            (clear_caches, enforce_memory_budget)
                .chain()
                .after(update_tiles),
        );
        // Passes 1 and 2, so a tile visited at frame 0 is past the one-frame
        // revisit grace.
        traverse(&mut app, &scene);
        traverse(&mut app, &scene);

        let mut pooled = Vec::with_capacity(POOLED);
        for i in 0..POOLED {
            // z10 tiles west of lng -157°: behind the horizon, below the
            // scene's max zoom.
            let coords = (i % 64, 512 + i / 64, 10);
            let handle = app
                .world_mut()
                .get_mut::<VectorTileQuadtree>(scene.quadtree)
                .unwrap()
                .qt
                .initialize_leaf(coords, &|(x, y, z)| {
                    VectorTile::new(TileXYZ { x, y, z }, 0., 0.)
                })
                .unwrap();
            let cost = TileCost { cpu: 0, gpu_est: 1 };
            let entity = app
                .world_mut()
                .spawn((
                    RenderedTile {
                        tile_handle: handle,
                        feature_ids: None,
                    },
                    OrderByDistance {
                        sse: 0.,
                        distance: 0.,
                    },
                    cost,
                ))
                .id();
            let mut tc = app
                .world_mut()
                .get_mut::<TileCacheManager>(scene.tile_cache_manager)
                .unwrap();
            tc.rendered_tile_caches.insert(handle, entity);
            tc.requested_tile_caches.insert(handle, Entity::PLACEHOLDER);
            tc.retained.insert(
                handle,
                RetainedEntry {
                    retained_at: 0,
                    cost,
                },
            );
            pooled.push(entity);
        }
        (app, scene, pooled)
    }

    fn mock<'a>(app: &'a mut App, scene: &Scene) -> &'a mut MockSource {
        app.world_mut()
            .get_mut::<TileSource>(scene.source)
            .unwrap()
            .into_inner()
            .0
            .as_any_mut()
            .downcast_mut::<MockSource>()
            .unwrap()
    }

    fn tile_cache_manager<'a>(app: &'a App, scene: &Scene) -> &'a TileCacheManager {
        app.world()
            .get::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap()
    }

    fn reset_examined(app: &mut App, scene: &Scene) {
        app.world_mut()
            .get_mut::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap()
            .examined = Default::default();
    }

    #[test]
    fn cache_passes_examine_the_tiles_in_view_and_the_changed_pool_entries_only() {
        let (mut app, scene, pooled) = scene_with_a_large_pool();
        // The first purge sees every pooled cost as new.
        for _ in 0..3 {
            traverse(&mut app, &scene);
        }

        reset_examined(&mut app, &scene);
        traverse(&mut app, &scene);
        let tc = tile_cache_manager(&app, &scene);
        assert_eq!(tc.retained.len(), POOLED, "precondition: the pool stays");
        assert!(
            (1..=SCENE_TILES).contains(&tc.examined.clear_caches),
            "clear_caches examined {} tiles with {SCENE_TILES} in the scene",
            tc.examined.clear_caches
        );
        assert_eq!(
            tc.examined.purge, 0,
            "the purge examined pool entries whose cost did not change"
        );

        // A pooled tile's cost changes (a JS report): its entry is the only one
        // the purge examines, and it takes the new cost.
        app.world_mut().entity_mut(pooled[7]).insert(TileCost {
            cpu: 0,
            gpu_est: 300,
        });
        reset_examined(&mut app, &scene);
        traverse(&mut app, &scene);
        let tc = tile_cache_manager(&app, &scene);
        assert_eq!(tc.examined.purge, 1);
        let handle = app
            .world()
            .get::<RenderedTile>(pooled[7])
            .unwrap()
            .tile_handle;
        assert_eq!(tc.retained[&handle].cost.gpu_est, 300);
    }

    /// A pooled tile the traversal reaches again leaves the pool in that pass:
    /// it is in view, so eviction must not take it.
    #[test]
    fn a_pooled_tile_in_view_leaves_the_pool_when_the_traversal_reaches_it() {
        let (mut app, scene, _) = scene_with_a_large_pool();
        let tc = tile_cache_manager(&app, &scene);
        let qt = app
            .world()
            .get::<VectorTileQuadtree>(scene.quadtree)
            .unwrap();
        let (handle, entity) = tc
            .rendered_tile_caches
            .iter()
            .map(|(handle, entity)| (*handle, *entity))
            .find(|(handle, _)| qt.qt.get(*handle).unwrap().visited_at == tc.last_rendered_frame)
            .expect("precondition: the traversal draws a tile");
        app.world_mut()
            .get_mut::<TileCacheManager>(scene.tile_cache_manager)
            .unwrap()
            .retained
            .insert(
                handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost::default(),
                },
            );

        traverse(&mut app, &scene);

        let tc = tile_cache_manager(&app, &scene);
        assert!(!tc.retained.contains_key(&handle));
        assert_eq!(tc.retained.len(), POOLED);
        assert_eq!(tc.rendered_tile_caches.get(&handle), Some(&entity));
    }

    /// A tile the traversal requested but never drew drops its node and its
    /// request once the view leaves it, with or without a budget: otherwise
    /// its requester, fetch and reservation would stay.
    #[test]
    fn a_requested_tile_the_view_leaves_drops_its_node() {
        for budget in [Some(u64::MAX), None] {
            let (mut app, scene) = setup();
            app.init_resource::<LayerStore>();
            app.insert_resource(MemoryLedger {
                budget_bytes: budget,
                ..Default::default()
            });
            app.world_mut().spawn(LayerResources {
                layer_id: "test".to_string(),
                source: scene.source,
                quadtree: scene.quadtree,
                tile_cache_manager: scene.tile_cache_manager,
            });
            app.add_systems(Update, clear_caches.after(update_tiles));
            // Nothing loads: every selected tile stays requested.
            mock(&mut app, &scene).loaded = Some(Default::default());
            traverse(&mut app, &scene);
            let in_view = (2, 1, 2);
            let handle = app
                .world()
                .get::<VectorTileQuadtree>(scene.quadtree)
                .unwrap()
                .qt
                .leaf(in_view)
                .unwrap()
                .handle();
            assert!(
                tile_cache_manager(&app, &scene)
                    .requested_tile_caches
                    .contains_key(&handle),
                "precondition: the tile in view is requested"
            );

            // The view turns to the other side of the globe.
            look_with_fov(&mut app, &scene, 180., 90.);
            for _ in 0..3 {
                traverse(&mut app, &scene);
            }

            let tc = tile_cache_manager(&app, &scene);
            assert!(
                !tc.requested_tile_caches.contains_key(&handle),
                "{budget:?}"
            );
            // Its request is cancelled with its node (the traversal seeds a
            // fresh node when it subdivides the parent, so the node itself is
            // not checked).
            assert!(
                mock(&mut app, &scene).cancelled.contains(&in_view),
                "{budget:?}"
            );
        }
    }
}
