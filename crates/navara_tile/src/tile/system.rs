use bevy_ecs::prelude::*;
use bevy_ecs::system::SystemParam;
use navara_buffer_store::{BufferStore, Handle};
use navara_component::{Deleted, Order, OrderByDistance, Priority, Rendered};
use navara_core::{
    Aabb, ElevationDecoder, PoleSides, TileXYZ, TilingScheme, WGS84_64, vec3_to_xyz,
};
use navara_data_requester::{DataManager, DataRequester, DataRequesterStatus};
use navara_fog::{DynamicSse, Fog};
use navara_frame::FrameManager;
use navara_geometry::{
    TileUvTransform, add_pole_extension, add_skirt_separate, calculate_skirt_height,
    make_wgs84_down_dir_fn, tile_triangles_flat, uv_transform,
};
use navara_material::{ElevationHeatmapLayerData, RasterTileInternalMaterial};
use navara_math::{FloatType, Transform};
use navara_memory::{
    CostHints, GPU_GEOMETRY_RESIDENCY_FACTOR, MemoryLedger, ReserveEstimates, ReserveKey,
    RetainedEntry, TileCost, UndrawnGpuCost,
};

use navara_mesh::{CachedMeshHandle, Mesh, MeshBundle, ObjectBundle};
use navara_occluder::ellipsoidal_occluder::EllipsoidalOccluder;
use navara_quadtree::decode_quadleaf_handle;

use navara_camera::{CameraFrustum, CameraMarker};
use navara_tile_component::{
    ChangedTileTerrainDataRequesterQuery, ChangedTileTextureFragmentQuery, MeshBounds,
    TerrainExaggeration, TerrainInformation, TerrainInformationQuadtree, TerrainTile,
    TerrainTileGpuCost, TerrainTileQuadtree, Tile, TileHandle, TileMeshMarker,
    TileTerrainDataRequesterQuery, TileTextureFragmentMarker, TileTextureFragmentQuery,
    UpsampleAncestors,
};
use navara_window::Window;
use navara_worker::{
    WorkerTaskCompleted, WorkerTaskFailedEvent, WorkerTaskMarker, WorkerTaskResultConsumed,
    construct_terrain_mesh::{
        ConstructTerrainMeshMarker, ConstructTerrainMeshParameters, ConstructTerrainMeshResult,
        ConstructTerrainMeshWorkerTaskBundle,
    },
    upsample_terrain_mesh::{
        UpsampleTerrainMeshMarker, UpsampleTerrainMeshParameters, UpsampleTerrainMeshResult,
        UpsampleTerrainMeshWorkerTaskBundle,
    },
};

use crate::texture_fragment::request_hillshade_data_requester;

use super::{
    event::MeshPreparedEvent,
    render::{RemeshPending, RenderedTile},
    tile_cache_manager::TileCacheManager,
    traverse::{
        TraversalResult, activate_selected_subtree, prepare_tile_resource,
        prepare_upsamplable_terrain_data, show_tile_over_descendants, spawn_tile_entity,
        traverse_terrain,
    },
    undrawn_drape::{TerrainCosts, WasShown, delete_terrain_mesh},
};

use navara_layer::{
    DeleteRasterTileLayerMarker, DeleteTerrainLayerMarker, LayerDescStore, TerrainLayer,
    TilesLayer, UpdateRasterTileLayerMarker, UpdateTerrainLayerMarker,
};

/// System parameter that groups BufferStore and DataManager to reduce parameter count
#[derive(SystemParam)]
pub struct DataResources<'w> {
    pub buf: ResMut<'w, BufferStore>,
    pub data_manager: ResMut<'w, DataManager>,
}

/// What `transfer_mesh` needs to replace a rendered tile's geometry in place
/// (an upsampled mesh giving way to its real DEM): the live tile meshes and
/// the memory-ledger inputs that re-cost the swapped geometry.
#[derive(SystemParam)]
#[allow(clippy::type_complexity)]
pub struct TerrainMeshSwap<'w, 's> {
    pub meshes: Query<
        'w,
        's,
        (
            &'static mut Mesh,
            &'static mut Transform,
            Option<&'static TerrainTileGpuCost>,
            Option<&'static UndrawnGpuCost>,
        ),
        (With<TileMeshMarker>, Without<Deleted>),
    >,
    pub ledger: Res<'w, MemoryLedger>,
    pub estimates: ResMut<'w, ReserveEstimates>,
    pub events: ResMut<'w, navara_event_store::EventStore>,
    /// Live worker tasks, to notice a task that failed and was torn down by
    /// the worker plugin while a tile still references it.
    pub tasks: Query<'w, 's, (), With<WorkerTaskMarker>>,
}

/// The rendered tiles a `transfer_mesh` run has something to do for: newly
/// selected, flagged `RemeshPending`, or holding a mesh task whose result
/// landed or that failed. Every other tile waits on its task, so a run's cost
/// follows these rather than the tiles waiting for a mesh.
#[derive(SystemParam)]
#[allow(clippy::type_complexity)]
pub struct TerrainMeshVisits<'w, 's> {
    tiles: ParamSet<
        'w,
        's,
        (
            Query<'w, 's, Entity, Added<RenderedTile>>,
            Query<
                'w,
                's,
                (
                    &'static mut RenderedTile,
                    &'static OrderByDistance,
                    Has<RemeshPending>,
                ),
            >,
        ),
    >,
    remesh_pending: Query<'w, 's, Entity, With<RemeshPending>>,
    constructs: Query<
        'w,
        's,
        (
            &'static ConstructTerrainMeshResult,
            &'static ConstructTerrainMeshParameters,
        ),
        Without<Deleted>,
    >,
    upsamples: Query<
        'w,
        's,
        (
            &'static UpsampleTerrainMeshResult,
            &'static UpsampleTerrainMeshParameters,
        ),
        Without<Deleted>,
    >,
    #[cfg(test)]
    waiting: Query<'w, 's, Entity, (With<RenderedTile>, Without<Rendered>)>,
}

impl TerrainMeshVisits<'_, '_> {
    /// The tiles to visit, nearest first by `OrderByDistance`, equal
    /// distances in entity order. A tile whose ancestor lands its mesh
    /// earlier in the run can be upsampled from it.
    fn in_visit_order(&mut self, tc: &TileCacheManager) -> Vec<Entity> {
        let landed_or_failed = self
            .constructs
            .iter()
            .map(|(_, task)| task.tile_handle)
            .chain(self.upsamples.iter().map(|(_, task)| task.tile_handle))
            .chain(tc.failed_mesh_tasks.iter().map(|&(handle, _)| handle));
        let mut visits: Vec<Entity> = landed_or_failed
            .filter_map(|handle| tc.rendered_tile_caches.get(&handle))
            .map(|cache| cache.rendered_tile_entity)
            .chain(self.remesh_pending.iter())
            .chain(self.tiles.p0().iter())
            .collect();
        #[cfg(test)]
        if tc.examine_every_waiting_tile {
            visits.extend(self.waiting.iter());
        }
        visits.sort_unstable();
        visits.dedup();

        let tiles = self.tiles.p1();
        let mut ordered: Vec<(OrderByDistance, Entity)> = visits
            .into_iter()
            .map(|e| {
                let (_, order, _) = tiles.get(e).expect("a visited tile is a rendered tile");
                (order.clone(), e)
            })
            .collect();
        ordered.sort_unstable();
        ordered.into_iter().map(|(_, e)| e).collect()
    }
}

/// Ensures the quadtree roots exist for the current tiling scheme. A newly added
/// TerrainLayer dictates the scheme (its source's scheme); on terrain delete
/// `sync_terrain_layer_changes` restores the default `Globe.tiling_scheme` and
/// drains the tiling, which this system then re-seeds. The seed loop is a cheap
/// no-op once the roots for the current scheme are present.
pub fn init_globe_tiling(
    mut commands: Commands,
    terrain_layer: Query<&navara_layer::TerrainLayer, Added<navara_layer::TerrainLayer>>,
    mut globe: ResMut<navara_globe::Globe>,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut buf: ResMut<BufferStore>,
    source_store: Res<navara_source::SourceStore>,
    mut raster_revision: ResMut<crate::raster::RasterResolveRevision>,
) {
    if let Some(layer) = terrain_layer.iter().next() {
        // A source-less (ellipsoid) terrain keeps the current globe scheme.
        let scheme = layer
            .source_id
            .as_deref()
            .and_then(|id| source_store.get(id))
            .map(|source| source.tiling_scheme());

        if let Some(scheme) = scheme
            && scheme != globe.tiling_scheme
        {
            // The new terrain source uses a different tiling scheme (e.g. geographic
            // quantized-mesh vs WebMercator raster-dem). Each quadtree tile bakes its
            // extent from the scheme at creation, so a scheme change requires
            // rebuilding the tiling: drop every tile (freeing its buffers) and
            // re-seed the roots below for the new scheme. Rendered-tile entities and
            // caches were already cleared by `sync_terrain_layer_changes`, which runs
            // earlier this frame on the same `Added<TerrainLayer>`.
            for mut tile in qt.qt.drain() {
                tile.destroy(&mut commands, &mut buf);
            }
            globe.tiling_scheme = scheme;
            // The scheme gates whether raster layers drape via baked slots
            // (`snapshot_raster_bake_inputs` snapshots nothing on non-Geographic
            // globes): without a bump, a snapshot built under the old scheme
            // would go stale and every raster/elevation heatmap layer would resolve empty
            // (fully transparent) until some unrelated bump. Runs before the
            // snapshot system, so this is captured the same frame.
            raster_revision.bump();
        }
    }

    for root in globe.tiling_scheme.root_tiles() {
        let coords = (root.x, root.y, root.z);
        if qt.qt.leaf(coords).is_none() {
            let scheme = globe.tiling_scheme.clone();
            qt.qt.initialize_leaf(coords, &|(x, y, z)| {
                TerrainTile::new_with_scheme(TileXYZ { x, y, z }, 0., 0., scheme.clone())
            });
        }
    }
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn update_terrain(
    mut commands: Commands,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut tc: ResMut<TileCacheManager>,
    mut data_resources: DataResources,
    frame: Res<FrameManager>,
    window: Res<Window>,
    // Bundled to stay within Bevy's per-system parameter limit.
    globe: (
        Res<navara_globe::Globe>,
        Res<navara_memory::SsePressure>,
        Res<TerrainExaggeration>,
    ),
    source_store: Res<navara_source::SourceStore>,
    mut tiles_set: ParamSet<(Query<(&TilesLayer, &Order)>, Query<(), Changed<TilesLayer>>)>,
    mut terrain_layer_set: ParamSet<(Query<&TerrainLayer>, Query<(), Added<TerrainLayer>>)>,
    mut camera_set: ParamSet<(
        Query<(Ref<Transform>, Ref<CameraFrustum>), With<CameraMarker>>,
        Query<(Ref<Fog>, Ref<DynamicSse>)>,
    )>,
    changed_texture_fragment: ChangedTileTextureFragmentQuery,
    mut data_requesters_set: ParamSet<(
        Query<&DataRequester>,
        Query<
            &DataRequester,
            (
                With<TileTextureFragmentMarker>,
                Or<(Added<DataRequester>, Changed<DataRequester>)>,
            ),
        >,
    )>,
    mut terrain_data_requester_set: ParamSet<(
        TileTerrainDataRequesterQuery,
        ChangedTileTerrainDataRequesterQuery,
    )>,
    occluder: Query<Ref<EllipsoidalOccluder>>,
    mut meshes_set: ParamSet<(
        // All meshes
        Query<&mut Mesh, (With<TileMeshMarker>, Without<Deleted>)>,
        // All changed meshes
        Query<
            &Mesh,
            (
                Or<(Added<Mesh>, Changed<Mesh>)>,
                With<TileMeshMarker>,
                Without<Deleted>,
            ),
        >,
    )>,
) {
    let is_texture_fragment_changed = !changed_texture_fragment.is_empty();
    let is_data_requester_changed = !terrain_data_requester_set.p1().is_empty();
    let is_texture_data_requester_changed = !data_requesters_set.p1().is_empty();
    let is_mesh_changed = !meshes_set.p1().is_empty();
    let is_tile_layer_added = !tiles_set.p1().is_empty();
    let is_terrain_layer_added = !terrain_layer_set.p1().is_empty();

    let mut meshes = meshes_set.p0();
    let terrain_data_requester = terrain_data_requester_set.p0();
    let data_requesters = data_requesters_set.p0();

    // TODO: Think how to support multiple terrain layer.(Is it possible?)
    let terrain_layer = terrain_layer_set.p0();
    let terrain_layer = terrain_layer.iter().next();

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
    let (globe, pressure, exaggeration) = globe;
    let camera = camera_set.p0();
    let (camera, frustum) = camera.single().unwrap();

    // Since TilesLayer is added asynchronously, we need to check if it's changed at last frame by ourself.
    let tiles = &tiles_set.p0();
    let tiles_len = tiles.iter().len();
    let is_layers_len_changed = tiles_len != tc.prev_layers_len;
    // A terrain layer teardown (`sync_terrain_layer_changes`) sets this so
    // terrain re-traverses even with a static camera and re-meshes the tiles back
    // to the flat ellipsoid once the `TerrainLayer` is gone. Consume it here.
    // A tile waiting to fetch its own DEM asks for one traversal at its due time.
    let is_forced = tc.force_update || tc.retraverse_at.is_some_and(|at| frame.updated_at() >= at);
    tc.force_update = false;

    let needs_update = is_texture_fragment_changed
        || is_data_requester_changed
        || is_texture_data_requester_changed
        || is_mesh_changed
        || tc.is_updated_in_this_frame
        || camera.is_added()
        || camera.is_changed()
        || frustum.is_changed()
        || occluder.is_changed()
        || is_tile_layer_added
        || is_terrain_layer_added
        || is_layers_len_changed
        || is_forced
        || is_fog_changed
        || pressure.is_changed()
        || exaggeration.is_changed();
    if !needs_update {
        return;
    }

    tc.is_updated_in_this_frame = true;
    tc.retraverse_at = None;
    tc.begin_traversal(frame.rendered_frame());
    tc.min_zoom_descent.refill();
    tc.prev_layers_len = tiles_len;

    // Memory-pressure LOD degrade, weighted by distance relative to the
    // camera's height above the ellipsoid.
    let camera_pos = camera.transform_point(navara_math::Vec3::ZERO);
    let camera_height = WGS84_64.xyz_to_lle(vec3_to_xyz(camera_pos)).height.val();
    let degrade = navara_memory::SseDegrade::new(
        pressure.multiplier,
        camera_height,
        pressure.min,
        pressure.max,
    );
    let dynamic_sse = dynamic_sse
        .term(camera_pos, camera.forward(), camera_height)
        .for_max_sse(globe.max_sse as f64);

    let root_coords: Vec<TileXYZ> = globe.tiling_scheme.root_tiles();

    // Sort the layer list once per run; the traversal touches every visited tile.
    let sorted_layers: Vec<_> = tiles.iter().sort::<&Order>().collect();

    let is_over_min_z = if !sorted_layers.is_empty() {
        sorted_layers
            .iter()
            .filter_map(|(t, _)| t.source_id.as_deref().and_then(|id| source_store.get(id)))
            .any(|s| s.is_over_min_zoom(0))
    } else {
        true
    };

    for root in &root_coords {
        let coords = (root.x, root.y, root.z);
        let Some(root_handle) = qt.qt.leaf(coords).map(|n| n.handle()) else {
            continue;
        };

        let is_texture_ready = qt.qt.get_mut(root_handle).unwrap().is_hillshade_ready(
            &data_requesters,
            &sorted_layers,
            &source_store,
        );

        let traversal_result = traverse_terrain(
            &mut commands,
            &sorted_layers,
            &terrain_layer,
            &source_store,
            root_handle,
            &mut tc,
            &mut qt,
            &mut data_resources.buf,
            &mut data_resources.data_manager,
            &frame,
            &camera,
            &frustum,
            &data_requesters,
            &terrain_data_requester,
            &window,
            &WGS84_64,
            &occluder,
            &exaggeration,
            &mut meshes,
            &fog,
            dynamic_sse,
            globe.max_sse as f64,
            degrade,
            false,
            false,
            is_texture_ready.then_some(root_handle),
            None,
            UpsampleAncestors::default(),
            0,
            !(pressure.load_gate_closed || pressure.prefetch_gate_closed),
        );

        match traversal_result {
            // The root owns every deferred swap in its tree (see
            // `activate_selected_subtree`), whether or not it renders itself.
            TraversalResult::ChildrenMeshesPrepared => {
                activate_selected_subtree(&qt, &tc, &mut meshes, root_handle, true);
            }
            // Skip rendering root tile if below minimum zoom, but allow traversal above.
            // With the min zoom descent budget spent, a root may be the leaf.
            _ if !is_over_min_z && !tc.min_zoom_descent.is_spent() => {}
            TraversalResult::TileRendered => {
                spawn_tile_entity(
                    &mut commands,
                    &mut tc,
                    &frame,
                    qt.qt.get_mut(root_handle).unwrap(),
                    root_handle,
                    None,
                    None,
                    false,
                );
                if tc.is_rendered_tile_prepared(&root_handle) {
                    show_tile_over_descendants(&qt, &tc, &mut meshes, root_handle);
                }
            }
            TraversalResult::NotFound => {
                prepare_tile_resource(
                    &mut commands,
                    &mut qt,
                    &mut data_resources.buf,
                    &mut data_resources.data_manager,
                    &terrain_layer,
                    root_handle,
                    &mut tc,
                    &sorted_layers,
                    &source_store,
                    &data_requesters,
                    &terrain_data_requester,
                    Priority::Extreme,
                );
                let tile = qt.qt.get_mut(root_handle).unwrap();
                request_hillshade_data_requester(
                    &mut commands,
                    tile,
                    &sorted_layers,
                    &source_store,
                    root_handle,
                    &data_requesters,
                    Priority::High,
                    &mut data_resources.buf,
                    &mut data_resources.data_manager,
                );
            }
            _ => {}
        }
    }
}

fn attach_rendered(commands: &mut Commands, e: Entity) {
    commands.entity(e).insert(Rendered);
}

/// Flags a `Rendered` tile for re-meshing when its own DEM lands while it
/// still shows an upsampled mesh (or has no mesh yet): the deferred fetch of
/// upsample-first resolving. Runs right before `transfer_mesh`, which only
/// revisits `Rendered` tiles carrying [`RemeshPending`].
pub fn mark_landed_dem_for_remesh(
    mut commands: Commands,
    mut tc: ResMut<TileCacheManager>,
    qt: Res<TerrainTileQuadtree>,
    landed: ChangedTileTerrainDataRequesterQuery,
) {
    for (marker, requester) in &landed {
        if !requester.is_succeeded() {
            continue;
        }
        let Some(tile) = qt.qt.get(marker.0) else {
            continue;
        };
        if !(tile.upsampled || tile.cached_mesh_handle.is_none()) {
            continue;
        }
        let Some(cache) = tc.rendered_tile_caches.get(&marker.0) else {
            continue;
        };
        commands
            .entity(cache.rendered_tile_entity)
            .try_insert(RemeshPending);
        tc.is_updated_in_this_frame = true;
    }
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn transfer_mesh(
    mut commands: Commands,
    mut buf: ResMut<BufferStore>,
    mut tc: ResMut<TileCacheManager>,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut terrain_qt: ResMut<TerrainInformationQuadtree>,
    mut visits: TerrainMeshVisits,
    data_requesters: Query<&DataRequester>,
    terrain_data_requester: TileTerrainDataRequesterQuery,
    tile_layers: Query<(&TilesLayer, &Order)>,
    terrain_layer: Query<&TerrainLayer>,
    globe: Res<navara_globe::Globe>,
    source_store: Res<navara_source::SourceStore>,
    mut swap: TerrainMeshSwap,
) {
    if !tc.is_updated_in_this_frame {
        return;
    }
    let visit_order = visits.in_visit_order(&tc);
    let terrain_mesh_constructors = &visits.constructs;
    let terrain_mesh_upsamplers = &visits.upsamples;
    let mut rendered_tiles = visits.tiles.p1();

    // TODO: Support mutiple terrain layers
    let terrain_layer = terrain_layer.iter().next();
    // The terrain's fetch/geometry config (tile size, tiling scheme, zoom range)
    // is read live from the referenced source.
    let terrain_source = terrain_layer
        .and_then(|l| l.source_id.as_deref())
        .and_then(|id| source_store.get(id));

    let tile_size = terrain_source.map(|s| s.tile_size());

    // Sort the layer list once per run; the loop below runs per rendered tile.
    let sorted_layers: Vec<_> = tile_layers.iter().sort::<&Order>().collect();

    for &rendered_tile_id in &visit_order {
        let (mut rendered_tile, order, remesh_pending) = rendered_tiles
            .get_mut(rendered_tile_id)
            .expect("a visited tile is a rendered tile");
        #[cfg(test)]
        {
            tc.examined.transfer_mesh += 1;
        }
        // A task that failed was despawned by the worker plugin; drop the
        // dangling reference so the tile can move on. A lost re-mesh keeps
        // the upsampled mesh on screen rather than respawning the task every
        // run, and so does a lost upsample on a tile that already shows a
        // mesh. A lost upsample makes the tile fetch its own DEM instead (see
        // `TerrainTile::upsample_failed`); in the overscale band there is no
        // DEM to fetch, so it retries.
        if rendered_tile
            .terrain_mesh_constructor
            .is_some_and(|e| !swap.tasks.contains(e))
        {
            rendered_tile.terrain_mesh_constructor = None;
            if remesh_pending {
                continue;
            }
        }
        if rendered_tile
            .terrain_mesh_upsampler
            .is_some_and(|e| !swap.tasks.contains(e))
        {
            rendered_tile.terrain_mesh_upsampler = None;
            if let Some(t) = qt.qt.get_mut(rendered_tile.tile_handle)
                && !terrain_source.is_some_and(|s| s.should_overscale(t.coords.z))
            {
                t.upsample_failed = true;
            }
            tc.is_updated_in_this_frame = true;
            if tc
                .rendered_tile_caches
                .get(&rendered_tile.tile_handle)
                .is_some_and(|c| c.mesh_entity.is_some())
            {
                continue;
            }
        }
        let tile = qt.qt.get(rendered_tile.tile_handle).unwrap();

        let terrain_req = match tile.terrain_data.as_ref() {
            Some(t) => t
                .data_requester_entity_id()
                .and_then(|e| terrain_data_requester.get(e).map_or(None, |v| Some(v.1))),
            None => None,
        };
        let dem_ready = terrain_req.as_ref().is_some_and(|r| r.is_succeeded());

        // A pending re-mesh only needs a visit to spawn its task and to pick
        // up the result; the in-flight frames are skipped. A landed DEM is
        // the exception: it supersedes an upsample still in flight (see the
        // construct path below).
        let needs_update = rendered_tile.is_added()
            || (remesh_pending
                && rendered_tile.terrain_mesh_constructor.is_none()
                && (rendered_tile.terrain_mesh_upsampler.is_none() || dem_ready))
            || rendered_tile
                .terrain_mesh_constructor
                .is_some_and(|c| terrain_mesh_constructors.contains(c))
            || rendered_tile
                .terrain_mesh_upsampler
                .is_some_and(|c| terrain_mesh_upsamplers.contains(c));
        if !needs_update {
            continue;
        }
        let tile_aabb = tile.mesh_bounds(tile.min_height, tile.max_height).aabb;
        let is_root = tile.is_root();
        let render_order = if is_root { -1 } else { 0 };

        let ready_parent_tile = tc
            .rendered_tile_caches
            .get(&rendered_tile.tile_handle)
            .and_then(|t| t.ready_parent_tile_handle);

        if terrain_qt.qt.get(rendered_tile.tile_handle).is_none() {
            terrain_qt
                .qt
                .initialize_leaf((tile.coords.x, tile.coords.y, tile.coords.z), &|_coords| {
                    TerrainInformation::new()
                });
        }

        let extent = tile.extent;

        let should_render_terrain = terrain_layer.is_some();
        let is_ellipsoid_terrain = terrain_layer
            .map(|l| matches!(l.terrain_type, navara_layer::TerrainDataType::Ellipsoid))
            .unwrap_or(false);
        let is_quantized_mesh = terrain_layer
            .map(|l| matches!(l.terrain_type, navara_layer::TerrainDataType::QuantizedMesh))
            .unwrap_or(false);
        // Which ancestors hold real data (see `UpsampleAncestors::real`).
        let resamples_dem = terrain_layer
            .is_some_and(|l| matches!(l.terrain_type, navara_layer::TerrainDataType::RasterDEM));
        let dem_landed =
            |t: &TerrainTile| resamples_dem && t.is_terrain_ready(&terrain_data_requester);
        let qm_geographic = terrain_source.is_some_and(|s| s.tiling_scheme().is_geographic());
        let qm_tms = terrain_source.is_some_and(|s| s.tiling_scheme().tms());

        let tile_layers_len = crate::raster::slotted_layers(&sorted_layers).count();
        let mut shows = Vec::with_capacity(tile_layers_len);
        let mut opacities = Vec::with_capacity(tile_layers_len);
        let mut colors = Vec::with_capacity(tile_layers_len);

        // Elevation Heatmap fields
        let mut elevation_heatmap_layers = Vec::with_capacity(tile_layers_len);

        // Hillshade fields
        let mut is_hillshades = Vec::with_capacity(tile_layers_len);
        let mut layer_uv_transforms = Vec::with_capacity(tile_layers_len);
        let mut shared_hillshade_config = None;
        let mut shared_hillshade_decoder = None;
        let mut tile_show_bounding_box = false;

        // Resolve a raster layer's DEM decoder live from its referenced source.
        let layer_decoder = |l: &TilesLayer| {
            l.source_id
                .as_deref()
                .and_then(|id| source_store.get(id))
                .and_then(dem_decoder)
        };

        for (l, _) in &sorted_layers {
            tile_show_bounding_box =
                tile_show_bounding_box || l.appearance().unwrap().show_bounding_box;
        }

        for (i, l) in crate::raster::slotted_layers(&sorted_layers) {
            // The initial material only reflects terrain-owned hillshade readiness;
            // regular raster textures are draped later in `update_mesh_material`.
            let mut should_show = false;
            if let Some(hill_entity) = tile
                .hillshade_entity_ids
                .as_ref()
                .and_then(|ids| ids.get(i))
                .and_then(|&e| e)
                && let Ok(dr) = data_requesters.get(hill_entity)
            {
                should_show = dr.is_succeeded();
            }

            let a = l.appearance().unwrap();
            shows.push(should_show);
            opacities.push(a.opacity.clamp(0., 1.));
            colors.push(a.color);

            elevation_heatmap_layers.push(elevation_heatmap_layer_data(l, layer_decoder));

            // Mark whether this layer is a hillshade
            if let Some(hillshade_config) = &l.hillshade_config {
                is_hillshades.push(true);
                // Use the first hillshade config as shared configuration
                if shared_hillshade_config.is_none() {
                    shared_hillshade_config = Some(hillshade_config);
                    shared_hillshade_decoder = layer_decoder(l);
                }
            } else {
                is_hillshades.push(false);
            }

            // Per-layer UV transform is finalized in `update_mesh_material` once each
            // layer's actual parent (LayerParent) is resolved.
            layer_uv_transforms.push(None);
        }

        // Extract shared elevation heatmap configuration (or use defaults)
        let (
            show_mesh,
            cast_shadow,
            receive_shadow,
            lit,
            terrain_show_bounding_box,
            water_mask_color,
            wave_exaggeration,
            wave_strength,
            wave_direction,
            flow_speed,
        ) = terrain_layer.and_then(|l| l.appearance.as_ref()).map_or(
            (
                true,
                false,
                false,
                None,
                false,
                None,
                1.0,
                navara_material::DEFAULT_WAVE_STRENGTH,
                0.0,
                0.0,
            ),
            |appearance| {
                (
                    appearance.show,
                    appearance.cast_shadow,
                    appearance.receive_shadow,
                    appearance.lit,
                    appearance.show_bounding_box,
                    appearance.water_mask_color,
                    appearance.wave_exaggeration,
                    appearance.wave_strength,
                    appearance.wave_direction,
                    appearance.flow_speed,
                )
            },
        );

        // The initial material carries only terrain-owned hillshade entities;
        // regular raster textures are pulled by extent in `update_mesh_material`.
        let merged_texture_fragments = tile.hillshade_entity_ids.as_ref().map(|ids| {
            crate::raster::slotted_layers(&sorted_layers)
                .map(|(i, _)| ids.get(i).copied().flatten())
                .collect()
        });

        // Reprojection is resolved per raster slot in `update_mesh_material`; the
        // initial (hillshade-only) material never reprojects.
        let layer_reproject = vec![false; shows.len()];

        let appearance = RasterTileInternalMaterial {
            show_mesh,
            shows,
            opacities,
            colors,
            texture_fragments: merged_texture_fragments,
            cast_shadow: Some(cast_shadow),
            receive_shadow: Some(receive_shadow),
            lit,
            show_bounding_box: Some(tile_show_bounding_box || terrain_show_bounding_box),
            water_mask_color,
            wave_exaggeration,
            wave_strength,
            wave_direction,
            flow_speed,

            // Elevation Heatmap fields
            elevation_heatmap_layers,

            // Hillshade fields
            is_hillshades,
            hillshade_config: shared_hillshade_config.cloned(),
            hillshade_elevation_decoder: shared_hillshade_decoder,
            layer_uv_transforms,
            layer_reproject,
            terrain_lat_range: None,
        };

        let is_terrain_failed = matches!(
            terrain_req.map(|t| &t.status),
            Some(&DataRequesterStatus::Fail)
        );

        // Same depth bound as the traversal (`TerrainTile::is_upsample_depth_bounded`):
        // lifted only where no DEM of the tile's own will ever land.
        let upsample_depth_bounded = !is_terrain_failed
            && !terrain_source.is_some_and(|s| s.should_overscale(tile.coords.z));
        // Upsample whenever the tile's own DEM has not landed (pending,
        // deferred, or failed) and an ancestor mesh — or an upsample already in
        // flight — can stand in. This is deliberately looser than
        // `TerrainTile::is_ready`: that gate decides whether a tile gets
        // selected, while here the tile is already rendering and an upsampled
        // mesh is always better than none (e.g. the result of an upsample
        // started before the tile's children were activated).
        let should_upsample_terrain = terrain_layer.is_some()
            && !dem_ready
            && !tile.upsample_failed
            && (rendered_tile.terrain_mesh_upsampler.is_some()
                || tile
                    .find_upsample_source(
                        &qt,
                        dem_landed,
                        is_quantized_mesh,
                        upsample_depth_bounded,
                    )
                    .is_some());

        if !should_render_terrain
            || is_ellipsoid_terrain
            || (terrain_source.is_some_and(|s| !s.is_over_min_zoom(tile.coords.z))
                || (!should_upsample_terrain && is_terrain_failed))
        {
            // TODO: Move these tile construction process to worker.
            let (mut triangles, rtc_translation) = tile_triangles_flat(
                WGS84_64,
                &extent,
                if is_root { 65 } else { globe.segments },
                0.,
                matches!(globe.tiling_scheme, TilingScheme::WebMercator { .. }),
            );

            // Render the skirt as well if the terrain layer is also used.
            let (skirt, skirt_exaggeration) = terrain_layer
                .and_then(|l| l.appearance.as_ref())
                .map_or((true, 1.0), |appearance| {
                    (appearance.skirt, appearance.skirt_exaggeration)
                });
            // Use terrain tile_size if available, otherwise default to 256.
            // Computed unconditionally: the polar cap closes its meridian
            // seams with a curtain of this depth even when grid skirts are
            // switched off, since those seams are cracks rather than cosmetic.
            let skirt_height = calculate_skirt_height(&WGS84_64, tile.coords.z, skirt_exaggeration);
            let flat_heights = vec![0.; triangles.vertices.len() / 3];
            if should_render_terrain && skirt {
                let down_dir_fn = make_wgs84_down_dir_fn(WGS84_64, Some(rtc_translation));
                add_skirt_separate(&mut triangles, &flat_heights, skirt_height, &down_dir_fn);
            }
            add_pole_extension(
                &mut triangles,
                &flat_heights,
                WGS84_64,
                &extent,
                rtc_translation,
                PoleSides::from_extent(&globe.tiling_scheme, &extent),
                skirt_height,
            );
            let v_skirt_handle = triangles.skirt_vertices.map(|b| buf.new_f32(b));
            let i_skirt_handle = triangles.skirt_indices.map(|b| buf.new_u32(b));
            let u_skirt_handle = triangles.skirt_uvs.map(|b| buf.new_f32(b));
            let h_skirt_handle = triangles.skirt_heights.map(|b| buf.new_f32(b));

            let vhandle = buf.new_f32(triangles.vertices);
            let ihandle = buf.new_u32(triangles.indices);
            let uvshandle = buf.new_f32(triangles.uvs);
            {
                if let Some(t) = qt.qt.get_mut(rendered_tile.tile_handle) {
                    t.cached_mesh_handle = Some(CachedMeshHandle {
                        vertices: vhandle,
                        indices: ihandle,
                        uvs: uvshandle,
                        heights: None,
                        normals: None,
                        watermask: None,
                    });
                };
            }

            attach_rendered(&mut commands, rendered_tile_id);

            let e = commands.spawn((
                TileMeshMarker {
                    handle: rendered_tile.tile_handle,
                    ready_parent_tile_handle: ready_parent_tile,
                },
                MeshBundle {
                    mesh: Mesh {
                        fill_quadrants: 0,
                        vertices: vhandle,
                        indices: ihandle,
                        uvs: uvshandle,
                        active: false,
                        render_order,
                        aabb: Aabb {
                            center: Transform::from_translation(-rtc_translation)
                                .transform_point(tile_aabb.center),
                            extents: tile_aabb.extents,
                        },
                        // Flat tiles don't carry quantized-mesh normals or watermask.
                        normals: None,
                        skirt_vertices: v_skirt_handle,
                        skirt_uvs: u_skirt_handle,
                        skirt_indices: i_skirt_handle,
                        skirt_normals: None,
                        heights: None,
                        skirt_heights: h_skirt_handle,
                        min_height: 0.,
                        max_height: 0.,
                        watermask: None,
                    },
                    material: appearance,
                    object: ObjectBundle {
                        transform: Transform::from_translation(rtc_translation),
                        marker: Default::default(),
                    },
                },
            ));

            if let Some(cache) = tc.rendered_tile_caches.get_mut(&rendered_tile.tile_handle) {
                // Spawned, not swapped in place: a tile that already shows a
                // mesh keeps it (see the lost-task handling above).
                #[cfg(feature = "debug")]
                if let Some(live) = cache.mesh_entity {
                    bevy_log::error!(
                        "terrain tile {:?} got a flat mesh over its live mesh {live:?}, which is orphaned",
                        decode_quadleaf_handle::<usize>(rendered_tile.tile_handle)
                    );
                }
                cache.mesh_entity = Some(e.id());
            } else {
                panic!("Mesh duplication error");
            };
            continue;
        }

        // Get skirt settings from terrain layer
        let (skirt, skirt_exaggeration) = terrain_layer
            .and_then(|l| l.appearance.as_ref())
            .map_or((true, 1.0), |appearance| {
                (appearance.skirt, appearance.skirt_exaggeration)
            });

        let sides = PoleSides::from_extent(&tile.tiling_scheme, &tile.extent);
        let pole_sides = (sides.north, sides.south);
        if should_upsample_terrain {
            // A real-DEM mesh is already on its way; don't race it with an upsample.
            if rendered_tile.terrain_mesh_constructor.is_some() {
                continue;
            }
            let terrain_mesh_upsampler_id = match rendered_tile.terrain_mesh_upsampler {
                Some(e) => e,
                None => {
                    let Some(source_tile_handle) = tile.find_upsample_source(
                        &qt,
                        dem_landed,
                        is_quantized_mesh,
                        upsample_depth_bounded,
                    ) else {
                        continue;
                    };
                    // The worker reads the tile's terrain data (decoder /
                    // tiling scheme); make sure the placeholder exists even
                    // when the traversal did not prepare it this frame.
                    prepare_upsamplable_terrain_data(
                        &mut qt,
                        &terrain_layer,
                        &source_store,
                        rendered_tile.tile_handle,
                    );
                    let terrain_mesh_upsampler = commands
                        .spawn((
                            UpsampleTerrainMeshWorkerTaskBundle::new(
                                UpsampleTerrainMeshMarker,
                                UpsampleTerrainMeshParameters {
                                    tile_handle: rendered_tile.tile_handle,
                                    source_tile_handle,
                                    tile_size: tile_size.unwrap_or(256),
                                    skirt,
                                    pole_sides,
                                    skirt_exaggeration,
                                    is_quantized_mesh,
                                    geographic: qm_geographic,
                                    tms: qm_tms,
                                },
                            ),
                            order.clone(),
                        ))
                        .id();
                    rendered_tile.terrain_mesh_upsampler = Some(terrain_mesh_upsampler);
                    continue;
                }
            };
            // Still building.
            let Ok((terrain_mesh_upsampler, upsample)) =
                terrain_mesh_upsamplers.get(terrain_mesh_upsampler_id)
            else {
                continue;
            };

            // Replacing a live mesh the web side has not built yet: its queued
            // `mesh_added` still names the buffers freed below, so the swap
            // waits for the prepared event (which re-triggers this system).
            if tc
                .rendered_tile_caches
                .get(&rendered_tile.tile_handle)
                .is_some_and(|c| c.mesh_entity.is_some() && !c.mesh_prepared)
            {
                continue;
            }

            rendered_tile.terrain_mesh_upsampler = None;
            // The result's handles move into the tile mesh below, so mark the
            // task consumed or its `on_remove` hook would free live buffers.
            commands
                .entity(terrain_mesh_upsampler_id)
                .insert((Deleted, WorkerTaskResultConsumed));

            let min_height = terrain_mesh_upsampler.min_height;
            let max_height = terrain_mesh_upsampler.max_height;
            let rtc_translation = terrain_mesh_upsampler.rtc_translation.unwrap_or_default();
            // The level this mesh is a clip of, decoded from the source's
            // handle: the source tile itself may be gone by now.
            let (_, _, upsample_source_z) =
                decode_quadleaf_handle::<usize>(upsample.source_tile_handle);

            let vhandle = terrain_mesh_upsampler.geometry.vertices;
            let ihandle = terrain_mesh_upsampler.geometry.indices;
            let uvshandle = terrain_mesh_upsampler.geometry.uvs;
            let heights_handle = terrain_mesh_upsampler.heights;
            {
                if let Some(t) = qt.qt.get_mut(rendered_tile.tile_handle) {
                    t.release_cached_mesh(&mut buf);
                    t.cached_mesh_handle = Some(CachedMeshHandle {
                        vertices: vhandle,
                        indices: ihandle,
                        uvs: uvshandle,
                        heights: Some(heights_handle),
                        normals: terrain_mesh_upsampler.geometry.normals,
                        watermask: terrain_mesh_upsampler.watermask,
                    });
                    t.upsampled = true;
                    t.upsample_source_z = Some(upsample_source_z);
                };
            }

            attach_rendered(&mut commands, rendered_tile_id);

            let mesh_bounds = apply_built_heights(
                &mut qt,
                &mut terrain_qt,
                rendered_tile.tile_handle,
                max_height,
                min_height,
                rtc_translation,
            );
            commit_tile_mesh(
                &mut commands,
                &mut tc,
                &mut buf,
                &mut swap,
                rendered_tile.tile_handle,
                ready_parent_tile,
                Mesh {
                    fill_quadrants: 0,
                    vertices: vhandle,
                    indices: ihandle,
                    uvs: uvshandle,
                    active: false,
                    render_order,
                    aabb: mesh_bounds.aabb,
                    normals: terrain_mesh_upsampler.geometry.normals,
                    skirt_vertices: terrain_mesh_upsampler.geometry.skirt_vertices,
                    skirt_uvs: terrain_mesh_upsampler.geometry.skirt_uvs,
                    skirt_indices: terrain_mesh_upsampler.geometry.skirt_indices,
                    skirt_normals: terrain_mesh_upsampler.geometry.skirt_normals,
                    heights: Some(heights_handle),
                    skirt_heights: terrain_mesh_upsampler.geometry.skirt_heights,
                    min_height: mesh_bounds.min_height,
                    max_height: mesh_bounds.max_height,
                    watermask: terrain_mesh_upsampler.watermask,
                },
                appearance,
                rtc_translation,
            );

            continue;
        }

        // Only a landed DEM can be meshed; a pending one (with nothing to
        // upsample from) is waited for.
        let Some(terrain_req) = terrain_req.filter(|r| r.is_succeeded()) else {
            continue;
        };

        // The real DEM supersedes any upsample still in flight (or landed but
        // not yet transferred): cancel it so its buffers are freed unconsumed.
        if let Some(upsampler) = rendered_tile.terrain_mesh_upsampler.take()
            && let Ok(mut task) = commands.get_entity(upsampler)
        {
            task.try_insert(Deleted);
        }

        let terrain_mesh_constructor_id = match rendered_tile.terrain_mesh_constructor {
            Some(e) => e,
            None => {
                let terrain_mesh_constructor = commands
                    .spawn((
                        ConstructTerrainMeshWorkerTaskBundle::new(
                            ConstructTerrainMeshMarker,
                            ConstructTerrainMeshParameters {
                                tile_size: tile_size.unwrap(),
                                bytes_handle: terrain_req.handle,
                                tile_handle: rendered_tile.tile_handle,
                                skirt,
                                pole_sides,
                                skirt_exaggeration,
                                is_quantized_mesh,
                                geographic: qm_geographic,
                                tms: qm_tms,
                            },
                        ),
                        order.clone(),
                    ))
                    .id();
                rendered_tile.terrain_mesh_constructor = Some(terrain_mesh_constructor);
                continue;
            }
        };
        // Still building.
        let Ok((terrain_mesh_constructor, _)) =
            terrain_mesh_constructors.get(terrain_mesh_constructor_id)
        else {
            continue;
        };

        // Replacing a live mesh the web side has not built yet: its queued
        // `mesh_added` still names the buffers freed below, so the swap waits
        // for the prepared event (which re-triggers this system).
        if tc
            .rendered_tile_caches
            .get(&rendered_tile.tile_handle)
            .is_some_and(|c| c.mesh_entity.is_some() && !c.mesh_prepared)
        {
            continue;
        }

        rendered_tile.terrain_mesh_constructor = None;
        // The result's handles move into the tile mesh below, so mark the
        // task consumed or its `on_remove` hook would free live buffers.
        commands
            .entity(terrain_mesh_constructor_id)
            .insert((Deleted, WorkerTaskResultConsumed));

        let min_height = terrain_mesh_constructor.min_height;
        let max_height = terrain_mesh_constructor.max_height;
        let rtc_translation = terrain_mesh_constructor.rtc_translation.unwrap_or_default();

        let vhandle = terrain_mesh_constructor.geometry.vertices;
        let ihandle = terrain_mesh_constructor.geometry.indices;
        let uvshandle = terrain_mesh_constructor.geometry.uvs;
        let heights_handle = terrain_mesh_constructor.heights;
        {
            if let Some(t) = qt.qt.get_mut(rendered_tile.tile_handle) {
                // Replacing an upsampled mesh: its buffers are shared with the
                // live `Mesh`, which `commit_tile_mesh` rewrites in place.
                t.release_cached_mesh(&mut buf);
                t.cached_mesh_handle = Some(CachedMeshHandle {
                    vertices: vhandle,
                    indices: ihandle,
                    uvs: uvshandle,
                    heights: Some(heights_handle),
                    normals: terrain_mesh_constructor.geometry.normals,
                    watermask: terrain_mesh_constructor.watermask,
                });
                t.upsampled = false;
                t.upsample_source_z = None;
            };
        }

        attach_rendered(&mut commands, rendered_tile_id);

        let mesh_bounds = apply_built_heights(
            &mut qt,
            &mut terrain_qt,
            rendered_tile.tile_handle,
            max_height,
            min_height,
            rtc_translation,
        );
        commit_tile_mesh(
            &mut commands,
            &mut tc,
            &mut buf,
            &mut swap,
            rendered_tile.tile_handle,
            ready_parent_tile,
            Mesh {
                fill_quadrants: 0,
                vertices: vhandle,
                indices: ihandle,
                uvs: uvshandle,
                active: false,
                render_order,
                aabb: mesh_bounds.aabb,
                normals: terrain_mesh_constructor.geometry.normals,
                skirt_vertices: terrain_mesh_constructor.geometry.skirt_vertices,
                skirt_uvs: terrain_mesh_constructor.geometry.skirt_uvs,
                skirt_indices: terrain_mesh_constructor.geometry.skirt_indices,
                skirt_normals: terrain_mesh_constructor.geometry.skirt_normals,
                heights: Some(heights_handle),
                skirt_heights: terrain_mesh_constructor.geometry.skirt_heights,
                min_height: mesh_bounds.min_height,
                max_height: mesh_bounds.max_height,
                watermask: terrain_mesh_constructor.watermask,
            },
            appearance,
            rtc_translation,
        );
    }

    // A re-mesh flag lives only while a task it started is in flight: a visit
    // that leaves the tile without one has served the flag, or found nothing
    // to serve it with.
    for rendered_tile_id in &visits.remesh_pending {
        let (rendered_tile, _, _) = rendered_tiles
            .get(rendered_tile_id)
            .expect("a flagged tile is a rendered tile");
        if rendered_tile.terrain_mesh_constructor.is_none()
            && rendered_tile.terrain_mesh_upsampler.is_none()
        {
            commands.entity(rendered_tile_id).remove::<RemeshPending>();
        }
    }
    // A failed task is visited until the worker has torn it down.
    tc.failed_mesh_tasks
        .retain(|&(_, task)| swap.tasks.contains(task));
}

/// Hands `transfer_mesh` the tile of each terrain mesh task the platform
/// reported failed. The worker tears a failed task down, which leaves its
/// tile referring to a task that is gone; `transfer_mesh` visits the tile to
/// drop that reference. Runs before the worker plugin handles the failure
/// (`Update`), while the task still names its tile. As a completion does, a
/// failure starts a run, and one in each frame until `transfer_mesh` has
/// dropped it: the worker tears the task down in the frame the failure is
/// reported, before or after that frame's run.
pub fn handle_tile_worker_task_failed(
    mut failed: MessageReader<WorkerTaskFailedEvent>,
    mut tc: ResMut<TileCacheManager>,
    constructs: Query<&ConstructTerrainMeshParameters>,
    upsamples: Query<&UpsampleTerrainMeshParameters>,
) {
    for event in failed.read() {
        let task = event.delegator_id;
        // Another kind of task, or one already torn down.
        let Ok(tile) = constructs
            .get(task)
            .map(|p| p.tile_handle)
            .or_else(|_| upsamples.get(task).map(|p| p.tile_handle))
        else {
            continue;
        };
        tc.failed_mesh_tasks.push((tile, task));
    }
    if !tc.failed_mesh_tasks.is_empty() {
        tc.is_updated_in_this_frame = true;
    }
}

/// Record a freshly built mesh's height range on its tile and return the
/// mesh's unexaggerated bounds, the AABB in its RTC frame. The bounds must
/// come from this build's
/// heights, not the ones the tile carried before it (inherited from an
/// ancestor, often still 0 m): the web side culls the mesh by them, so a
/// stale range sinks them below the surface and a low-pitched camera
/// frustum-culls the visible tile.
fn apply_built_heights(
    qt: &mut TerrainTileQuadtree,
    terrain_qt: &mut TerrainInformationQuadtree,
    tile_handle: TileHandle,
    max_height: FloatType,
    min_height: FloatType,
    rtc_translation: navara_math::Vec3,
) -> MeshBounds {
    let tile = qt.qt.get_mut(tile_handle).unwrap();
    if let Some(terrain_data) = tile.terrain_data.as_mut() {
        terrain_data.set_current_max_height(max_height);
        terrain_data.set_current_min_height(min_height);
    }
    tile.update_heights(max_height, min_height);

    let terrain_info = terrain_qt.qt.get_mut(tile_handle).unwrap();
    terrain_info.max_height = max_height;
    terrain_info.min_height = min_height;

    let bounds = tile.mesh_bounds(min_height, max_height);
    MeshBounds {
        aabb: Aabb {
            center: Transform::from_translation(-rtc_translation)
                .transform_point(bounds.aabb.center),
            extents: bounds.aabb.extents,
        },
        ..bounds
    }
}

/// Hand a built terrain mesh to the renderer. A tile rendering for the first
/// time gets its mesh entity spawned; a tile that already renders (an
/// upsampled mesh being replaced by its real DEM) has its `Mesh` and RTC
/// transform rewritten in place instead, so the web side rebuilds the
/// geometry under the same entity and tile handle — no second `TileMesh`
/// competing for the handle-keyed drape state, and no frame without cover.
/// The swapped geometry is re-costed against the memory ledger, keeping the
/// drape term JS reported for the tile, drawn or undrawn.
#[allow(clippy::too_many_arguments)]
fn commit_tile_mesh(
    commands: &mut Commands,
    tc: &mut TileCacheManager,
    buf: &mut BufferStore,
    swap: &mut TerrainMeshSwap,
    tile_handle: TileHandle,
    ready_parent_tile: Option<TileHandle>,
    mesh: Mesh,
    appearance: RasterTileInternalMaterial,
    rtc_translation: navara_math::Vec3,
) {
    let Some(cache) = tc.rendered_tile_caches.get_mut(&tile_handle) else {
        panic!("Mesh duplication error");
    };

    if let Some(mesh_entity) = cache.mesh_entity
        && let Ok((mut live_mesh, mut transform, gpu_cost, undrawn)) =
            swap.meshes.get_mut(mesh_entity)
    {
        // The old skirt buffers belong to the mesh alone (the shared ones were
        // released with the tile's cached mesh).
        free_mesh_only_buffers(&live_mesh, buf);
        // The visibility state (`active`, `fill_quadrants`) belongs to the
        // traversal, which only rewrites it on a transition; the swap must
        // not reset it behind the web side's back.
        let active = live_mesh.active;
        let fill_quadrants = live_mesh.fill_quadrants;
        // Rewrite without tripping `Changed<Mesh>`: that would reach the web
        // side as `mesh_updated`, which rebuilds material, textures and drape
        // bindings and leaves the tile blank for a few frames. The dedicated
        // `mesh_geometry_replaced` event swaps only the geometry.
        *live_mesh.bypass_change_detection() = Mesh {
            active,
            fill_quadrants,
            ..mesh
        };
        *transform = Transform::from_translation(rtc_translation);
        swap.events.mesh_geometry_replaced.push(mesh_entity);

        let costs = TerrainCosts::new(
            terrain_mesh_geometry_bytes(&live_mesh, buf),
            gpu_cost.map_or(0, |c| c.drape),
            undrawn.map(|u| u.since),
        );
        costs.insert(&mut commands.entity(mesh_entity));
        swap.estimates.record(
            ReserveKey::Terrain,
            terrain_reserve_sample(&costs.gpu, &swap.ledger.cost_hints),
        );
        return;
    }

    let e = commands.spawn((
        TileMeshMarker {
            handle: tile_handle,
            ready_parent_tile_handle: ready_parent_tile,
        },
        MeshBundle {
            mesh,
            material: appearance,
            object: ObjectBundle {
                transform: Transform::from_translation(rtc_translation),
                marker: Default::default(),
            },
        },
    ));
    cache.mesh_entity = Some(e.id());
}

pub fn update_layer(
    mut commands: Commands,
    updated: Query<(Entity, &UpdateRasterTileLayerMarker)>,
    mut layers: Query<&mut TilesLayer>,
) {
    for (e, u) in &updated {
        let layer_id = u.layer_id.clone();
        for mut layer in &mut layers {
            if layer.layer_id != layer_id {
                continue;
            }

            if let Some(a) = &mut layer.appearance {
                a.set(&u.appearance);
            }

            // Update elevation_heatmap_config if provided
            if u.elevation_heatmap_config.is_some() {
                layer.elevation_heatmap_config = u.elevation_heatmap_config.clone();
            }

            // Update hillshade_config if provided
            if u.hillshade_config.is_some() {
                layer.hillshade_config = u.hillshade_config.clone();
            }
        }
        commands.entity(e).despawn();
    }
}

/// The per-layer slot arrays indexed by sorted-layer position (`Order`):
/// the hillshade array of every terrain tile and the texture array of every
/// raster tile in the quadtrees. Adding or removing a layer in the middle of
/// the sorted list shifts the slots of each of them, whatever the tile's
/// render or visit state: a tile skipped on one side and not the other would
/// keep another layer's entity in a slot, and its own requester would never
/// be marked `Deleted`.
#[derive(SystemParam)]
pub struct LayerSlotArrays<'w> {
    qt: ResMut<'w, TerrainTileQuadtree>,
    raster_qt: ResMut<'w, navara_tile_component::RasterTileQuadtree>,
}

impl LayerSlotArrays<'_> {
    /// Calls `f` once per array: a pass over every tile of both quadtrees,
    /// run only when a layer is deleted or ordered below others.
    fn for_each(&mut self, mut f: impl FnMut(&mut Vec<Option<Entity>>)) {
        self.qt.qt.for_each_mut(&mut |tile| {
            if let Some(hill) = tile.hillshade_entity_ids.as_mut() {
                f(hill);
            }
        });
        self.raster_qt.qt.for_each_mut(&mut |tile| {
            if let Some(tex) = tile.texture_fragment_entity_ids.as_mut() {
                f(tex);
            }
        });
    }
}

pub fn delete_layer(
    mut commands: Commands,
    mut slots: LayerSlotArrays,
    deleted: Query<(Entity, &DeleteRasterTileLayerMarker)>,
    // A layer spawned this frame may have no `Order` yet
    // (`add_order_to_tiles_layer` runs in the next `PreUpdate`); the compaction
    // below counts only layers with an `Order`.
    layers: Query<(Entity, &TilesLayer, Option<&Order>)>,
) {
    if deleted.is_empty() {
        return;
    }

    for (e, u) in &deleted {
        // The marker tears down the layer that was there before it: the one
        // with an `Order`, or one spawned this frame when none has an `Order`.
        // A layer of the same id added after the delete keeps living.
        if let Some((le, _, _)) = layers
            .iter()
            .filter(|(_, layer, _)| layer.layer_id == u.0)
            .min_by_key(|(_, _, order)| order.is_none())
        {
            commands.entity(le).despawn();
        }
        commands.entity(e).despawn();
    }

    // The compaction below relies on `idx - removed_idx` to translate an
    // original sorted-layer index into its current (already-shifted) position.
    // That arithmetic is only correct when the indices are strictly increasing:
    // duplicates (e.g. two delete markers spawned for the same layer in one
    // frame) would either over-remove slots or underflow `usize`.
    //
    // Collecting the marker ids into a set and filtering the sorted layers in a
    // single pass yields strictly increasing, duplicate-free indices by
    // construction, so no later sort/dedup is needed (and it avoids the
    // per-layer linear scan over every marker).
    let deleted_ids: std::collections::HashSet<&String> =
        deleted.iter().map(|(_, u)| &u.0).collect();
    let deleted_layers: Vec<usize> = layers
        .iter()
        .sort::<Option<&Order>>()
        .filter(|(_, _, order)| order.is_some())
        .enumerate()
        .filter_map(|(i, (_, layer, _))| deleted_ids.contains(&layer.layer_id).then_some(i))
        .collect();

    // Remove each deleted layer's slot, shifting the rest down.
    slots.for_each(|ids| {
        for (removed_idx, idx) in deleted_layers.iter().enumerate() {
            let target_idx = idx - removed_idx;
            if target_idx < ids.len()
                && let Some(e) = ids.remove(target_idx)
            {
                commands.entity(e).insert(Deleted);
            }
        }
    });
}

/// Applies a terrain layer appearance update to the live scene.
///
/// Terrain has no per-layer geometry: the tile meshes are the shared globe and
/// the terrain material fields (`show`/`cast_shadow`/`receive_shadow`/`show_bounding_box`)
/// are baked once into each tile's [`RasterTileInternalMaterial`] in
/// [`transfer_mesh`]. `force_update` re-traversal does not re-bake existing tiles
/// (its gate is `Added<RenderedTile> || Without<Rendered>`), so a material-only
/// update must mutate the live tile materials directly here. Geometry-shaping
/// fields (`skirt`/`skirt_exaggeration`) are stored on the layer for future tiles
/// but are not re-applied to existing meshes. A source change is not handled here
/// — it rebuilds the layer (see `Core::update_layer`).
pub fn update_terrain_layer(
    mut commands: Commands,
    updated: Query<(Entity, &UpdateTerrainLayerMarker)>,
    mut layers: Query<&mut TerrainLayer>,
    mut tile_materials: Query<
        &mut RasterTileInternalMaterial,
        (With<TileMeshMarker>, Without<Deleted>),
    >,
) {
    for (e, u) in &updated {
        let mut matched = false;
        for mut layer in &mut layers {
            if layer.layer_id != u.layer_id {
                continue;
            }
            // Store the new appearance so future tiles bake the updated config.
            layer.appearance = Some(u.material.clone());
            matched = true;
        }

        // Re-apply the render-only fields to every already-baked terrain tile.
        // `Changed<RasterTileInternalMaterial>` (in `navara_mesh`) triggers the
        // redraw, so only touch a material when a value actually differs —
        // otherwise a no-op update marks every tile `Changed` and forces a
        // whole-globe redraw that buys nothing.
        if matched {
            let show_mesh = u.material.show;
            let cast_shadow = Some(u.material.cast_shadow);
            let receive_shadow = Some(u.material.receive_shadow);
            let lit = u.material.lit;
            let show_bounding_box = Some(u.material.show_bounding_box);
            let water_mask_color = u.material.water_mask_color;
            let wave_exaggeration = u.material.wave_exaggeration;
            let wave_strength = u.material.wave_strength;
            let wave_direction = u.material.wave_direction;
            let flow_speed = u.material.flow_speed;
            for mut material in &mut tile_materials {
                if material.show_mesh != show_mesh
                    || material.cast_shadow != cast_shadow
                    || material.receive_shadow != receive_shadow
                    || material.lit != lit
                    || material.show_bounding_box != show_bounding_box
                    || material.water_mask_color != water_mask_color
                    || material.wave_exaggeration != wave_exaggeration
                    || material.wave_strength != wave_strength
                    || material.wave_direction != wave_direction
                    || material.flow_speed != flow_speed
                {
                    material.show_mesh = show_mesh;
                    material.cast_shadow = cast_shadow;
                    material.receive_shadow = receive_shadow;
                    material.lit = lit;
                    material.show_bounding_box = show_bounding_box;
                    material.water_mask_color = water_mask_color;
                    material.wave_exaggeration = wave_exaggeration;
                    material.wave_strength = wave_strength;
                    material.wave_direction = wave_direction;
                    material.flow_speed = flow_speed;
                }
            }
        }

        commands.entity(e).despawn();
    }
}

/// Keeps the globe in sync when the terrain layer set changes.
///
/// Terrain tiling is a single global (the tile meshes are the shared globe
/// geometry, not owned by the terrain layer). Whenever a terrain layer is torn
/// down OR (re-)added — an outright delete, a re-add after delete, or the
/// delete+re-add halves of a source switch / `updateSource` reset — every
/// already-rendered tile must be reset so it re-bakes against the current terrain.
/// Handling both the delete marker AND `Added<TerrainLayer>` in one system means
/// the reset runs exactly once per change (a same-frame delete+add resets once, a
/// two-frame reset re-runs on the re-add frame; the re-add is also where
/// `init_globe_tiling` rebuilds the tiling if the new source's scheme differs).
///
/// The reset is required because `transfer_mesh` bakes each tile's mesh exactly
/// once (its gate is `Added<RenderedTile> || Without<Rendered>`, and `Rendered` is
/// never otherwise removed), so an already-rendered tile keeps its stale geometry
/// across a terrain change. We mirror how `clear_caches` evicts a stale tile —
/// mark its mesh `Deleted`, despawn the `RenderedTile`, drop its cache entries, and
/// free its cached mesh + DEM data — but KEEP the quadtree tile (removing roots
/// would break traversal, since `init_globe_tiling` re-seeds the roots for the
/// current scheme), clearing `terrain_data` so `request_terrain_data` re-issues
/// instead of short-circuiting on the stale (destroyed) entry. In-flight
/// (requested-but-not-yet-rendered) tiles are torn down the same way so a pending
/// fetch against the old source can't complete and bake stale geometry.
///
/// When a delete removes the LAST terrain layer, the globe falls back to the
/// default tiling scheme (WebMercator) so a terrain-less map traverses the correct
/// roots; a differing scheme means rebuilding the tiling (drained here, re-seeded
/// by `init_globe_tiling`).
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn sync_terrain_layer_changes(
    mut commands: Commands,
    mut tc: ResMut<TileCacheManager>,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut terrain_qt: ResMut<TerrainInformationQuadtree>,
    mut buf: ResMut<BufferStore>,
    mut globe: ResMut<navara_globe::Globe>,
    deleted: Query<(Entity, &DeleteTerrainLayerMarker)>,
    added: Query<(), Added<TerrainLayer>>,
    layers: Query<(Entity, &TerrainLayer)>,
    mut rendered_tiles: Query<(Entity, &mut RenderedTile)>,
    meshes: Query<&Mesh, (With<TileMeshMarker>, Without<Deleted>)>,
    mut raster_revision: ResMut<crate::raster::RasterResolveRevision>,
) {
    if deleted.is_empty() && added.is_empty() {
        return;
    }

    // Despawn the torn-down terrain layer(s) — dropping their `LiveLayer` tag so
    // `flush_layer_reloads` can observe the teardown — and consume the markers.
    // A source switch re-adds with the SAME `layer_id`, but the re-add is deferred
    // until `flush_layer_reloads` sees this teardown complete (a later frame), so
    // the re-added entity does not exist yet and cannot be matched here.
    for (e, u) in &deleted {
        for (le, layer) in &layers {
            if layer.layer_id != u.layer_id {
                continue;
            }
            commands.entity(le).despawn();
            break;
        }
        commands.entity(e).despawn();
    }

    // Fall back to the default tiling scheme when a TRUE user delete removes the
    // last terrain layer. A source switch is a delete + queued re-add (flagged
    // `reset` on the marker); skipping it here avoids draining and flipping the
    // scheme to default only to rebuild for the new source moments later — the
    // re-add lets `init_globe_tiling` adopt the new source's scheme via
    // `Added<TerrainLayer>`. The despawns above are deferred, so compute "no
    // terrain remains" from the live layers minus the ids being deleted; a layer
    // added this frame counts unless it is deleted this frame too. Only
    // rebuild when the scheme actually changes: each tile bakes its extent from the
    // scheme at creation, so drop every tile here and let `init_globe_tiling`
    // re-seed the default roots.
    let any_reset = deleted.iter().any(|(_, u)| u.reset);
    if !any_reset {
        let terrain_remains = layers
            .iter()
            .any(|(_, l)| !deleted.iter().any(|(_, u)| u.layer_id == l.layer_id));
        let default_scheme = navara_globe::Globe::default().tiling_scheme;
        if !terrain_remains && default_scheme != globe.tiling_scheme {
            for mut tile in qt.qt.drain() {
                tile.destroy(&mut commands, &mut buf);
            }
            let _ = terrain_qt.qt.drain();
            globe.tiling_scheme = default_scheme;
            // Falling back to WebMercator switches raster layers from baked to
            // direct drape slots; bump so the web re-queries the (now empty)
            // baked states and `snapshot_raster_bake_inputs` clears its snapshot.
            raster_revision.bump();
        }
    }

    // Reset every rendered tile so the next (forced) traversal re-spawns it and
    // `transfer_mesh` re-bakes it against the now-current terrain. (When the scheme
    // fallback above drained the tiling, `qt`/`terrain_qt` lookups are already gone
    // and this only cleans up the ECS-side rendered state and caches.)
    for (rendered_tile_entity, mut rendered_tile) in rendered_tiles.iter_mut() {
        let handle = rendered_tile.tile_handle;

        if let Some(cache) = tc.rendered_tile_caches.get(&handle)
            && let Some(mesh_entity) = cache.mesh_entity
        {
            if let Ok(mesh) = meshes.get(mesh_entity) {
                free_mesh_only_buffers(mesh, &mut buf);
            }
            delete_terrain_mesh(&mut commands, mesh_entity);
        }
        commands.entity(rendered_tile_entity).despawn();
        tc.rendered_tile_caches.remove(&handle);
        tc.requested_tile_caches.remove(&handle);
        tc.retained.remove(&handle);
        tc.active_handles.remove(&handle);

        // Drop pending terrain-mesh worker tasks tied to this tile.
        rendered_tile.destroy(&mut commands);

        if let Some(tile) = qt.qt.get_mut(handle) {
            tile.destroy(&mut commands, &mut buf);
            tile.terrain_data = None;
        }
        // Stale per-tile elevation metadata; re-seeded on the next bake.
        terrain_qt.qt.remove(handle);
    }

    // Tear down in-flight (requested-but-not-yet-rendered) tiles the same way. The
    // rendered-tile loop above already dropped its own handles from
    // `requested_tile_caches`, leaving only the in-flight ones here. Without this,
    // a pending fetch against the OLD source would complete after the reset and
    // bake stale terrain. The quadtree tile is kept (roots must survive traversal)
    // with `terrain_data` cleared so `request_terrain_data` re-issues.
    let in_flight: Vec<_> = tc.requested_tile_caches.drain().collect();
    for handle in in_flight {
        if let Some(tile) = qt.qt.get_mut(handle) {
            tile.destroy(&mut commands, &mut buf);
            tile.terrain_data = None;
        }
    }

    tc.force_update = true;
}

/// The DEM decoder of a layer's source, or `None` when the source carries no
/// decodable DEM. `Source::elevation_decoder` panics for non-DEM sources (e.g. a
/// `raster-tile` source referenced by a layer with `elevationHeatmap`), so only
/// DEM-capable variants are asked.
fn dem_decoder(source: &navara_source::Source) -> Option<ElevationDecoder> {
    match source {
        navara_source::Source::RasterDem(_) | navara_source::Source::QuantizedMesh(_) => {
            source.elevation_decoder().copied()
        }
        _ => None,
    }
}

/// Elevation heatmap slot data (config + decoder + layer_id) for one layer;
/// `None` for layers without an elevation heatmap or when the layer's source has no DEM decoder.
fn elevation_heatmap_layer_data(
    l: &TilesLayer,
    layer_decoder: impl Fn(&TilesLayer) -> Option<ElevationDecoder>,
) -> Option<ElevationHeatmapLayerData> {
    let config = l.elevation_heatmap_config.as_ref()?;
    Some(ElevationHeatmapLayerData {
        layer_id: l.layer_id.clone(),
        config: config.clone(),
        decoder: layer_decoder(l)?,
    })
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn update_mesh_material(
    mut tc: ResMut<TileCacheManager>,
    qt: ResMut<TerrainTileQuadtree>,
    raster_qt: Res<navara_tile_component::RasterTileQuadtree>,
    source_store: Res<navara_source::SourceStore>,
    rendered_tiles: Query<(&RenderedTile, &OrderByDistance), With<Rendered>>,
    mut texture_fragment: ParamSet<(TileTextureFragmentQuery, ChangedTileTextureFragmentQuery)>,
    mut data_requesters: ParamSet<(
        Query<&DataRequester>,
        Query<
            &DataRequester,
            (
                With<TileTextureFragmentMarker>,
                Or<(Added<DataRequester>, Changed<DataRequester>)>,
            ),
        >,
    )>,
    mut tile_layers: ParamSet<(
        Query<(&TilesLayer, &Order)>,
        Query<&TilesLayer, Changed<TilesLayer>>,
        RemovedComponents<TilesLayer>,
    )>,
    mut appearances: Query<
        (
            &mut TileMeshMarker,
            &mut Mesh,
            &mut RasterTileInternalMaterial,
        ),
        Without<Deleted>,
    >,
) {
    let are_tile_layers_updated = !tile_layers.p1().is_empty();
    let are_tile_layers_removed = !tile_layers.p2().is_empty();
    let are_texture_fragments_updated = !texture_fragment.p1().is_empty();
    let are_data_requesters_updated = !data_requesters.p1().is_empty();
    let has_tiles_needing_material_update = tc
        .rendered_tile_caches
        .values()
        .any(|cache| cache.needs_material_update);

    if !are_tile_layers_updated
        && !are_texture_fragments_updated
        && !are_tile_layers_removed
        && !are_data_requesters_updated
        && !has_tiles_needing_material_update
    {
        return;
    }

    let tile_layers = tile_layers.p0();
    let texture_fragment = texture_fragment.p0();
    let data_requesters = data_requesters.p0();

    // Sort the layer list once per run; the loop below runs per rendered tile.
    let sorted_layers: Vec<_> = tile_layers.iter().sort::<&Order>().collect();

    // Every branch below emits at most one composite slot per shown layer
    // (`slotted_layers`): hillshade is terrain-side, Geographic drapes bake their
    // N overlapping WM tiles into one render target, and a WebMercator drape is a
    // single identity/ancestor tile by construction.
    let max_slots = crate::raster::slotted_layers(&sorted_layers).count();

    for (rendered_tile, _) in rendered_tiles.iter().sort::<&OrderByDistance>() {
        let Some(tile) = qt.qt.get(rendered_tile.tile_handle) else {
            continue;
        };

        let Some(cached_rendered_tile) = tc.rendered_tile_caches.get(&rendered_tile.tile_handle)
        else {
            continue;
        };

        let Some((tile_mesh_marker, _, appearance)) = cached_rendered_tile
            .mesh_entity
            .and_then(|e| appearances.get(e).ok())
        else {
            continue;
        };

        let needs_update = are_tile_layers_removed
            // If it has a different parent tile, it should be updated.
            || tile_mesh_marker.ready_parent_tile_handle
                != cached_rendered_tile.ready_parent_tile_handle;

        // Per-composite-slot arrays, one slot per shown layer: hillshade resolves
        // terrain-side, a Geographic drape binds its baked render target, and a
        // WebMercator drape is a single identity (or ancestor-fallback) tile.
        // Layers are emitted in sorted order, so z-stacking is preserved.
        let terrain_extent = tile.extent;
        // WebMercator raster draped on a Geographic terrain tile must be
        // reprojected (Mercator) on the latitude axis in the composite shader;
        // the linear affine UV alone stretches it.
        let terrain_is_geographic = tile.tiling_scheme.is_geographic();
        let mut shows = Vec::with_capacity(max_slots);
        let mut opacities = Vec::with_capacity(max_slots);
        let mut colors = Vec::with_capacity(max_slots);
        let mut elevation_heatmap_layers = Vec::with_capacity(max_slots);
        let mut is_hillshades = Vec::with_capacity(max_slots);
        let mut layer_fragments: Vec<Option<Entity>> = Vec::with_capacity(max_slots);
        let mut layer_uv_transforms: Vec<Option<TileUvTransform>> = Vec::with_capacity(max_slots);
        let mut layer_reproject = Vec::with_capacity(max_slots);
        let mut hillshade_config = None;
        let mut hillshade_elevation_decoder = None;

        // Resolve a raster layer's DEM decoder live from its referenced source.
        let layer_decoder = |l: &TilesLayer| {
            l.source_id
                .as_deref()
                .and_then(|id| source_store.get(id))
                .and_then(dem_decoder)
        };

        // `i` indexes the per-layer arrays (`hillshade_entity_ids`,
        // `layer_parents`, the raster tiles' fragments); the slot is the push.
        for (i, l) in crate::raster::slotted_layers(&sorted_layers) {
            let a = l.appearance().unwrap();

            if l.hillshade_config.is_some() {
                let own_entity = tile
                    .hillshade_entity_ids
                    .as_ref()
                    .and_then(|ids| ids.get(i).copied().flatten());
                let own_ready = own_entity
                    .is_some_and(|e| TerrainTile::is_hillshade_entity_ready(e, &data_requesters));
                let (entity, uv, ready) = if own_ready {
                    (own_entity, None, true)
                } else if let Some(parent) = cached_rendered_tile
                    .layer_parents
                    .as_ref()
                    .and_then(|v| v.get(i).copied().flatten())
                {
                    // Cached ancestor fallback: re-check readiness since the
                    // parent's hillshade may have been pruned across frames.
                    let ready =
                        TerrainTile::is_hillshade_entity_ready(parent.entity, &data_requesters);
                    (
                        Some(parent.entity),
                        Some(uv_transform(tile.coords, parent.zoom)),
                        ready,
                    )
                } else {
                    (None, None, false)
                };

                shows.push(ready);
                opacities.push(a.opacity.clamp(0., 1.));
                colors.push(a.color);
                elevation_heatmap_layers.push(None);
                is_hillshades.push(true);
                layer_fragments.push(entity);
                layer_uv_transforms.push(uv);
                // Hillshade is terrain-side; cross-scheme reprojection is out of
                // scope for it, so its slot is never reprojected.
                layer_reproject.push(false);

                if hillshade_config.is_none() {
                    hillshade_config = l.hillshade_config.clone();
                    hillshade_elevation_decoder = layer_decoder(l);
                }
            } else if terrain_is_geographic {
                // Baked drape (non-hillshade raster on Geographic terrain, elevation
                // elevation heatmaps included): the N:M overlapping WM tiles are baked into ONE
                // render target per layer on the web side (resolved by
                // `get_raster_tiles` — mirroring the texturized-vector drape), so the
                // layer costs exactly one composite slot instead of one per
                // overlapping tile. The k-th baked slot emitted here pairs with
                // `layer_ordinal == k` in the resolved states: both come from
                // `slotted_layers` with the same non-hillshade filter.
                //
                // fragment None + identity UV: the web binds the baked render target
                // (spanning the terrain tile's Mercator-projected extent) to this slot;
                // `layer_reproject` with identity UV reprojects it by exactly the
                // terrain `[south, north]` band, like a vector drape slot. Elevation heatmap
                // slots reproject the same way — the bake copies the encoded DEM
                // texels raw (nearest, no color conversion), so the composite decode
                // stays valid.
                shows.push(true);
                opacities.push(a.opacity.clamp(0., 1.));
                colors.push(a.color);
                is_hillshades.push(false);
                layer_fragments.push(None);
                layer_uv_transforms.push(None);
                layer_reproject.push(true);
                elevation_heatmap_layers.push(elevation_heatmap_layer_data(l, layer_decoder));
            } else {
                // WebMercator terrain (the Geographic case is the baked branch
                // above): the drape is same-scheme, so the resolve yields at
                // most one tile — the terrain tile's identity WM tile, or its
                // nearest loaded ancestor — and never reprojects.
                let lng_span = (terrain_extent.east - terrain_extent.west).val();
                // Max zoom now lives on the referenced source.
                let max_zoom = l
                    .source_id
                    .as_deref()
                    .and_then(|id| source_store.get(id))
                    .map(|s| s.max_zoom())
                    .unwrap_or(20);
                let target_z = navara_core::wm_zoom_for_lng_span(lng_span, max_zoom);
                // The raster pull only returns a fragment that has loaded.
                let resolved = crate::raster::resolve_raster_texture(
                    &raster_qt,
                    &terrain_extent,
                    target_z,
                    i,
                    &texture_fragment,
                );
                if let Some(r) = resolved {
                    shows.push(true);
                    opacities.push(a.opacity.clamp(0., 1.));
                    colors.push(a.color);
                    is_hillshades.push(false);
                    layer_fragments.push(Some(r.entity));
                    layer_uv_transforms.push(Some(r.uv_transform));
                    layer_reproject.push(false);
                    elevation_heatmap_layers.push(elevation_heatmap_layer_data(l, layer_decoder));
                }
            }
        }

        let terrain_lat_range = terrain_is_geographic.then(|| {
            [
                terrain_extent.south.val() as f32,
                terrain_extent.north.val() as f32,
            ]
        });

        let needs_update = needs_update
            || cached_rendered_tile.needs_material_update
            || appearance.texture_fragments.as_ref() != Some(&layer_fragments)
            || appearance.shows != shows
            || appearance.opacities != opacities
            || appearance.colors != colors
            || appearance.is_hillshades != is_hillshades
            || appearance.layer_uv_transforms != layer_uv_transforms
            || appearance.layer_reproject != layer_reproject
            || appearance.terrain_lat_range != terrain_lat_range
            || appearance.elevation_heatmap_layers != elevation_heatmap_layers
            || appearance.hillshade_config != hillshade_config
            || appearance.hillshade_elevation_decoder != hillshade_elevation_decoder;

        if !needs_update {
            continue;
        }

        let Some((mut tile_mesh_marker, _mesh, mut appearance)) = cached_rendered_tile
            .mesh_entity
            .and_then(|e| appearances.get_mut(e).ok())
        else {
            continue;
        };

        tile_mesh_marker.ready_parent_tile_handle = cached_rendered_tile.ready_parent_tile_handle;

        appearance.texture_fragments = Some(layer_fragments);

        appearance.shows = shows;
        appearance.opacities = opacities;
        appearance.colors = colors;
        appearance.elevation_heatmap_layers = elevation_heatmap_layers;
        appearance.is_hillshades = is_hillshades;
        appearance.hillshade_config = hillshade_config;
        appearance.hillshade_elevation_decoder = hillshade_elevation_decoder;
        appearance.layer_uv_transforms = layer_uv_transforms;
        appearance.layer_reproject = layer_reproject;
        appearance.terrain_lat_range = terrain_lat_range;

        // Clear needs_material_update flag now that material has been updated
        if let Some(cache) = tc.rendered_tile_caches.get_mut(&rendered_tile.tile_handle) {
            cache.needs_material_update = false;
        }
    }
}

pub fn handle_prepared_mesh_event(
    mut events: MessageReader<MeshPreparedEvent>,
    mut tc: ResMut<TileCacheManager>,
) {
    for e in events.read() {
        if let Some(t) = tc.rendered_tile_caches.get_mut(&e.tile_handle) {
            t.mesh_prepared = true;
        } else {
            continue;
        }
        tc.is_updated_in_this_frame = true;
    }
}

/// Re-run the tile systems in the frame a terrain mesh task completes. A
/// result `transfer_mesh` holds back (the mesh it replaces is not prepared
/// yet) is re-triggered by the prepared event, so only the completion counts.
#[allow(clippy::type_complexity)]
pub fn handle_tile_worker_task_completed(
    mut tc: ResMut<TileCacheManager>,
    worker_tasks: Query<
        (),
        (
            Or<(
                With<ConstructTerrainMeshMarker>,
                With<UpsampleTerrainMeshMarker>,
            )>,
            Added<WorkerTaskCompleted>,
        ),
    >,
) {
    if worker_tasks.is_empty() {
        return;
    }
    tc.is_updated_in_this_frame = true;
}

/// Gives each newly added tiles layer its render `Order`: its index in
/// `LayerDescStore`, the add order that `get_layer_index` reports and a reset
/// restores, so a source update keeps the layer's place among the others.
pub fn add_order_to_tiles_layer(
    mut commands: Commands,
    mut layer_desc_store: ResMut<LayerDescStore>,
    tiles_layers: Query<(Entity, &TilesLayer), Added<TilesLayer>>,
) {
    for (entity, layer) in &tiles_layers {
        // A delete and an add of the same id in one task leave the added layer
        // without a stored index (the delete removes it); it takes a fresh one,
        // unique and below every layer added in a later frame.
        let order = match layer_desc_store.get_order(&layer.layer_id) {
            Some(&order) => order,
            None => layer_desc_store.reserve_index(),
        };
        commands.entity(entity).insert(Order(order));
    }
}

/// Gives each tiles layer that got its `Order` below other ordered layers (a
/// reset re-adds a layer at its stored order) an empty slot at its sorted
/// position in every [`LayerSlotArrays`] array, the inverse of
/// `delete_layer`'s compaction; the next traversal requests the slot. A layer
/// ordered on top needs none: the request helpers append its slot.
pub fn insert_slots_of_ordered_layers(
    mut slots: LayerSlotArrays,
    added: Query<(), (With<TilesLayer>, Added<Order>)>,
    layers: Query<Ref<Order>, With<TilesLayer>>,
) {
    if added.is_empty() {
        return;
    }

    let mut sorted: Vec<(usize, bool)> = layers.iter().map(|o| (o.0, o.is_added())).collect();
    sorted.sort_unstable();
    // Ascending positions in the sorted list after the change: inserting in
    // this order puts each slot at its final index.
    let positions: Vec<usize> = sorted
        .iter()
        .enumerate()
        .filter_map(|(i, (_, is_added))| is_added.then_some(i))
        .collect();
    if positions[0] >= sorted.len() - positions.len() {
        return;
    }

    slots.for_each(|ids| {
        for &position in &positions {
            if position < ids.len() {
                ids.insert(position, None);
            }
        }
    });
}

/// Frees the BufferStore handles that exist only on the `Mesh` component
/// (skirts). The vertex/index/uv/normal/watermask handles are shared with
/// the quadtree tile's `CachedMeshHandle` (the watermask is kept there for
/// upsample propagation) and freed by `TerrainTile::destroy`; nothing frees
/// the mesh-only handles when the mesh entity despawns, so every mesh
/// teardown must call this or they leak.
pub(crate) fn free_mesh_only_buffers(mesh: &Mesh, buf: &mut BufferStore) {
    for handle in [
        mesh.skirt_vertices,
        mesh.skirt_uvs,
        mesh.skirt_indices,
        mesh.skirt_normals,
        mesh.skirt_heights,
    ]
    .into_iter()
    .flatten()
    {
        buf.remove(&handle);
    }
}

/// Destroys a rendered terrain tile: marks its mesh `Deleted`, despawns the
/// rendered-tile entity, and removes the tile from both quadtrees. This is
/// the single destroy path shared by `clear_caches` (budget disabled) and
/// `enforce_memory_budget` (eviction).
#[allow(clippy::too_many_arguments)]
fn destroy_terrain_tile(
    commands: &mut Commands,
    tc: &mut TileCacheManager,
    qt: &mut TerrainTileQuadtree,
    terrain_qt: &mut TerrainInformationQuadtree,
    buf: &mut BufferStore,
    meshes: &Query<&mut Mesh, (With<TileMeshMarker>, Without<Deleted>)>,
    rendered_tile_entity_id: Entity,
    rendered_tile: &mut RenderedTile,
) {
    if let Some(cache) = tc.rendered_tile_caches.get(&rendered_tile.tile_handle)
        && let Some(mesh_entity) = cache.mesh_entity
    {
        if let Ok(mesh) = meshes.get(mesh_entity) {
            free_mesh_only_buffers(mesh, buf);
        }
        delete_terrain_mesh(commands, mesh_entity);
    }
    commands.entity(rendered_tile_entity_id).despawn();
    tc.rendered_tile_caches.remove(&rendered_tile.tile_handle);
    tc.requested_tile_caches.remove(&rendered_tile.tile_handle);
    tc.retained.remove(&rendered_tile.tile_handle);
    tc.active_handles.remove(&rendered_tile.tile_handle);

    rendered_tile.destroy(commands);
    qt.qt
        .remove(rendered_tile.tile_handle)
        .unwrap()
        .destroy(commands, buf);

    terrain_qt.qt.remove(rendered_tile.tile_handle);
}

/// Attaches a [`TileCost`] to newly spawned terrain meshes so the memory
/// ledger tracks their GPU footprint. The JS-side GPU buffers mirror the
/// mesh's BufferStore contents, so their byte lengths are the estimate.
///
/// The `drape` term starts at 0. The frontend reports it (with whether the
/// frame drew the tile) once its composite atlas or drape render targets are
/// allocated on the GPU, which happens only when the tile is rendered. See
/// [`TerrainTileGpuCost`] and [`TerrainCosts`].
#[allow(clippy::type_complexity)]
pub fn attach_terrain_mesh_cost(
    mut commands: Commands,
    buf: Res<BufferStore>,
    ledger: Res<MemoryLedger>,
    mut estimates: ResMut<ReserveEstimates>,
    meshes: Query<(Entity, &Mesh), (With<TileMeshMarker>, Added<Mesh>)>,
) {
    for (entity, mesh) in &meshes {
        let costs = TerrainCosts::new(terrain_mesh_geometry_bytes(mesh, &buf), 0, None);
        costs.insert(commands.entity(entity).insert(WasShown(mesh.active)));
        // Re-meshes (e.g. upsample → real data) record again, which is fine:
        // the EMA tracks the cost of meshes currently being produced.
        estimates.record(
            ReserveKey::Terrain,
            terrain_reserve_sample(&costs.gpu, &ledger.cost_hints),
        );
    }
}

/// What a dispatch-time terrain `ReservedCost` stands in for: the landed
/// geometry plus the composite atlas the tile allocates once it is rendered.
/// A requested tile is meant to be shown, so the atlas is counted up front.
fn terrain_reserve_sample(cost: &TerrainTileGpuCost, hints: &CostHints) -> u64 {
    cost.geometry + hints.atlas_tile_bytes
}

/// Bytes of a terrain tile mesh's geometry as resident on the GPU (the
/// `geometry` term of [`TerrainTileGpuCost`]).
fn terrain_mesh_geometry_bytes(mesh: &Mesh, buf: &BufferStore) -> u64 {
    let handles = [
        Some(mesh.vertices),
        Some(mesh.indices),
        Some(mesh.uvs),
        mesh.normals,
        mesh.skirt_vertices,
        mesh.skirt_uvs,
        mesh.skirt_indices,
        mesh.skirt_normals,
        mesh.heights,
        mesh.skirt_heights,
        mesh.watermask,
    ];
    let byte_len = |h: &Handle| buf.get(h).map_or(0, |b| b.byte_len() as u64);
    let mut mesh_bytes: u64 = handles.iter().flatten().map(byte_len).sum();
    if mesh.heights.is_none() {
        // The web side uploads a zero height per vertex (f32, like a position component).
        mesh_bytes += byte_len(&mesh.vertices) / 3;
    }
    // The mesh is handed to Three.js and uploaded to the GPU. Three.js now
    // releases the CPU-side typed array via `onUpload` after the upload
    // (see the web `releaseGeometryArraysAfterUpload`), so only the GPU
    // copy stays resident (factor 1). The WASM `BufferStore` copy kept for
    // upsampling is counted separately in `cpu_bytes`.
    mesh_bytes.saturating_mul(GPU_GEOMETRY_RESIDENCY_FACTOR)
}

/// Clears tile caches for tiles that are no longer visible.
///
/// When a memory budget is set, non-visited tiles with a mesh are deactivated
/// and moved to the retention pool instead of being destroyed;
/// `enforce_memory_budget` evicts them later if the budget is exceeded.
/// Retained terrain tiles keep their quadtree nodes, so they stay valid as
/// upsample sources and for height queries. A tile whose first mesh is not
/// built yet is destroyed either way, with its pending mesh task and data
/// requests.
#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn clear_caches(
    mut commands: Commands,
    ledger: Res<MemoryLedger>,
    mut tc: ResMut<TileCacheManager>,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut terrain_qt: ResMut<TerrainInformationQuadtree>,
    mut buf: ResMut<BufferStore>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    tile_costs: Query<&TileCost>,
    mut meshes: Query<&mut Mesh, (With<TileMeshMarker>, Without<Deleted>)>,
) {
    // If the budget was disabled at runtime (`setCacheBytes(undefined)`),
    // retained terrain tiles would otherwise leak forever: the loop below only
    // deactivates newly-stale tiles, and `enforce_memory_budget` returns early
    // with no budget, so nothing ever destroys the retention pool. Drain it
    // here to restore the original destroy-on-unvisited behavior. Mirrors
    // `clear_raster_caches`; runs regardless of `is_updated_in_this_frame` so
    // the drain is not deferred until the next traversal on an idle page.
    if !ledger.enabled() && !tc.retained.is_empty() {
        let retained: Vec<TileHandle> = tc.retained.keys().copied().collect();
        for handle in retained {
            let Some(entity) = tc
                .rendered_tile_caches
                .get(&handle)
                .map(|cache| cache.rendered_tile_entity)
            else {
                // No rendered tile backing this entry; just drop it.
                tc.retained.remove(&handle);
                continue;
            };
            let Ok(mut rendered_tile) = rendered_tiles.get_mut(entity) else {
                tc.retained.remove(&handle);
                continue;
            };
            destroy_terrain_tile(
                &mut commands,
                &mut tc,
                &mut qt,
                &mut terrain_qt,
                &mut buf,
                &meshes,
                entity,
                &mut rendered_tile,
            );
        }
    }

    if !tc.is_updated_in_this_frame {
        tc.is_updated_in_this_frame = false;
        return;
    }
    tc.is_updated_in_this_frame = false;

    // Only the tiles the traversal visited can have left the view since: the
    // pooled ones are not walked. A tile leaves once the previous traversal
    // missed it too, so one that flickers out for a single frame stays (the
    // one-frame revisit grace).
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
                navara_memory::eviction::is_past_revisit_grace(tile.visited_at, last_rendered_frame)
            })
        })
        .collect();

    for handle in stale {
        tc.active_handles.remove(&handle);
        let Some(rendered_tile_entity) = tc
            .rendered_tile_caches
            .get(&handle)
            .map(|cache| cache.rendered_tile_entity)
        else {
            // A requested tile that was never rendered: drop its node.
            if tc.requested_tile_caches.remove(&handle) {
                qt.qt
                    .remove(handle)
                    .expect("a requested tile keeps its node until it is dropped")
                    .destroy(&mut commands, &mut buf);
            }
            continue;
        };
        debug_assert!(
            qt.qt.get(handle).is_some() && rendered_tiles.contains(rendered_tile_entity),
            "a cached tile keeps its node and its RenderedTile until it is destroyed"
        );

        // A tile without a mesh yet goes with its pending task and requests:
        // pooled, its task would stay queued ahead of the tiles in view, and
        // a revisit builds it as a new tile anyway.
        let has_mesh = tc
            .rendered_tile_caches
            .get(&handle)
            .is_some_and(|cache| cache.mesh_entity.is_some());
        if ledger.enabled() && has_mesh {
            // Retain: hide the mesh but keep the entity, the quadtree nodes,
            // and the terrain data alive so a revisit reactivates the tile
            // without refetching.
            tc.activate_rendered_tile(&handle, &mut meshes, false);
            let cost = tc
                .rendered_tile_caches
                .get(&handle)
                .and_then(|cache| cache.mesh_entity)
                .and_then(|e| tile_costs.get(e).ok())
                .copied()
                .unwrap_or_default();
            tc.retained.insert(
                handle,
                RetainedEntry {
                    retained_at: last_rendered_frame,
                    cost,
                },
            );
            continue;
        }

        let Ok(mut rendered_tile) = rendered_tiles.get_mut(rendered_tile_entity) else {
            continue;
        };
        destroy_terrain_tile(
            &mut commands,
            &mut tc,
            &mut qt,
            &mut terrain_qt,
            &mut buf,
            &meshes,
            rendered_tile_entity,
            &mut rendered_tile,
        );
    }
}

/// Evicts retained terrain tiles, oldest-visited first, until usage drops to
/// the hysteresis target. Runs right after `clear_caches`.
#[allow(clippy::too_many_arguments)]
pub fn enforce_memory_budget(
    mut commands: Commands,
    mut ledger: ResMut<MemoryLedger>,
    pressure: Res<navara_memory::SsePressure>,
    frame: Res<FrameManager>,
    mut tc: ResMut<TileCacheManager>,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut terrain_qt: ResMut<TerrainInformationQuadtree>,
    mut buf: ResMut<BufferStore>,
    mut rendered_tiles: Query<(Entity, &mut RenderedTile, &OrderByDistance)>,
    meshes: Query<&mut Mesh, (With<TileMeshMarker>, Without<Deleted>)>,
    tile_costs: Query<&TileCost>,
    changed_costs: Query<(Entity, &TileMeshMarker, &TileCost), Changed<TileCost>>,
) {
    // A pooled tile's cost keeps changing (its drape leaves `TileCost` once
    // it is no longer drawn), so its entry follows the mesh's `TileCost`. Only
    // the costs that changed are looked at: a revisited tile left the pool
    // where the traversal reached it (`TileCacheManager::visit`), and every
    // destroy path drops its tile's entry.
    for (entity, marker, cost) in &changed_costs {
        if tc
            .rendered_tile_caches
            .get(&marker.handle)
            .and_then(|cache| cache.mesh_entity)
            != Some(entity)
        {
            continue;
        }
        #[cfg(test)]
        {
            tc.examined.purge += 1;
        }
        if let Some(entry) = tc.retained.get_mut(&marker.handle) {
            entry.cost = *cost;
        }
    }
    let last_rendered_frame = tc.last_rendered_frame;

    if ledger.budget_bytes.is_none() {
        return;
    }

    // While the load gate is closed, evict down to the reopen target even when
    // not over budget, or usage stranded in the hysteresis band would keep the
    // gate closed (and all new tile loads blocked) forever.
    let usage_est = ledger.usage(buf.total_bytes() as u64);
    if !ledger.needs_eviction(usage_est, pressure.load_gate_closed) {
        return;
    }

    let current_frame = frame.rendered_frame();

    // Speculative prefetch meshes (spawned for horizon-occluded tiles, never
    // shown — see `prefetch_occluded_tile`) go first: dropping one costs at
    // most a re-prefetch once headroom returns (the prefetch gate stays
    // closed at this usage level, so eviction cannot kick off a refetch
    // loop), while dropping a retained tile loses zoom history a revisit
    // would reuse. Deepest first — coarse cover protects the most area per
    // byte.
    let mut prefetched: Vec<(TileHandle, usize, u64)> = tc
        .rendered_tile_caches
        .iter()
        .filter(|(handle, cache)| {
            cache.prefetched
                && !tc.retained.contains_key(handle)
                // Never touch a mesh that is on screen.
                && !cache
                    .mesh_entity
                    .is_some_and(|e| meshes.get(e).is_ok_and(|m| m.active))
        })
        .filter_map(|(handle, cache)| {
            let tile = qt.qt.get(*handle)?;
            // Nor a tile the traversal still visits: it is part of the view
            // (a hidden group member, or an ancestor whose subtree is shown)
            // even while its own mesh is hidden. Only a prefetch that the
            // traversal has stopped touching is speculative.
            if !navara_memory::eviction::is_past_revisit_grace(tile.visited_at, last_rendered_frame)
            {
                return None;
            }
            let gpu_est = cache
                .mesh_entity
                .and_then(|e| tile_costs.get(e).ok())
                .map(|c| c.gpu_est)
                .unwrap_or_default();
            Some((*handle, tile.coords.z, gpu_est))
        })
        .collect();
    prefetched.sort_by_key(|b| std::cmp::Reverse(b.1));

    let mut candidates: Vec<(TileHandle, usize, f64, u64)> = tc
        .retained
        .iter()
        .filter(|(_, entry)| {
            navara_memory::eviction::is_evictable(entry.retained_at, current_frame)
        })
        .filter_map(|(handle, entry)| {
            let tile = qt.qt.get(*handle)?;
            let cache = tc.rendered_tile_caches.get(handle)?;
            let distance = rendered_tiles
                .get(cache.rendered_tile_entity)
                .map(|(_, _, order)| order.distance)
                .unwrap_or(0.);
            Some((*handle, tile.visited_at, distance, entry.cost.gpu_est))
        })
        .collect();

    // Oldest visit first; evict the farthest tiles first among equals.
    candidates.sort_by(|a, b| navara_memory::eviction::order((a.1, a.2), (b.1, b.2)));

    let mut budget = navara_memory::eviction::EvictBudget::new(usage_est, ledger.evict_target());
    for (handle, gpu_est) in prefetched
        .into_iter()
        .map(|(handle, _, gpu_est)| (handle, gpu_est))
        .chain(
            candidates
                .into_iter()
                .map(|(handle, _, _, gpu_est)| (handle, gpu_est)),
        )
    {
        if !budget.over_target() {
            break;
        }

        let Some(entity) = tc
            .rendered_tile_caches
            .get(&handle)
            .map(|cache| cache.rendered_tile_entity)
        else {
            continue;
        };
        let Ok((_, mut rendered_tile, _)) = rendered_tiles.get_mut(entity) else {
            continue;
        };

        // `destroy_terrain_tile` frees this tile's BufferStore bytes
        // SYNCHRONOUSLY (via `free_mesh_only_buffers` and the quadtree node's
        // `destroy(.., buf)`), so snapshot the store around the call and
        // credit the real freed delta — matching the CPU term of
        // `MemoryLedger::usage`. Crediting only `gpu_est` would ignore the
        // freed CPU bytes and make the loop believe it is still far over budget,
        // over-evicting well past the hysteresis target.
        let buf_before = buf.total_bytes() as u64;
        destroy_terrain_tile(
            &mut commands,
            &mut tc,
            &mut qt,
            &mut terrain_qt,
            &mut buf,
            &meshes,
            entity,
            &mut rendered_tile,
        );
        let cpu_freed = buf_before.saturating_sub(buf.total_bytes() as u64);

        // GPU bytes are freed through the deferred `TileCost` component hooks
        // (subtracted via `gpu_est`); CPU bytes are already gone from the store
        // (`cpu_freed`). Together this mirrors what `usage` summed, no double-count.
        budget.credit(gpu_est, cpu_freed);
        // Credit the ledger too so the OTHER pipelines' enforce systems this
        // frame see this eviction (their `EvictBudget` is stack-local); the mesh
        // despawn that actually subtracts `gpu_est` from `gpu_bytes_est` is
        // deferred to next frame's `remove_removed_mesh`.
        ledger.credit_pending_eviction(gpu_est);
        ledger.evicted_count += 1;
    }
}

#[cfg(test)]
mod memory_budget_tests {
    use super::*;
    use crate::tile::tile_cache_manager::RenderedTileCache;
    use bevy_app::{App, Update};
    use navara_frame::FramePlugin;

    struct Setup {
        rendered_tile_entity: Entity,
        mesh_entity: Entity,
        handle: TileHandle,
    }

    /// One rendered, non-visited terrain tile (`visited_at == 0`,
    /// `last_rendered_frame == 2` to clear the +1 grace).
    fn setup(app: &mut App, gpu_est: u64) -> Setup {
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = qt.qt.zero().unwrap().handle();

        let mesh_entity = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                Mesh {
                    fill_quadrants: 0,
                    vertices: 0,
                    uvs: 0,
                    indices: 0,
                    active: true,
                    render_order: 0,
                    aabb: Aabb::default(),
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    heights: None,
                    skirt_heights: None,
                    min_height: 0.,
                    max_height: 0.,
                    watermask: None,
                },
                TileCost { cpu: 0, gpu_est },
            ))
            .id();

        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
            ))
            .id();

        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            handle,
            RenderedTileCache {
                mesh_entity: Some(mesh_entity),
                ready_parent_tile_handle: None,
                layer_parents: None,
                rendered_tile_entity,
                mesh_prepared: true,
                needs_material_update: false,
                prefetched: false,
            },
        );
        tc.active_handles.insert(handle);
        tc.last_rendered_frame = 2;
        tc.is_updated_in_this_frame = true;
        app.insert_resource(tc);
        app.insert_resource(qt);

        Setup {
            rendered_tile_entity,
            mesh_entity,
            handle,
        }
    }

    fn new_app(budget_bytes: Option<u64>) -> App {
        let mut app = App::new();
        app.add_plugins(FramePlugin);
        app.init_resource::<BufferStore>();
        app.init_resource::<navara_memory::SsePressure>();
        app.init_resource::<ReserveEstimates>();
        app.insert_resource(TerrainInformationQuadtree::new_with_linear_qt());
        app.insert_resource(MemoryLedger {
            budget_bytes,
            ..Default::default()
        });
        app
    }

    #[test]
    fn clear_caches_destroys_when_budget_disabled() {
        let mut app = new_app(None);
        let setup = setup(&mut app, 100);
        app.world_mut()
            .entity_mut(setup.mesh_entity)
            .insert(UndrawnGpuCost {
                bytes: 500,
                since: 1,
            });
        app.add_systems(Update, clear_caches);

        app.update();

        assert!(app.world().get_entity(setup.rendered_tile_entity).is_err());
        assert!(
            app.world().get::<Deleted>(setup.mesh_entity).is_some(),
            "mesh should be marked Deleted"
        );
        // The frontend frees the drape with the mesh: the ledger drops it at
        // once, not at the despawn.
        assert!(
            app.world()
                .get::<UndrawnGpuCost>(setup.mesh_entity)
                .is_none()
        );
        assert_eq!(app.world().resource::<MemoryLedger>().undrawn_gpu_bytes, 0);
        let tc = app.world().resource::<TileCacheManager>();
        assert!(tc.rendered_tile_caches.is_empty());
        assert!(tc.retained.is_empty());
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.get(setup.handle).is_none());
    }

    #[test]
    fn clear_caches_retains_when_budget_enabled() {
        let mut app = new_app(Some(u64::MAX));
        let setup = setup(&mut app, 100);
        app.add_systems(Update, clear_caches);

        app.update();

        assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        assert!(app.world().get::<Deleted>(setup.mesh_entity).is_none());
        assert!(
            !app.world().get::<Mesh>(setup.mesh_entity).unwrap().active,
            "retained tile's mesh should be deactivated"
        );
        let tc = app.world().resource::<TileCacheManager>();
        assert!(tc.rendered_tile_caches.contains_key(&setup.handle));
        assert!(tc.retained.contains_key(&setup.handle));
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.get(setup.handle).is_some());
    }

    #[test]
    fn enforce_memory_budget_evicts_after_min_retain_frames() {
        let mut app = new_app(Some(50));
        let setup = setup(&mut app, 100);
        {
            let mut tc = app.world_mut().resource_mut::<TileCacheManager>();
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
        }
        app.add_systems(Update, enforce_memory_budget);

        // Protected while younger than MIN_RETAIN_FRAMES.
        for _ in 0..navara_memory::MIN_RETAIN_FRAMES - 1 {
            app.update();
            assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        }
        app.update();

        assert!(app.world().get_entity(setup.rendered_tile_entity).is_err());
        let ledger = app.world().resource::<MemoryLedger>();
        assert_eq!(ledger.evicted_count, 1);
        // The mesh entity still exists (Deleted marker, despawned by the
        // mesh cleanup elsewhere), so its TileCost is still accounted.
        assert!(app.world().get::<Deleted>(setup.mesh_entity).is_some());
        let tc = app.world().resource::<TileCacheManager>();
        assert!(tc.retained.is_empty());
    }

    #[test]
    fn enforce_memory_budget_refreshes_a_retained_cost_from_the_mesh() {
        let mut app = new_app(Some(u64::MAX));
        let setup = setup(&mut app, 100);
        app.world_mut()
            .resource_mut::<TileCacheManager>()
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
            .entity_mut(setup.mesh_entity)
            .insert(TileCost {
                cpu: 0,
                gpu_est: 40,
            });
        app.add_systems(Update, enforce_memory_budget);

        app.update();

        let tc = app.world().resource::<TileCacheManager>();
        assert_eq!(tc.retained[&setup.handle].cost.gpu_est, 40);
    }

    /// Prefetched (never-activated) meshes are evictable even though their
    /// tiles are still visited every frame: without this they would sit
    /// outside both the retention pool and the budget's reach for as long as
    /// the camera keeps them in the occluded ring.
    #[test]
    fn enforce_memory_budget_evicts_prefetched_mesh() {
        let mut app = new_app(Some(50));
        let setup = setup(&mut app, 100);
        {
            let world = app.world_mut();
            world.get_mut::<Mesh>(setup.mesh_entity).unwrap().active = false;
            let mut tc = world.resource_mut::<TileCacheManager>();
            tc.rendered_tile_caches
                .get_mut(&setup.handle)
                .unwrap()
                .prefetched = true;
        }
        app.add_systems(Update, enforce_memory_budget);
        app.update();

        assert!(
            app.world().get_entity(setup.rendered_tile_entity).is_err(),
            "prefetched mesh is evicted without waiting for retention"
        );
        assert_eq!(app.world().resource::<MemoryLedger>().evicted_count, 1);
    }

    /// Nor a hidden one the traversal still visits: a prefetched tile that
    /// became a group member keeps its mesh hidden while its own subtree is on
    /// screen, and destroying it would collapse that group to a coarse
    /// ancestor on the next traversal.
    #[test]
    fn enforce_memory_budget_keeps_visited_prefetched_mesh() {
        let mut app = new_app(Some(50));
        let setup = setup(&mut app, 100);
        {
            let world = app.world_mut();
            world.get_mut::<Mesh>(setup.mesh_entity).unwrap().active = false;
            let mut tc = world.resource_mut::<TileCacheManager>();
            tc.rendered_tile_caches
                .get_mut(&setup.handle)
                .unwrap()
                .prefetched = true;
            let last_rendered_frame = tc.last_rendered_frame;
            let mut qt = world.resource_mut::<TerrainTileQuadtree>();
            qt.qt.get_mut(setup.handle).unwrap().visited_at = last_rendered_frame;
        }
        app.add_systems(Update, enforce_memory_budget);
        app.update();

        assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        assert_eq!(app.world().resource::<MemoryLedger>().evicted_count, 0);
    }

    /// The prefetched eviction pass must never touch a mesh that is on
    /// screen (e.g. a prefetched tile that was activated before the visible
    /// path cleared the flag).
    #[test]
    fn enforce_memory_budget_keeps_active_prefetched_mesh() {
        let mut app = new_app(Some(50));
        let setup = setup(&mut app, 100);
        {
            let mut tc = app.world_mut().resource_mut::<TileCacheManager>();
            tc.rendered_tile_caches
                .get_mut(&setup.handle)
                .unwrap()
                .prefetched = true;
        }
        app.add_systems(Update, enforce_memory_budget);
        app.update();

        assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        assert_eq!(app.world().resource::<MemoryLedger>().evicted_count, 0);
    }

    /// Eviction must free every BufferStore handle the tile holds: the shared
    /// vertex/index/uv/heights/normals/watermask handles cached on the
    /// quadtree tile AND the skirt handles that exist only on the `Mesh`
    /// component (the leak this guards: skirts were freed by nobody).
    #[test]
    fn eviction_frees_all_mesh_buffers() {
        let mut app = new_app(Some(50));
        let setup = setup(&mut app, 100);
        {
            let world = app.world_mut();
            let (vertices, indices, uvs, heights, normals, skirt_v, skirt_u, skirt_i, watermask) = {
                let mut buf = world.resource_mut::<BufferStore>();
                (
                    buf.new_f32(vec![0.; 9]),
                    buf.new_u32(vec![0; 3]),
                    buf.new_f32(vec![0.; 6]),
                    buf.new_f32(vec![0.; 4]),
                    buf.new_f32(vec![0.; 9]),
                    buf.new_f32(vec![0.; 9]),
                    buf.new_f32(vec![0.; 6]),
                    buf.new_u32(vec![0; 3]),
                    buf.new_u8(vec![0; 1]),
                )
            };
            let mut mesh = world.get_mut::<Mesh>(setup.mesh_entity).unwrap();
            mesh.vertices = vertices;
            mesh.indices = indices;
            mesh.uvs = uvs;
            mesh.skirt_vertices = Some(skirt_v);
            mesh.skirt_uvs = Some(skirt_u);
            mesh.skirt_indices = Some(skirt_i);
            mesh.watermask = Some(watermask);
            let mut qt = world.resource_mut::<TerrainTileQuadtree>();
            qt.qt.get_mut(setup.handle).unwrap().cached_mesh_handle = Some(CachedMeshHandle {
                vertices,
                indices,
                uvs,
                heights: Some(heights),
                normals: Some(normals),
                watermask: Some(watermask),
            });
            let mut tc = world.resource_mut::<TileCacheManager>();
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
        }
        app.add_systems(Update, enforce_memory_budget);

        for _ in 0..navara_memory::MIN_RETAIN_FRAMES + 1 {
            app.update();
        }

        assert!(
            app.world().get_entity(setup.rendered_tile_entity).is_err(),
            "tile should have been evicted"
        );
        let buf = app.world().resource::<BufferStore>();
        assert!(
            buf.is_empty(),
            "eviction must free every mesh buffer, {} left",
            buf.len()
        );
    }

    /// The composite atlas is allocated only when the tile is rendered, so the
    /// mesh is charged its geometry alone until JS reports the drape term.
    #[test]
    fn attach_terrain_mesh_cost_excludes_the_unallocated_atlas() {
        let mut app = new_app(Some(u64::MAX));
        // A nonzero hint, so charging it would show up in the ledger.
        let atlas = 3 * 1024 * 1024;
        app.world_mut()
            .resource_mut::<MemoryLedger>()
            .cost_hints
            .atlas_tile_bytes = atlas;

        let handle = {
            let mut qt = TerrainTileQuadtree::new_with_linear_qt();
            qt.qt
                .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
            let h = qt.qt.zero().unwrap().handle();
            app.insert_resource(qt);
            h
        };

        let mesh_entity = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                Mesh {
                    fill_quadrants: 0,
                    vertices: 0,
                    uvs: 0,
                    indices: 0,
                    active: true,
                    render_order: 0,
                    aabb: Aabb::default(),
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    heights: None,
                    skirt_heights: None,
                    min_height: 0.,
                    max_height: 0.,
                    watermask: None,
                },
            ))
            .id();

        app.add_systems(Update, attach_terrain_mesh_cost);
        // `Added<Mesh>` fires on the frame after insertion.
        app.update();
        app.update();

        let gpu_cost = app
            .world()
            .get::<TerrainTileGpuCost>(mesh_entity)
            .expect("TerrainTileGpuCost attached");
        // Buffers are all handle 0 with no bytes, so geometry is 0.
        assert_eq!(gpu_cost.drape, 0);
        assert_eq!(app.world().get::<TileCost>(mesh_entity).unwrap().gpu_est, 0);
        assert_eq!(app.world().resource::<MemoryLedger>().gpu_bytes_est, 0);
    }

    #[test]
    fn attach_terrain_mesh_cost_feeds_the_reservation_estimator() {
        let mut app = new_app(Some(u64::MAX));
        app.add_systems(Update, attach_terrain_mesh_cost);

        // Empty-buffer meshes: geometry is 0, so each landed cost is exactly
        // the atlas baseline — distinguishable from the seed (raster + atlas).
        for _ in 0..navara_memory::RESERVE_MIN_SAMPLES {
            app.world_mut().spawn((
                TileMeshMarker {
                    handle: 0,
                    ready_parent_tile_handle: None,
                },
                Mesh {
                    fill_quadrants: 0,
                    vertices: 0,
                    uvs: 0,
                    indices: 0,
                    active: true,
                    render_order: 0,
                    aabb: Aabb::default(),
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    heights: None,
                    skirt_heights: None,
                    min_height: 0.,
                    max_height: 0.,
                    watermask: None,
                },
            ));
        }
        // `Added<Mesh>` fires on the frame after insertion.
        app.update();
        app.update();

        let hints = app.world().resource::<MemoryLedger>().cost_hints;
        let estimate = app
            .world()
            .resource::<ReserveEstimates>()
            .estimate(ReserveKey::Terrain, hints.terrain_reserve_seed());
        assert_eq!(
            estimate, hints.atlas_tile_bytes,
            "recorded mesh costs (atlas-only here) must replace the seed"
        );
    }

    /// FIX 3: eviction must subtract the SYNCHRONOUSLY-freed BufferStore bytes,
    /// not just the GPU estimate, or it over-evicts far past the hysteresis
    /// target. Two retained tiles, budget just over one tile's real cost: the
    /// loop must stop after evicting exactly ONE.
    #[test]
    fn eviction_stops_at_target_without_over_evicting() {
        let mut app = new_app(Some(6000)); // final budget set below after sizing
        // Build two independent rendered+mesh tiles, each holding real CPU
        // bytes in the BufferStore, no GPU estimate (isolates the CPU delta).
        let child_handles;
        {
            let mut qt = TerrainTileQuadtree::new_with_linear_qt();
            qt.qt
                .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
            child_handles = qt
                .qt
                .initialize_children((0, 0, 0), &|(x, y, z)| {
                    TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                })
                .expect("children initialized");
            app.insert_resource(qt);
        }
        assert!(child_handles.len() >= 2);
        let handles = [child_handles[0], child_handles[1]];

        let bytes_per_tile;
        let mut rendered_entities = vec![];
        {
            let world = app.world_mut();
            // 1000 f32 = 4000 bytes per tile. Buffers must live on the quadtree
            // node's `cached_mesh_handle` — those are what `destroy(.., buf)`
            // frees SYNCHRONOUSLY (skirts on the Mesh are the only ones
            // `free_mesh_only_buffers` touches).
            bytes_per_tile = 4000u64;
            for handle in handles.iter() {
                let vbuf = world.resource_mut::<BufferStore>().new_f32(vec![0.; 1000]);
                world
                    .resource_mut::<TerrainTileQuadtree>()
                    .qt
                    .get_mut(*handle)
                    .unwrap()
                    .cached_mesh_handle = Some(CachedMeshHandle {
                    vertices: vbuf,
                    indices: vbuf,
                    uvs: vbuf,
                    heights: None,
                    normals: None,
                    watermask: None,
                });
            }

            let mut tc = TileCacheManager::default();
            for (i, handle) in handles.iter().enumerate() {
                let mesh_entity = world
                    .spawn((
                        TileMeshMarker {
                            handle: *handle,
                            ready_parent_tile_handle: None,
                        },
                        Mesh {
                            fill_quadrants: 0,
                            vertices: 0,
                            uvs: 0,
                            indices: 0,
                            active: false,
                            render_order: 0,
                            aabb: Aabb::default(),
                            normals: None,
                            skirt_vertices: None,
                            skirt_uvs: None,
                            skirt_indices: None,
                            skirt_normals: None,
                            heights: None,
                            skirt_heights: None,
                            min_height: 0.,
                            max_height: 0.,
                            watermask: None,
                        },
                        TileCost { cpu: 0, gpu_est: 0 },
                    ))
                    .id();
                let rendered_tile_entity = world
                    .spawn((
                        RenderedTile {
                            tile_handle: *handle,
                            terrain_mesh_constructor: None,
                            terrain_mesh_upsampler: None,
                        },
                        OrderByDistance {
                            sse: 0.,
                            distance: i as FloatType, // tile 1 farther → evicted first
                        },
                    ))
                    .id();
                rendered_entities.push(rendered_tile_entity);
                tc.rendered_tile_caches.insert(
                    *handle,
                    RenderedTileCache {
                        mesh_entity: Some(mesh_entity),
                        ready_parent_tile_handle: None,
                        layer_parents: None,
                        rendered_tile_entity,
                        mesh_prepared: true,
                        needs_material_update: false,
                        prefetched: false,
                    },
                );
                tc.retained.insert(
                    *handle,
                    RetainedEntry {
                        retained_at: 0,
                        cost: TileCost { cpu: 0, gpu_est: 0 },
                    },
                );
            }
            tc.last_rendered_frame = 2;
            world.insert_resource(tc);
        }

        // Two retained tiles hold 4000 CPU bytes each → usage 8000. With
        // budget 6000 the hysteresis target is 0.85*6000 = 5100: freeing ONE
        // tile drops real usage to 4000 (≤ target) so the loop must stop.
        // The old code subtracted only `gpu_est` (== 0 here) and never saw the
        // freed CPU bytes, so `usage_est` stayed at 8000 and it evicted BOTH.
        assert_eq!(bytes_per_tile, 4000);
        app.world_mut().resource_mut::<MemoryLedger>().budget_bytes = Some(6000);

        app.add_systems(Update, enforce_memory_budget);
        for _ in 0..navara_memory::MIN_RETAIN_FRAMES + 1 {
            app.update();
        }

        let alive: usize = rendered_entities
            .iter()
            .filter(|e| app.world().get_entity(**e).is_ok())
            .count();
        assert_eq!(
            alive, 1,
            "must evict exactly one tile, not over-evict the pool"
        );
        assert_eq!(app.world().resource::<MemoryLedger>().evicted_count, 1);
    }

    /// FIX 4: disabling the budget at runtime must drain the terrain retention
    /// pool immediately, even on an idle frame (`is_updated_in_this_frame ==
    /// false`), mirroring `clear_raster_caches`.
    /// The pool entries carry their tiles' live costs while those change in
    /// the pool (a JS drape report, a geometry swapped in place), as the
    /// full rescan of the pool every frame did: eviction then credits what
    /// each tile really frees and brings the pooled bytes to the hysteresis
    /// target, no further and no less.
    #[test]
    fn pooled_costs_follow_the_live_costs_and_eviction_reaches_the_target() {
        const TILES: usize = 40;
        const BUDGET: u64 = 3000;
        let mut app = new_app(Some(BUDGET));
        // As `remove_removed_mesh` and `MemoryPlugin` do at the frame start.
        app.add_systems(
            bevy_app::PreUpdate,
            (
                |mut commands: Commands,
                 deleted: Query<Entity, (With<TileMeshMarker>, With<Deleted>)>| {
                    for e in &deleted {
                        commands.entity(e).despawn();
                    }
                },
                navara_memory::reset_pending_evicted_gpu_bytes,
            )
                .chain(),
        );
        app.add_systems(Update, enforce_memory_budget);
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        let mut tc = TileCacheManager::default();
        let mut meshes = vec![];
        for i in 0..TILES {
            let handle = qt
                .qt
                .initialize_leaf((i, 0, 6), &|(x, y, z)| {
                    TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                })
                .unwrap();
            let cost = TileCost {
                cpu: 0,
                gpu_est: 100,
            };
            let mesh_entity = app
                .world_mut()
                .spawn((
                    TileMeshMarker {
                        handle,
                        ready_parent_tile_handle: None,
                    },
                    cost,
                ))
                .id();
            let rendered_tile_entity = app
                .world_mut()
                .spawn((
                    RenderedTile {
                        tile_handle: handle,
                        ..Default::default()
                    },
                    OrderByDistance {
                        sse: 0.,
                        distance: i as f64,
                    },
                ))
                .id();
            tc.rendered_tile_caches.insert(
                handle,
                RenderedTileCache {
                    mesh_entity: Some(mesh_entity),
                    ready_parent_tile_handle: None,
                    layer_parents: None,
                    rendered_tile_entity,
                    mesh_prepared: true,
                    needs_material_update: false,
                    prefetched: false,
                },
            );
            tc.retained.insert(
                handle,
                RetainedEntry {
                    retained_at: i,
                    cost,
                },
            );
            meshes.push(mesh_entity);
        }
        tc.last_rendered_frame = 100;
        app.insert_resource(qt);
        app.insert_resource(tc);

        let mut evicted = 0;
        // Per frame: evictions so far and pooled bytes, to compare runs.
        let mut trace = vec![];
        for frame in 0..60 {
            // A pooled tile's cost changes every frame.
            let mesh = meshes[frame * 7 % TILES];
            if let Ok(mut entity) = app.world_mut().get_entity_mut(mesh)
                && !entity.contains::<Deleted>()
            {
                entity.insert(TileCost {
                    cpu: 0,
                    gpu_est: 20 + (frame as u64 * 37) % 200,
                });
            }
            app.update();

            let world = app.world();
            let tc = world.resource::<TileCacheManager>();
            let mut pooled = 0;
            for (handle, entry) in &tc.retained {
                let mesh = tc.rendered_tile_caches[handle].mesh_entity.unwrap();
                let live = world.get::<TileCost>(mesh).unwrap();
                assert_eq!(entry.cost.gpu_est, live.gpu_est, "frame {frame}");
                pooled += live.gpu_est;
            }
            let now = world.resource::<FrameManager>().rendered_frame();
            let evictable = tc
                .retained
                .values()
                .any(|entry| navara_memory::eviction::is_evictable(entry.retained_at, now));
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
    fn clear_caches_drains_retention_pool_when_budget_disabled() {
        let mut app = new_app(None); // budget disabled
        let setup = setup(&mut app, 100);
        {
            let mut tc = app.world_mut().resource_mut::<TileCacheManager>();
            // Simulate an idle frame with a leftover retained tile.
            tc.is_updated_in_this_frame = false;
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
        }
        app.add_systems(Update, clear_caches);

        app.update();

        assert!(
            app.world().get_entity(setup.rendered_tile_entity).is_err(),
            "retained tile must be destroyed when budget is disabled"
        );
        let tc = app.world().resource::<TileCacheManager>();
        assert!(tc.retained.is_empty(), "retention pool must be drained");
        assert!(tc.rendered_tile_caches.is_empty());
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.get(setup.handle).is_none());
    }

    /// Gives the tile of `setup` a mesh task in flight (`kind`: an upsample or
    /// a construct) and a DEM request, as a selected tile has while its mesh
    /// is built. Returns the task and the requester.
    fn give_pending_task(app: &mut App, setup: &Setup, kind: &str) -> (Entity, Entity) {
        use navara_data_requester::DataRequesterExtension;
        use navara_tile_component::{RasterDEMData, TerrainDataRequesterMarker};

        let task = match kind {
            "upsample" => app
                .world_mut()
                .spawn((WorkerTaskMarker, UpsampleTerrainMeshMarker))
                .id(),
            _ => app
                .world_mut()
                .spawn((WorkerTaskMarker, ConstructTerrainMeshMarker))
                .id(),
        };
        {
            let mut rendered = app
                .world_mut()
                .get_mut::<RenderedTile>(setup.rendered_tile_entity)
                .unwrap();
            match kind {
                "upsample" => rendered.terrain_mesh_upsampler = Some(task),
                _ => rendered.terrain_mesh_constructor = Some(task),
            }
        }
        let requester = app
            .world_mut()
            .spawn((
                TerrainDataRequesterMarker(setup.handle),
                DataRequester::new(
                    0,
                    "https://example.com/0/0/0.png".to_string(),
                    DataRequesterExtension::Png,
                ),
            ))
            .id();
        app.world_mut()
            .resource_mut::<TerrainTileQuadtree>()
            .qt
            .get_mut(setup.handle)
            .unwrap()
            .terrain_data = Some(Box::new(RasterDEMData {
            data_requester_entity_id: Some(requester),
            ..Default::default()
        }));
        (task, requester)
    }

    /// A tile that leaves the view before its first mesh is built is
    /// destroyed under a memory budget too, with its pending mesh task and
    /// its DEM request: a revisit builds it as a new tile, while pooled its
    /// task would stay queued ahead of the tiles in view.
    #[test]
    fn clear_caches_destroys_a_tile_that_leaves_before_its_mesh_is_built() {
        for kind in ["upsample", "construct"] {
            let mut app = new_app(Some(u64::MAX));
            let setup = setup(&mut app, 100);
            app.world_mut().despawn(setup.mesh_entity);
            app.world_mut()
                .resource_mut::<TileCacheManager>()
                .rendered_tile_caches
                .get_mut(&setup.handle)
                .unwrap()
                .mesh_entity = None;
            let (task, requester) = give_pending_task(&mut app, &setup, kind);
            app.add_systems(Update, clear_caches);

            app.update();

            assert!(
                app.world().get_entity(setup.rendered_tile_entity).is_err(),
                "{kind}: the rendered tile is destroyed, not pooled"
            );
            let tc = app.world().resource::<TileCacheManager>();
            assert!(!tc.retained.contains_key(&setup.handle), "{kind}");
            assert!(
                !tc.rendered_tile_caches.contains_key(&setup.handle),
                "{kind}"
            );
            assert!(
                app.world()
                    .resource::<TerrainTileQuadtree>()
                    .qt
                    .get(setup.handle)
                    .is_none(),
                "{kind}: its node is dropped"
            );
            assert!(
                app.world().get::<Deleted>(task).is_some(),
                "{kind}: its mesh task is cancelled"
            );
            assert!(
                app.world().get::<Deleted>(requester).is_some(),
                "{kind}: its DEM request is cancelled"
            );
        }
    }

    /// A tile with a mesh is pooled when it leaves the view, a re-mesh task
    /// in flight and its data included: drawn again, it needs no work.
    #[test]
    fn clear_caches_pools_a_drawn_tile_with_its_pending_task() {
        let mut app = new_app(Some(u64::MAX));
        let setup = setup(&mut app, 100);
        let (task, requester) = give_pending_task(&mut app, &setup, "construct");
        app.add_systems(Update, clear_caches);

        app.update();

        let tc = app.world().resource::<TileCacheManager>();
        assert!(tc.retained.contains_key(&setup.handle));
        assert!(app.world().get_entity(setup.rendered_tile_entity).is_ok());
        assert!(app.world().get::<Deleted>(task).is_none());
        assert!(app.world().get::<Deleted>(requester).is_none());
        assert!(!app.world().get::<Mesh>(setup.mesh_entity).unwrap().active);
    }
}

#[cfg(test)]
mod delete_layer_tests {
    use super::*;
    use bevy_app::{App, PreUpdate, Update};
    use navara_layer::LayerDescription;
    use navara_material::{Appearance, RasterMaterial};
    use navara_tile_component::{RasterTile, RasterTileQuadtree};

    use crate::raster::RasterTileCacheManager;

    fn raster_layer(layer_id: &str) -> TilesLayer {
        TilesLayer {
            layer_id: layer_id.to_string(),
            source_id: None,
            appearance: Some(Appearance::TerrainTile(RasterMaterial::default())),
            elevation_heatmap_config: None,
            hillshade_config: None,
        }
    }

    /// Deleting a middle raster layer must compact that slot out of the raster
    /// tile's `texture_fragment_entity_ids`, keeping the remaining layers aligned
    /// with the new sorted-layer order (the layer-ordering regression this guards).
    #[test]
    fn delete_layer_compacts_raster_texture_slots() {
        let mut app = App::new();
        app.insert_resource(TerrainTileQuadtree::new_with_linear_qt());

        // A raster tile carrying one texture entity per layer [A, B, C].
        let ea = app.world_mut().spawn_empty().id();
        let eb = app.world_mut().spawn_empty().id();
        let ec = app.world_mut().spawn_empty().id();

        let mut raster_qt = RasterTileQuadtree::new_with_linear_qt();
        raster_qt
            .qt
            .initialize_zero(&|(x, y, z)| RasterTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = raster_qt.qt.zero().unwrap().handle();
        raster_qt
            .qt
            .get_mut(handle)
            .unwrap()
            .texture_fragment_entity_ids = Some(vec![Some(ea), Some(eb), Some(ec)]);
        app.insert_resource(raster_qt);

        let mut raster_tc = RasterTileCacheManager::default();
        raster_tc.active_handles.insert(handle);
        app.insert_resource(raster_tc);

        // Layers A(0), B(1), C(2); delete the middle one (B).
        app.world_mut().spawn((raster_layer("A"), Order(0)));
        app.world_mut().spawn((raster_layer("B"), Order(1)));
        app.world_mut().spawn((raster_layer("C"), Order(2)));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("B".to_string()));

        app.add_systems(Update, delete_layer);
        app.update();

        let raster_qt = app.world().resource::<RasterTileQuadtree>();
        let tex = raster_qt
            .qt
            .get(handle)
            .unwrap()
            .texture_fragment_entity_ids
            .as_ref()
            .unwrap();

        // B's slot is gone; A and C keep their relative order, now at indices 0,1.
        assert_eq!(tex, &vec![Some(ea), Some(ec)]);
    }

    /// A raster layer deleted in the frame it spawned, before it has an
    /// `Order`, is torn down, and the other layers keep their slots.
    #[test]
    fn delete_layer_tears_down_a_layer_without_order() {
        let (mut app, handle, [ea, ec]) = slotted_app();
        app.world_mut().spawn((raster_layer("A"), Order(0)));
        let b = app.world_mut().spawn(raster_layer("B")).id();
        app.world_mut().spawn((raster_layer("C"), Order(1)));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("B".to_string()));

        app.update();

        assert!(app.world().get_entity(b).is_err(), "B is despawned");
        assert_eq!(
            slots(&app, handle),
            vec![Some(ea), Some(ec)],
            "A and C keep their slots"
        );
    }

    /// `delete_layer` and a raster tile with `N` texture slots, one entity each.
    fn slotted_app<const N: usize>() -> (App, TileHandle, [Entity; N]) {
        let mut app = App::new();
        app.insert_resource(TerrainTileQuadtree::new_with_linear_qt());
        let slots = [(); N].map(|_| app.world_mut().spawn_empty().id());
        let mut raster_qt = RasterTileQuadtree::new_with_linear_qt();
        raster_qt
            .qt
            .initialize_zero(&|(x, y, z)| RasterTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = raster_qt.qt.zero().unwrap().handle();
        raster_qt
            .qt
            .get_mut(handle)
            .unwrap()
            .texture_fragment_entity_ids = Some(slots.map(Some).to_vec());
        app.insert_resource(raster_qt);
        let mut raster_tc = RasterTileCacheManager::default();
        raster_tc.active_handles.insert(handle);
        app.insert_resource(raster_tc);
        app.add_systems(Update, delete_layer);
        (app, handle, slots)
    }

    fn slots(app: &App, handle: TileHandle) -> Vec<Option<Entity>> {
        app.world()
            .resource::<RasterTileQuadtree>()
            .qt
            .get(handle)
            .unwrap()
            .texture_fragment_entity_ids
            .clone()
            .unwrap()
    }

    /// A delete followed by an add of the same id in one task tears down the
    /// layer that was there, with its slot, and keeps the one just added.
    #[test]
    fn delete_layer_keeps_a_layer_of_the_same_id_added_after_the_delete() {
        let (mut app, handle, [ea, _, ec]) = slotted_app();
        // Spawned, then ordered, as in the engine: the layers without an
        // `Order` are iterated first.
        let [_, old_l, _] = [("A", 0), ("L", 1), ("C", 2)].map(|(id, order)| {
            let layer = app.world_mut().spawn(raster_layer(id)).id();
            app.world_mut().entity_mut(layer).insert(Order(order));
            layer
        });
        let new_l = app.world_mut().spawn(raster_layer("L")).id();
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("L".to_string()));

        app.update();

        assert!(app.world().get_entity(old_l).is_err(), "old L torn down");
        assert!(app.world().get_entity(new_l).is_ok(), "new L kept");
        assert_eq!(
            slots(&app, handle),
            vec![Some(ea), Some(ec)],
            "L's slot removed"
        );
    }

    /// A layer without an `Order` and an ordered one deleted in the same
    /// frame are both torn down, and only the ordered one's slot is removed.
    #[test]
    fn delete_layer_compacts_only_the_slots_of_ordered_layers() {
        let (mut app, handle, [ea, _, ec]) = slotted_app();
        let n = app.world_mut().spawn(raster_layer("N")).id();
        app.world_mut().spawn((raster_layer("A"), Order(0)));
        let b = app.world_mut().spawn((raster_layer("B"), Order(1))).id();
        app.world_mut().spawn((raster_layer("C"), Order(2)));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("N".to_string()));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("B".to_string()));

        app.update();

        assert!(app.world().get_entity(n).is_err(), "N torn down");
        assert!(app.world().get_entity(b).is_err(), "B torn down");
        assert_eq!(slots(&app, handle), vec![Some(ea), Some(ec)]);
    }

    /// A new tiles layer's `Order` is its index in `LayerDescStore`: a reset
    /// re-add (whose index the reset restored) goes back below the layers
    /// added after it, and a fresh add goes on top.
    #[test]
    fn add_order_gives_each_new_layer_its_stored_index() {
        let mut app = App::new();
        let mut store = LayerDescStore::new();
        for id in ["A", "B", "C"] {
            store.add(
                id.to_owned(),
                LayerDescription::Tiles(Box::new(raster_layer(id))),
            );
        }
        app.insert_resource(store);
        app.world_mut().spawn((raster_layer("B"), Order(1)));
        let re_added = app.world_mut().spawn(raster_layer("A")).id();
        let added = app.world_mut().spawn(raster_layer("C")).id();

        app.add_systems(Update, add_order_to_tiles_layer);
        app.update();

        assert_eq!(
            app.world().get::<Order>(re_added),
            Some(&Order(0)),
            "A below B"
        );
        assert_eq!(app.world().get::<Order>(added), Some(&Order(2)), "C on top");
    }

    /// A new tiles layer missing from `LayerDescStore` (deleted and added again
    /// in one task) takes a fresh index: unique, and below every layer added
    /// in a later frame.
    #[test]
    fn add_order_gives_a_layer_missing_from_the_store_a_fresh_index() {
        let mut app = App::new();
        let mut store = LayerDescStore::new();
        for id in ["A", "B"] {
            store.add(
                id.to_owned(),
                LayerDescription::Tiles(Box::new(raster_layer(id))),
            );
        }
        app.insert_resource(store);
        app.add_systems(Update, add_order_to_tiles_layer);
        let a = app.world_mut().spawn((raster_layer("A"), Order(0))).id();
        let b = app.world_mut().spawn(raster_layer("B")).id();
        let l = app.world_mut().spawn(raster_layer("L")).id();
        app.update();
        app.world_mut().resource_mut::<LayerDescStore>().add(
            "C".to_owned(),
            LayerDescription::Tiles(Box::new(raster_layer("C"))),
        );
        let c = app.world_mut().spawn(raster_layer("C")).id();
        app.update();

        let [a, b, l, c] = [a, b, l, c].map(|e| app.world().get::<Order>(e).unwrap().0);
        assert!(a < b && b < l && l < c, "A {a} < B {b} < L {l} < C {c}");
    }

    /// Deleting a middle layer must also compact raster tiles in the retention
    /// pool: they keep their quadtree node and fragments alive for a revisit, so
    /// a stale slot layout would resolve the deleted layer's texture for every
    /// layer after it once the camera returns. A revisited handle transiently
    /// sits in BOTH `active_handles` and `retained` (until
    /// `enforce_memory_budget` purges the retained entry) and must be compacted
    /// exactly once.
    #[test]
    fn delete_layer_compacts_retained_raster_tiles_exactly_once() {
        let mut app = App::new();
        app.insert_resource(TerrainTileQuadtree::new_with_linear_qt());

        // Root = retained-only tile; child (0,0,1) = revisited tile living in
        // both sets. Each carries one texture entity per layer [A, B, C].
        let init = |(x, y, z): (usize, usize, usize)| RasterTile::new(TileXYZ { x, y, z }, 0., 0.);
        let mut raster_qt = RasterTileQuadtree::new_with_linear_qt();
        raster_qt.qt.initialize_zero(&init);
        raster_qt.qt.initialize_children((0, 0, 0), &init);
        let retained_handle = raster_qt.qt.zero().unwrap().handle();
        let revisited_handle = raster_qt.qt.leaf((0, 0, 1)).unwrap().handle();

        let spawn_slots = |app: &mut App| -> Vec<Option<Entity>> {
            (0..3)
                .map(|_| Some(app.world_mut().spawn_empty().id()))
                .collect()
        };
        let retained_slots = spawn_slots(&mut app);
        let revisited_slots = spawn_slots(&mut app);
        raster_qt
            .qt
            .get_mut(retained_handle)
            .unwrap()
            .texture_fragment_entity_ids = Some(retained_slots.clone());
        raster_qt
            .qt
            .get_mut(revisited_handle)
            .unwrap()
            .texture_fragment_entity_ids = Some(revisited_slots.clone());
        app.insert_resource(raster_qt);

        let mut raster_tc = RasterTileCacheManager::default();
        raster_tc.active_handles.insert(revisited_handle);
        for handle in [retained_handle, revisited_handle] {
            raster_tc.retained.insert(
                handle,
                RetainedEntry {
                    retained_at: 0,
                    cost: TileCost::default(),
                },
            );
        }
        app.insert_resource(raster_tc);

        // Layers A(0), B(1), C(2); delete the middle one (B).
        app.world_mut().spawn((raster_layer("A"), Order(0)));
        app.world_mut().spawn((raster_layer("B"), Order(1)));
        app.world_mut().spawn((raster_layer("C"), Order(2)));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("B".to_string()));

        app.add_systems(Update, delete_layer);
        app.update();

        let raster_qt = app.world().resource::<RasterTileQuadtree>();
        for (name, handle, slots) in [
            ("retained", retained_handle, &retained_slots),
            ("revisited", revisited_handle, &revisited_slots),
        ] {
            let tex = raster_qt
                .qt
                .get(handle)
                .unwrap()
                .texture_fragment_entity_ids
                .as_ref()
                .unwrap();
            assert_eq!(
                tex,
                &vec![slots[0], slots[2]],
                "{name} tile: middle slot removed exactly once"
            );
        }
    }

    /// Two delete markers for the *same* layer in one frame must compact exactly
    /// one slot. Without sort+dedup of the index list, the duplicate index makes
    /// `idx - removed_idx` over-remove a slot (and underflow `usize` when the
    /// duplicated layer sits at index 0).
    #[test]
    fn delete_layer_handles_duplicate_markers_for_same_layer() {
        let mut app = App::new();
        app.insert_resource(TerrainTileQuadtree::new_with_linear_qt());

        let ea = app.world_mut().spawn_empty().id();
        let eb = app.world_mut().spawn_empty().id();
        let ec = app.world_mut().spawn_empty().id();

        let mut raster_qt = RasterTileQuadtree::new_with_linear_qt();
        raster_qt
            .qt
            .initialize_zero(&|(x, y, z)| RasterTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = raster_qt.qt.zero().unwrap().handle();
        raster_qt
            .qt
            .get_mut(handle)
            .unwrap()
            .texture_fragment_entity_ids = Some(vec![Some(ea), Some(eb), Some(ec)]);
        app.insert_resource(raster_qt);

        let mut raster_tc = RasterTileCacheManager::default();
        raster_tc.active_handles.insert(handle);
        app.insert_resource(raster_tc);

        // Delete the *first* layer (A, index 0) so a mishandled duplicate would
        // underflow `usize` on the second pass (0 - 1).
        app.world_mut().spawn((raster_layer("A"), Order(0)));
        app.world_mut().spawn((raster_layer("B"), Order(1)));
        app.world_mut().spawn((raster_layer("C"), Order(2)));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("A".to_string()));
        app.world_mut()
            .spawn(DeleteRasterTileLayerMarker("A".to_string()));

        app.add_systems(Update, delete_layer);
        app.update();

        let raster_qt = app.world().resource::<RasterTileQuadtree>();
        let tex = raster_qt
            .qt
            .get(handle)
            .unwrap()
            .texture_fragment_entity_ids
            .as_ref()
            .unwrap();

        // Exactly one slot (A) removed; B and C remain intact and in order.
        assert_eq!(tex, &vec![Some(eb), Some(ec)]);
    }

    /// The slot arrays `delete_layer` compacts, in this order: the hillshade
    /// array of a rendered terrain tile, the texture arrays of an active, an
    /// active-and-retained and a retained raster tile, and of a retained one
    /// last visited when only the first layer existed, and the hillshade
    /// array of a terrain tile requested but never rendered.
    const SLOT_ARRAYS: [&str; 6] = [
        "hillshade",
        "active",
        "active+retained",
        "retained",
        "short retained",
        "unrendered hillshade",
    ];

    /// Raster layers `L0..L{n}` added in order, each with one entity in every
    /// array of [`SLOT_ARRAYS`] (only `L0` in the short one), scheduled as
    /// `TilePlugin` does: `add_order_to_tiles_layer` then
    /// `insert_slots_of_ordered_layers` in `PreUpdate`, `delete_layer` in
    /// `Update`.
    struct SlotScene {
        app: App,
        /// The rendered terrain tile, then the unrendered one.
        terrain: [TileHandle; 2],
        /// The rendered terrain tile's `RenderedTile` entity.
        rendered: Entity,
        raster: [TileHandle; 4],
        /// `entities[array][layer]`
        entities: [Vec<Entity>; 6],
    }

    impl SlotScene {
        fn new(n: usize) -> Self {
            let mut app = App::new();
            let entities = [n, n, n, n, 1, n].map(|len| {
                (0..len)
                    .map(|_| app.world_mut().spawn_empty().id())
                    .collect::<Vec<_>>()
            });
            let slots = |a: &[Entity]| Some(a.iter().copied().map(Some).collect());

            let terrain_init =
                |(x, y, z): (usize, usize, usize)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.);
            let mut qt = TerrainTileQuadtree::new_with_linear_qt();
            qt.qt.initialize_zero(&terrain_init);
            qt.qt.initialize_children((0, 0, 0), &terrain_init);
            let terrain = [(0, 0, 0), (0, 0, 1)].map(|coords| qt.qt.leaf(coords).unwrap().handle());
            for (handle, ids) in terrain.iter().zip([&entities[0], &entities[5]]) {
                qt.qt.get_mut(*handle).unwrap().hillshade_entity_ids = slots(ids);
            }
            app.insert_resource(qt);
            let rendered = app
                .world_mut()
                .spawn((
                    RenderedTile {
                        tile_handle: terrain[0],
                        terrain_mesh_constructor: None,
                        terrain_mesh_upsampler: None,
                    },
                    Rendered,
                ))
                .id();

            let init =
                |(x, y, z): (usize, usize, usize)| RasterTile::new(TileXYZ { x, y, z }, 0., 0.);
            let mut raster_qt = RasterTileQuadtree::new_with_linear_qt();
            raster_qt.qt.initialize_zero(&init);
            raster_qt.qt.initialize_children((0, 0, 0), &init);
            let raster = [(0, 0, 0), (0, 0, 1), (1, 0, 1), (0, 1, 1)]
                .map(|coords| raster_qt.qt.leaf(coords).unwrap().handle());
            for (handle, ids) in raster.iter().zip(&entities[1..]) {
                raster_qt
                    .qt
                    .get_mut(*handle)
                    .unwrap()
                    .texture_fragment_entity_ids = slots(ids);
            }
            app.insert_resource(raster_qt);
            let mut raster_tc = RasterTileCacheManager::default();
            raster_tc.active_handles.extend([raster[0], raster[1]]);
            for handle in [raster[1], raster[2], raster[3]] {
                raster_tc.retained.insert(
                    handle,
                    RetainedEntry {
                        retained_at: 0,
                        cost: TileCost::default(),
                    },
                );
            }
            app.insert_resource(raster_tc);

            app.insert_resource(LayerDescStore::new());
            app.add_systems(
                PreUpdate,
                (add_order_to_tiles_layer, insert_slots_of_ordered_layers).chain(),
            );
            app.add_systems(Update, delete_layer);
            let mut scene = Self {
                app,
                terrain,
                rendered,
                raster,
                entities,
            };
            scene.add(&(0..n).collect::<Vec<_>>());
            scene
        }

        fn id(layer: usize) -> String {
            format!("L{layer}")
        }

        /// Adds layers in one frame, each at its stored order when it has one
        /// (a reset re-add), on top otherwise.
        fn add(&mut self, layers: &[usize]) {
            for &l in layers {
                let mut store = self.app.world_mut().resource_mut::<LayerDescStore>();
                if store.get_order(&Self::id(l)).is_none() {
                    store.add(
                        Self::id(l),
                        LayerDescription::Tiles(Box::new(raster_layer(&Self::id(l)))),
                    );
                }
                self.app.world_mut().spawn(raster_layer(&Self::id(l)));
            }
        }

        /// Spawns the delete markers of `layers`, torn down in the next frame.
        /// The stored order stays, as a reset restores it for the re-add.
        fn delete(&mut self, layers: &[usize]) {
            for &l in layers {
                self.app
                    .world_mut()
                    .spawn(DeleteRasterTileLayerMarker(Self::id(l)));
            }
        }

        fn frame(&mut self) {
            self.app.update();
        }

        /// The arrays of [`SLOT_ARRAYS`], in that order.
        fn arrays(&self) -> [Vec<Option<Entity>>; 6] {
            let qt = self.app.world().resource::<TerrainTileQuadtree>();
            let raster_qt = self.app.world().resource::<RasterTileQuadtree>();
            let [hill, unrendered] = self
                .terrain
                .map(|h| qt.qt.get(h).unwrap().hillshade_entity_ids.clone().unwrap());
            let [r0, r1, r2, r3] = self.raster.map(|h| {
                raster_qt
                    .qt
                    .get(h)
                    .unwrap()
                    .texture_fragment_entity_ids
                    .clone()
                    .unwrap()
            });
            [hill, r0, r1, r2, r3, unrendered]
        }

        /// Takes `Rendered` off the rendered terrain tile, or puts it back.
        fn set_rendered(&mut self, rendered: bool) {
            let mut tile = self.app.world_mut().entity_mut(self.rendered);
            if rendered {
                tile.insert(Rendered);
            } else {
                tile.remove::<Rendered>();
            }
        }

        /// Expected arrays: one slot per live layer in add order, holding the
        /// layer's original entity, or empty for a layer added again or one
        /// the array never held.
        fn expected(&self, live: &[usize], readded: &[usize]) -> [Vec<Option<Entity>>; 6] {
            std::array::from_fn(|a| {
                live.iter()
                    .map(|l| {
                        self.entities[a]
                            .get(*l)
                            .copied()
                            .filter(|_| !readded.contains(l))
                    })
                    .collect()
            })
        }
    }

    /// Resetting a middle layer (teardown, then the re-add at its stored
    /// order) leaves its hillshade slot empty in place on rendered terrain
    /// tiles, so the layers above keep theirs.
    #[test]
    fn reset_of_a_middle_layer_keeps_hillshade_slots_aligned() {
        let mut scene = SlotScene::new(3);
        scene.delete(&[1]);
        scene.frame();
        scene.add(&[1]);
        scene.frame();

        let [hill, ..] = scene.arrays();
        let [expected, ..] = scene.expected(&[0, 1, 2], &[1]);
        assert_eq!(hill, expected, "slot 1 empty, L2 keeps slot 2");
    }

    /// Resetting a middle layer leaves its texture slot empty in place on
    /// retained raster tiles, inserted once on a tile that is also active.
    #[test]
    fn reset_of_a_middle_layer_keeps_retained_raster_slots_aligned_once() {
        let mut scene = SlotScene::new(3);
        scene.delete(&[1]);
        scene.frame();
        scene.add(&[1]);
        scene.frame();

        let [_, _, both, retained, ..] = scene.arrays();
        let [_, _, expected_both, expected_retained, ..] = scene.expected(&[0, 1, 2], &[1]);
        assert_eq!(retained, expected_retained, "retained tile");
        assert_eq!(both, expected_both, "tile active and retained");
    }

    /// A terrain tile first rendered between a middle layer's teardown and
    /// its re-add holds the same slots as one rendered throughout: the layer
    /// above keeps its own hillshade entity, not the reset layer's old one.
    #[test]
    fn a_terrain_tile_rendered_during_a_reset_keeps_its_slots_aligned() {
        let mut scene = SlotScene::new(3);
        scene.set_rendered(false);
        scene.delete(&[1]);
        scene.frame();
        scene.set_rendered(true);
        scene.add(&[1]);
        scene.frame();

        let [hill, ..] = scene.arrays();
        let [expected, ..] = scene.expected(&[0, 1, 2], &[1]);
        assert_eq!(hill, expected, "slot 1 empty, L2 keeps slot 2");
    }

    /// Deleting a layer removes its hillshade slot from terrain tiles that
    /// hold one without being rendered (requested, or split before their
    /// mesh landed), and marks the removed requester `Deleted`.
    #[test]
    fn delete_layer_compacts_hillshade_slots_of_unrendered_terrain_tiles() {
        let mut scene = SlotScene::new(3);
        scene.delete(&[1]);
        scene.frame();

        let [.., unrendered] = scene.arrays();
        let [.., expected] = scene.expected(&[0, 2], &[]);
        assert_eq!(unrendered, expected, "L1's slot removed");
        let removed = scene.entities[5][1];
        assert!(
            scene.app.world().get::<Deleted>(removed).is_some(),
            "L1's requester marked Deleted"
        );
    }

    /// Deleting layers and adding them again at their stored orders restores
    /// every slot array (the deleted layers' slots empty, or appended by the
    /// request helpers when on top), whatever the layers, frames and order
    /// of the deletes and re-adds, with a layer added on top, another layer
    /// deleted in the frame of the re-add, or a tile rendered in between.
    #[test]
    fn deleting_and_readding_layers_at_their_order_restores_every_slot_array() {
        const N: usize = 4;
        #[derive(Debug, Clone, Copy)]
        enum Schedule {
            OneFrame,
            PerFrameAscending,
            PerFrameDescending,
            WithDeleteOf(usize),
            WithAddOnTop,
            /// The rendered terrain tile is not rendered at the teardown and
            /// is again at the re-add.
            RenderedInBetween,
        }
        let mut cases = 0;
        for subset in 1..(1u32 << N) {
            let reset: Vec<usize> = (0..N).filter(|l| subset & (1 << l) != 0).collect();
            let mut schedules = vec![
                Schedule::OneFrame,
                Schedule::PerFrameAscending,
                Schedule::PerFrameDescending,
                Schedule::WithAddOnTop,
                Schedule::RenderedInBetween,
            ];
            schedules.extend(
                (0..N)
                    .filter(|l| !reset.contains(l))
                    .map(Schedule::WithDeleteOf),
            );
            for schedule in schedules {
                let mut scene = SlotScene::new(N);
                let mut live: Vec<usize> = (0..N).collect();
                match schedule {
                    Schedule::PerFrameAscending | Schedule::PerFrameDescending => {
                        let mut steps = reset.clone();
                        if matches!(schedule, Schedule::PerFrameDescending) {
                            steps.reverse();
                        }
                        for &l in &steps {
                            scene.delete(&[l]);
                            scene.frame();
                        }
                        for &l in &steps {
                            scene.add(&[l]);
                            scene.frame();
                        }
                    }
                    _ => {
                        let flips = matches!(schedule, Schedule::RenderedInBetween);
                        if flips {
                            scene.set_rendered(false);
                        }
                        scene.delete(&reset);
                        scene.frame();
                        if flips {
                            scene.set_rendered(true);
                        }
                        scene.add(&reset);
                        if let Schedule::WithDeleteOf(other) = schedule {
                            scene.delete(&[other]);
                            live.retain(|l| *l != other);
                        }
                        if let Schedule::WithAddOnTop = schedule {
                            // No slot until the traversal appends it.
                            scene.add(&[N]);
                        }
                        scene.frame();
                    }
                }
                let expected = scene.expected(&live, &reset);
                for (name, (mut got, want)) in SLOT_ARRAYS
                    .iter()
                    .zip(scene.arrays().into_iter().zip(&expected))
                {
                    // The request helpers append the slots of the layers on top.
                    got.resize(got.len().max(want.len()), None);
                    assert_eq!(&got, want, "{name} array, reset {reset:?}, {schedule:?}");
                }
                cases += 1;
            }
        }
        // 15 subsets × 5 schedules, and one `WithDeleteOf` per layer a subset
        // leaves out: 4 × 3 + 6 × 2 + 4 × 1.
        assert_eq!(cases, 15 * 5 + 28, "cases run");
    }

    #[test]
    fn update_terrain_layer_applies_show_to_live_tile_meshes() {
        use navara_material::TerrainMaterial;

        let mut app = App::new();
        app.add_systems(Update, update_terrain_layer);

        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = qt.qt.zero().unwrap().handle();

        let layer_entity = app
            .world_mut()
            .spawn(TerrainLayer {
                layer_id: "terrain".into(),
                appearance: Some(TerrainMaterial::default()),
                ..Default::default()
            })
            .id();
        let mesh_entity = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                RasterTileInternalMaterial {
                    show_mesh: true,
                    ..Default::default()
                },
            ))
            .id();
        let marker_entity = app
            .world_mut()
            .spawn(UpdateTerrainLayerMarker {
                layer_id: "terrain".into(),
                material: TerrainMaterial {
                    show: false,
                    ..Default::default()
                },
            })
            .id();

        app.update();

        let material = app
            .world()
            .get::<RasterTileInternalMaterial>(mesh_entity)
            .unwrap();
        assert!(!material.show_mesh);
        let layer = app.world().get::<TerrainLayer>(layer_entity).unwrap();
        assert!(!layer.appearance.as_ref().unwrap().show);
        assert!(app.world().get_entity(marker_entity).is_err());
    }

    /// Deleting the terrain layer must reset every rendered tile so the forced
    /// re-traversal re-bakes the globe against the current terrain (or the flat
    /// ellipsoid): the `TerrainLayer` + `RenderedTile` are despawned, the tile's
    /// cache entries are dropped, its old mesh is marked `Deleted`, the quadtree
    /// tile is KEPT (roots must survive) with `terrain_data` cleared, the
    /// per-tile terrain info is removed, and `force_update` is set.
    #[test]
    fn sync_terrain_layer_changes_resets_tiles_on_delete() {
        use crate::tile::tile_cache_manager::RenderedTileCache;

        let mut app = App::new();
        app.insert_resource(BufferStore::default());
        app.init_resource::<crate::raster::RasterResolveRevision>();
        // Default (WebMercator) globe: deleting an ellipsoid terrain keeps the
        // scheme, so the scheme-fallback path does not drain the tiling here.
        app.insert_resource(navara_globe::Globe::default());

        // A globe tile in the terrain quadtree.
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = qt.qt.zero().unwrap().handle();
        app.insert_resource(qt);

        // Per-tile terrain info present; the reset must drop it.
        let mut terrain_qt = TerrainInformationQuadtree::new_with_linear_qt();
        terrain_qt
            .qt
            .initialize_zero(&|_c| TerrainInformation::new());
        app.insert_resource(terrain_qt);

        // A rendered tile with a baked mesh entity tracked by the cache
        // manager, holding a drape the last frame did not draw.
        app.init_resource::<MemoryLedger>();
        let mesh_entity = app
            .world_mut()
            .spawn(UndrawnGpuCost {
                bytes: 500,
                since: 1,
            })
            .id();
        let rendered_tile_entity = app
            .world_mut()
            .spawn(RenderedTile {
                tile_handle: handle,
                ..Default::default()
            })
            .id();
        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            handle,
            RenderedTileCache {
                rendered_tile_entity,
                ready_parent_tile_handle: None,
                layer_parents: None,
                mesh_entity: Some(mesh_entity),
                mesh_prepared: true,
                needs_material_update: false,
                prefetched: false,
            },
        );
        tc.requested_tile_caches.insert(handle);
        app.insert_resource(tc);

        // The terrain layer being torn down, plus its teardown marker.
        app.world_mut().spawn(TerrainLayer {
            layer_id: "t".into(),
            source_id: None,
            terrain_type: navara_layer::TerrainDataType::Ellipsoid,
            appearance: None,
        });
        app.world_mut().spawn(DeleteTerrainLayerMarker {
            layer_id: "t".to_string(),
            reset: false,
        });

        app.add_systems(Update, sync_terrain_layer_changes);
        app.update();

        // TerrainLayer + RenderedTile despawned.
        assert_eq!(
            app.world_mut()
                .query::<&TerrainLayer>()
                .iter(app.world())
                .count(),
            0,
        );
        assert_eq!(
            app.world_mut()
                .query::<&RenderedTile>()
                .iter(app.world())
                .count(),
            0,
        );

        let tc = app.world().resource::<TileCacheManager>();
        assert!(!tc.rendered_tile_caches.contains_key(&handle));
        assert!(!tc.requested_tile_caches.contains(&handle));
        assert!(tc.force_update, "a re-traversal must be forced");

        // Quadtree tile kept (roots must survive); per-tile terrain info removed.
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.get(handle).is_some());
        assert!(qt.qt.get(handle).unwrap().terrain_data.is_none());
        let terrain_qt = app.world().resource::<TerrainInformationQuadtree>();
        assert!(terrain_qt.qt.get(handle).is_none());

        // Old mesh entity marked for removal, its undrawn drape out of the
        // ledger.
        assert!(app.world().get::<Deleted>(mesh_entity).is_some());
        assert!(app.world().get::<UndrawnGpuCost>(mesh_entity).is_none());
        assert_eq!(app.world().resource::<MemoryLedger>().undrawn_gpu_bytes, 0);
    }

    /// The reset drops the pool entries and the visited records of the tiles
    /// it tears down: nothing walks them afterwards, so an entry left behind
    /// would count as evictable memory that does not exist.
    #[test]
    fn sync_terrain_layer_changes_drops_the_pooled_and_visited_tiles_it_resets() {
        use crate::tile::tile_cache_manager::RenderedTileCache;

        let mut app = App::new();
        app.insert_resource(BufferStore::default());
        app.init_resource::<crate::raster::RasterResolveRevision>();
        app.insert_resource(navara_globe::Globe::default());
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let pooled = qt.qt.zero().unwrap().handle();
        let visited = qt
            .qt
            .initialize_children((0, 0, 0), &|(x, y, z)| {
                TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
            })
            .unwrap()[0];
        app.insert_resource(qt);
        app.insert_resource(TerrainInformationQuadtree::new_with_linear_qt());
        let mut tc = TileCacheManager::default();
        for handle in [pooled, visited] {
            let rendered_tile_entity = app
                .world_mut()
                .spawn(RenderedTile {
                    tile_handle: handle,
                    ..Default::default()
                })
                .id();
            tc.rendered_tile_caches.insert(
                handle,
                RenderedTileCache {
                    rendered_tile_entity,
                    ready_parent_tile_handle: None,
                    layer_parents: None,
                    mesh_entity: None,
                    mesh_prepared: true,
                    needs_material_update: false,
                    prefetched: false,
                },
            );
        }
        tc.retained.insert(
            pooled,
            RetainedEntry {
                retained_at: 0,
                cost: TileCost { cpu: 0, gpu_est: 1 },
            },
        );
        tc.active_handles.insert(visited);
        app.insert_resource(tc);
        app.world_mut().spawn(TerrainLayer {
            layer_id: "t".into(),
            source_id: None,
            terrain_type: navara_layer::TerrainDataType::Ellipsoid,
            appearance: None,
        });
        app.world_mut().spawn(DeleteTerrainLayerMarker {
            layer_id: "t".to_string(),
            reset: false,
        });

        app.add_systems(Update, sync_terrain_layer_changes);
        app.update();

        let tc = app.world().resource::<TileCacheManager>();
        assert!(tc.retained.is_empty());
        assert!(!tc.active_handles.contains(&visited));
    }

    /// Adding (or re-adding) a terrain layer while flat tiles are already
    /// rendered must ALSO reset them, so they re-bake against the newly-present
    /// terrain instead of keeping their (flat) geometry. The layer itself is kept
    /// (only a delete marker despawns a layer).
    #[test]
    fn sync_terrain_layer_changes_resets_tiles_on_add() {
        use crate::tile::tile_cache_manager::RenderedTileCache;

        let mut app = App::new();
        app.insert_resource(BufferStore::default());
        app.init_resource::<crate::raster::RasterResolveRevision>();
        // An add keeps the scheme (fallback only fires on the last delete).
        app.insert_resource(navara_globe::Globe::default());

        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = qt.qt.zero().unwrap().handle();
        app.insert_resource(qt);

        let mut terrain_qt = TerrainInformationQuadtree::new_with_linear_qt();
        terrain_qt
            .qt
            .initialize_zero(&|_c| TerrainInformation::new());
        app.insert_resource(terrain_qt);

        let mesh_entity = app.world_mut().spawn_empty().id();
        let rendered_tile_entity = app
            .world_mut()
            .spawn(RenderedTile {
                tile_handle: handle,
                ..Default::default()
            })
            .id();
        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            handle,
            RenderedTileCache {
                rendered_tile_entity,
                ready_parent_tile_handle: None,
                layer_parents: None,
                mesh_entity: Some(mesh_entity),
                mesh_prepared: true,
                needs_material_update: false,
                prefetched: false,
            },
        );
        app.insert_resource(tc);

        // A freshly-added terrain layer, with NO delete marker.
        app.world_mut().spawn(TerrainLayer {
            layer_id: "t".into(),
            source_id: None,
            terrain_type: navara_layer::TerrainDataType::Ellipsoid,
            appearance: None,
        });

        app.add_systems(Update, sync_terrain_layer_changes);
        app.update();

        // The added layer is KEPT; the rendered tile is reset for a re-bake.
        assert_eq!(
            app.world_mut()
                .query::<&TerrainLayer>()
                .iter(app.world())
                .count(),
            1,
        );
        assert_eq!(
            app.world_mut()
                .query::<&RenderedTile>()
                .iter(app.world())
                .count(),
            0,
        );
        let tc = app.world().resource::<TileCacheManager>();
        assert!(!tc.rendered_tile_caches.contains_key(&handle));
        assert!(tc.force_update);
        assert!(app.world().get::<Deleted>(mesh_entity).is_some());
    }

    /// Adding a terrain layer whose source uses a DIFFERENT tiling scheme than the
    /// current globe (e.g. switching to geographic quantized-mesh from a
    /// WebMercator globe) must rebuild the tiling: drop the old-scheme tiles and
    /// re-seed the roots for the new scheme. Each tile bakes its extent from the
    /// scheme at creation, so kept tiles would otherwise render with wrong extents.
    #[test]
    fn init_globe_tiling_rebuilds_on_scheme_change() {
        use navara_core::TilingScheme;

        let mut app = App::new();
        app.insert_resource(BufferStore::default());
        app.init_resource::<crate::raster::RasterResolveRevision>();
        // Globe starts at the default WebMercator scheme.
        app.insert_resource(navara_globe::Globe::default());

        // Seed a WebMercator root plus a subdivided child (proves the drain).
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt.initialize_leaf((0, 0, 0), &|(x, y, z)| {
            TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
        });
        qt.qt.initialize_leaf((0, 0, 1), &|(x, y, z)| {
            TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
        });
        app.insert_resource(qt);

        // A geographic quantized-mesh source, referenced by a new terrain layer.
        let mut source_store = navara_source::SourceStore::new();
        source_store.add(
            "s".to_string(),
            navara_source::Source::QuantizedMesh(navara_source::QuantizedMeshSource {
                source_id: "s".to_string(),
                url: String::new(),
                tiling_scheme: TilingScheme::Geographic { tms: true },
                request_vertex_normals: false,
                request_water_mask: false,
                token: None,
                min_zoom: 0,
                max_zoom: 14,
                overscaled_max_zoom: 14,
            }),
        );
        app.insert_resource(source_store);

        app.world_mut().spawn(navara_layer::TerrainLayer {
            layer_id: "t".into(),
            source_id: Some("s".into()),
            terrain_type: navara_layer::TerrainDataType::QuantizedMesh,
            appearance: None,
        });

        app.add_systems(Update, init_globe_tiling);
        app.update();

        // Globe adopts the geographic scheme.
        assert!(
            app.world()
                .resource::<navara_globe::Globe>()
                .tiling_scheme
                .is_geographic()
        );

        let qt = app.world().resource::<TerrainTileQuadtree>();
        // Geographic roots (0,0,0) + (1,0,0) are seeded...
        assert!(qt.qt.leaf((0, 0, 0)).is_some());
        assert!(qt.qt.leaf((1, 0, 0)).is_some());
        // ...and the stale subdivided WebMercator tile was drained.
        assert!(qt.qt.leaf((0, 0, 1)).is_none());
        // The flip switches raster layers to baked drape slots, so the resolve
        // revision must bump or `snapshot_raster_bake_inputs` keeps the stale
        // (empty) pre-flip snapshot and every raster layer resolves transparent.
        assert_ne!(
            app.world()
                .resource::<crate::raster::RasterResolveRevision>()
                .0,
            0,
        );
    }

    /// Seeds a geographic globe + tile and a terrain layer (added a frame earlier),
    /// then deletes it with the given `reset` flag. Returns the app after the delete
    /// frame so callers can assert on the scheme / tiling.
    fn run_last_terrain_delete(reset: bool) -> App {
        let mut app = drawn_geographic_terrain();
        app.world_mut().spawn(DeleteTerrainLayerMarker {
            layer_id: "t".to_string(),
            reset,
        });
        app.update();
        app
    }

    /// The frame of a user delete of the drawn terrain `"t"` in which another
    /// terrain `"t1"` is added, and also deleted when `t1_deleted`.
    fn run_last_terrain_delete_with_add(t1_deleted: bool) -> App {
        let mut app = drawn_geographic_terrain();
        app.world_mut().spawn(TerrainLayer {
            layer_id: "t1".into(),
            source_id: Some("s".into()),
            terrain_type: navara_layer::TerrainDataType::QuantizedMesh,
            appearance: None,
        });
        app.world_mut().spawn(DeleteTerrainLayerMarker {
            layer_id: "t".to_string(),
            reset: false,
        });
        if t1_deleted {
            app.world_mut().spawn(DeleteTerrainLayerMarker {
                layer_id: "t1".to_string(),
                reset: false,
            });
        }
        app.update();
        app
    }

    /// A geographic globe with a root tile and the terrain layer `"t"` added a
    /// frame earlier.
    fn drawn_geographic_terrain() -> App {
        use navara_core::TilingScheme;

        let mut app = App::new();
        app.insert_resource(BufferStore::default());
        app.init_resource::<crate::raster::RasterResolveRevision>();

        let globe = navara_globe::Globe {
            tiling_scheme: TilingScheme::Geographic { tms: true },
            ..Default::default()
        };
        app.insert_resource(globe);

        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt.initialize_leaf((0, 0, 0), &|(x, y, z)| {
            TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
        });
        app.insert_resource(qt);

        let mut terrain_qt = TerrainInformationQuadtree::new_with_linear_qt();
        terrain_qt
            .qt
            .initialize_zero(&|_c| TerrainInformation::new());
        app.insert_resource(terrain_qt);

        app.insert_resource(TileCacheManager::default());
        app.add_systems(Update, sync_terrain_layer_changes);

        // The terrain layer, added a frame earlier: the first update clears its
        // `Added` flag (a true delete acts on a layer that is no longer `Added`).
        app.world_mut().spawn(TerrainLayer {
            layer_id: "t".into(),
            source_id: Some("s".into()),
            terrain_type: navara_layer::TerrainDataType::QuantizedMesh,
            appearance: None,
        });
        app.update();
        app
    }

    /// A TRUE user delete of the last terrain layer whose source used a non-default
    /// scheme (geographic) must restore the default WebMercator scheme and drain the
    /// geographic tiling so `init_globe_tiling` re-seeds the WM roots — otherwise a
    /// terrain-less map keeps traversing the wrong (geographic) roots.
    #[test]
    fn sync_terrain_layer_changes_restores_default_scheme_on_user_delete() {
        let app = run_last_terrain_delete(false);

        let globe = app.world().resource::<navara_globe::Globe>();
        assert_eq!(
            globe.tiling_scheme,
            navara_globe::Globe::default().tiling_scheme,
        );
        // The whole geographic tiling was drained (re-seeded by `init_globe_tiling`).
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.leaf((0, 0, 0)).is_none(), "geographic tiling drained");
        assert!(app.world().resource::<TileCacheManager>().force_update);
        // Raster layers switch from baked back to direct drape slots on the
        // scheme fallback; the resolve revision must reflect that.
        assert_ne!(
            app.world()
                .resource::<crate::raster::RasterResolveRevision>()
                .0,
            0,
        );
    }

    /// A source switch's delete half (marker `reset: true`) must NOT fall back to
    /// the default scheme: a re-add with the new source is queued, so flipping to
    /// the default here would force an extra full-tiling rebuild and buffer churn.
    #[test]
    fn sync_terrain_layer_changes_keeps_scheme_on_reset_delete() {
        use navara_core::TilingScheme;

        let app = run_last_terrain_delete(true);

        let globe = app.world().resource::<navara_globe::Globe>();
        assert_eq!(
            globe.tiling_scheme,
            TilingScheme::Geographic { tms: true },
            "a reset teardown keeps the scheme for the queued re-add",
        );
        // The tiling is not drained by the scheme fallback (rendered-tile reset only
        // touches rendered tiles; this seeded root is untouched).
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(
            qt.qt.leaf((0, 0, 0)).is_some(),
            "tiling kept for the re-add"
        );
    }

    /// A terrain added and deleted in the frame that deletes the last terrain
    /// leaves no terrain, so the globe falls back to the default scheme and the
    /// geographic tiling is drained.
    #[test]
    fn sync_terrain_layer_changes_restores_default_scheme_when_a_terrain_comes_and_goes() {
        let app = run_last_terrain_delete_with_add(true);

        assert_eq!(
            app.world().resource::<navara_globe::Globe>().tiling_scheme,
            navara_globe::Globe::default().tiling_scheme,
        );
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.leaf((0, 0, 0)).is_none(), "geographic tiling drained");
    }

    /// A terrain added in the frame that deletes the last one remains, so the
    /// scheme is left for `init_globe_tiling` to take from its source.
    #[test]
    fn sync_terrain_layer_changes_keeps_scheme_when_an_added_terrain_remains() {
        use navara_core::TilingScheme;

        let app = run_last_terrain_delete_with_add(false);

        assert_eq!(
            app.world().resource::<navara_globe::Globe>().tiling_scheme,
            TilingScheme::Geographic { tms: true },
        );
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.leaf((0, 0, 0)).is_some(), "tiling kept");
    }
}

#[cfg(test)]
mod remesh_tests {
    use super::*;
    use crate::tile::tile_cache_manager::RenderedTileCache;
    use bevy_app::{App, Update};
    use bevy_ecs::system::RunSystemOnce;
    use navara_data_requester::DataRequesterExtension;
    use navara_frame::FramePlugin;
    use navara_geometry::TransferableGeometry;
    use navara_source::SourceStore;
    use navara_tile_component::{RasterDEMData, TerrainDataRequesterMarker};

    /// Register the raster-DEM terrain source `"dem"` with the given zoom
    /// bounds (`max_zoom` is the deepest fetched level; the band past it, up
    /// to `overscaled_max_zoom`, is upsampled).
    fn add_raster_dem_source(app: &mut App, max_zoom: usize, overscaled_max_zoom: usize) {
        app.world_mut().resource_mut::<SourceStore>().add(
            "dem".to_string(),
            navara_source::Source::RasterDem(navara_source::RasterDemSource {
                source_id: "dem".to_string(),
                url: "https://example.com/{z}/{x}/{y}.png".to_string(),
                tms: false,
                elevation_decoder: navara_core::ElevationDecoder::default(),
                tile_size: 256,
                min_zoom: 0,
                max_zoom,
                overscaled_max_zoom,
            }),
        );
    }

    /// A raster-DEM terrain fetchable up to `max_zoom` with no overscale band,
    /// plus the terrain layer that uses it.
    fn spawn_raster_dem_terrain(app: &mut App, max_zoom: usize) {
        add_raster_dem_source(app, max_zoom, max_zoom);
        app.world_mut().spawn(TerrainLayer {
            layer_id: "terrain".to_string(),
            source_id: Some("dem".to_string()),
            terrain_type: navara_layer::TerrainDataType::RasterDEM,
            appearance: None,
        });
    }

    struct Setup {
        rendered_tile_entity: Entity,
        mesh_entity: Entity,
        handle: TileHandle,
        old_vertices: navara_buffer_store::Handle,
    }

    /// A tile that already renders an UPSAMPLED mesh (`Rendered`, mesh entity
    /// live) whose own DEM request has just succeeded.
    fn setup_upsampled_tile_with_landed_dem(app: &mut App) -> Setup {
        setup_upsampled_tile_with_landed_dem_at(app, None)
    }

    /// As above for a tile at `coords` rather than the root — the overscale
    /// band starts past `max_zoom`, so a band tile is never the root.
    fn setup_upsampled_tile_with_landed_dem_at(
        app: &mut App,
        coords: Option<(usize, usize, usize)>,
    ) -> Setup {
        spawn_raster_dem_terrain(app, 8);

        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = match coords {
            Some(c) => qt
                .qt
                .initialize_leaf(c, &|(x, y, z)| {
                    TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                })
                .unwrap(),
            None => qt.qt.zero().unwrap().handle(),
        };

        let (old_vertices, old_indices, old_uvs, old_heights, bytes) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![0.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![0.; 6]),
                buf.new_f32(vec![0.; 3]),
                buf.new_u8(vec![0; 16]),
            )
        };

        let mut requester = DataRequester::new(
            bytes,
            "https://example.com/0/0/0.png".to_string(),
            DataRequesterExtension::Png,
        );
        requester.status = DataRequesterStatus::Success;
        let requester = app
            .world_mut()
            .spawn((TerrainDataRequesterMarker(handle), requester))
            .id();

        {
            let tile = qt.qt.get_mut(handle).unwrap();
            tile.upsampled = true;
            tile.cached_mesh_handle = Some(CachedMeshHandle {
                vertices: old_vertices,
                indices: old_indices,
                uvs: old_uvs,
                heights: Some(old_heights),
                normals: None,
                watermask: None,
            });
            tile.terrain_data = Some(Box::new(RasterDEMData {
                data_requester_entity_id: Some(requester),
                ..Default::default()
            }));
        }

        let mesh_entity = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                Mesh {
                    fill_quadrants: 1 << 3,
                    vertices: old_vertices,
                    uvs: old_uvs,
                    indices: old_indices,
                    active: true,
                    render_order: 0,
                    aabb: Aabb::default(),
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    heights: None,
                    skirt_heights: None,
                    min_height: 0.,
                    max_height: 0.,
                    watermask: None,
                },
                Transform::default(),
            ))
            .id();

        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                Rendered,
            ))
            .id();

        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            handle,
            RenderedTileCache {
                mesh_entity: Some(mesh_entity),
                ready_parent_tile_handle: None,
                layer_parents: None,
                rendered_tile_entity,
                mesh_prepared: true,
                needs_material_update: false,
                prefetched: false,
            },
        );
        tc.is_updated_in_this_frame = true;
        app.insert_resource(tc);
        app.insert_resource(qt);

        Setup {
            rendered_tile_entity,
            mesh_entity,
            handle,
            old_vertices,
        }
    }

    fn new_app() -> App {
        let mut app = App::new();
        app.add_plugins(FramePlugin);
        app.init_resource::<BufferStore>();
        app.init_resource::<ReserveEstimates>();
        app.init_resource::<MemoryLedger>();
        app.init_resource::<navara_event_store::EventStore>();
        app.insert_resource(TerrainInformationQuadtree::new_with_linear_qt());
        app.insert_resource(navara_globe::Globe::default());
        app.insert_resource(SourceStore::default());
        app
    }

    /// A rendered overscale-band tile showing a mesh clipped from level
    /// `source_z`, three levels below a root that carries real data. Its own
    /// parent is upsampled, so the nearest real ancestor is two levels up.
    /// Being in the band it never fetches a DEM of its own. Returns its
    /// rendered-tile entity.
    fn setup_band_tile_upsampled_from(app: &mut App, source_z: usize) -> Entity {
        // Fetchable down to the leaf's parent; the leaf itself is in the band.
        setup_tile_upsampled_from(app, source_z, 2, 8)
    }

    /// As above, with the source's zoom bounds spelled out: the leaf is in the
    /// band only past `max_zoom`.
    fn setup_tile_upsampled_from(
        app: &mut App,
        source_z: usize,
        max_zoom: usize,
        overscaled_max_zoom: usize,
    ) -> Entity {
        add_raster_dem_source(app, max_zoom, overscaled_max_zoom);
        app.world_mut().spawn(TerrainLayer {
            layer_id: "terrain".to_string(),
            source_id: Some("dem".to_string()),
            terrain_type: navara_layer::TerrainDataType::RasterDEM,
            appearance: None,
        });

        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        for coords in [(0, 0, 1), (0, 0, 2), (0, 0, 3)] {
            qt.qt
                .initialize_leaf(coords, &|(x, y, z)| {
                    TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                })
                .unwrap();
        }
        let band = qt.qt.leaf((0, 0, 3)).unwrap().handle();

        let mesh_handle = |app: &mut App| {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            CachedMeshHandle {
                vertices: buf.new_f32(vec![0.; 9]),
                indices: buf.new_u32(vec![0, 1, 2]),
                uvs: buf.new_f32(vec![0.; 6]),
                heights: Some(buf.new_f32(vec![0.; 3])),
                normals: None,
                watermask: None,
            }
        };
        // The top two levels hold real meshes and the third an upsampled one,
        // so the leaf's nearest real ancestor is two levels up.
        for (coords, upsampled) in [((0, 0, 0), false), ((0, 0, 1), false), ((0, 0, 2), true)] {
            let mesh = mesh_handle(app);
            let handle = qt.qt.leaf(coords).unwrap().handle();
            let tile = qt.qt.get_mut(handle).unwrap();
            tile.upsampled = upsampled;
            tile.cached_mesh_handle = Some(mesh);
        }
        {
            let mesh = mesh_handle(app);
            let tile = qt.qt.get_mut(band).unwrap();
            tile.upsampled = true;
            tile.upsample_source_z = Some(source_z);
            tile.cached_mesh_handle = Some(mesh);
        }

        let mesh_entity = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle: band,
                    ready_parent_tile_handle: None,
                },
                Mesh {
                    fill_quadrants: 0,
                    vertices: 0,
                    uvs: 0,
                    indices: 0,
                    active: true,
                    render_order: 0,
                    aabb: Aabb::default(),
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    heights: None,
                    skirt_heights: None,
                    min_height: 0.,
                    max_height: 0.,
                    watermask: None,
                },
                Transform::default(),
            ))
            .id();

        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: band,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                Rendered,
            ))
            .id();

        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            band,
            RenderedTileCache {
                mesh_entity: Some(mesh_entity),
                ready_parent_tile_handle: None,
                layer_parents: None,
                rendered_tile_entity,
                mesh_prepared: true,
                needs_material_update: false,
                prefetched: false,
            },
        );
        tc.is_updated_in_this_frame = true;
        app.insert_resource(tc);
        app.insert_resource(qt);

        rendered_tile_entity
    }

    fn constructor_entities(app: &mut App) -> Vec<Entity> {
        let mut q = app
            .world_mut()
            .query_filtered::<Entity, With<ConstructTerrainMeshMarker>>();
        q.iter(app.world()).collect()
    }

    fn mesh_entity_count(app: &mut App) -> usize {
        let mut q = app
            .world_mut()
            .query_filtered::<Entity, With<TileMeshMarker>>();
        q.iter(app.world()).count()
    }

    fn upsampler_entities(app: &mut App) -> Vec<Entity> {
        let mut q = app
            .world_mut()
            .query_filtered::<Entity, (With<UpsampleTerrainMeshMarker>, Without<Deleted>)>();
        q.iter(app.world()).collect()
    }

    /// Run a frame with nothing to update, so the rendered tiles a setup
    /// spawned are no longer new (`Added`) to `transfer_mesh`.
    fn settle_new_tiles(app: &mut App) {
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = false;
        app.update();
    }

    /// Run a frame in which `transfer_mesh` revisits its tiles.
    fn update_tiles(app: &mut App) {
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;
        app.update();
    }

    /// The worker hands back `upsampler`'s mesh; returns its vertex buffer.
    fn complete_upsample(app: &mut App, upsampler: Entity) -> navara_buffer_store::Handle {
        let (vertices, indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![1.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![1.; 6]),
                buf.new_f32(vec![1.; 3]),
            )
        };
        app.world_mut()
            .entity_mut(upsampler)
            .insert(UpsampleTerrainMeshResult {
                geometry: TransferableGeometry {
                    vertices,
                    uvs,
                    indices,
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    skirt_heights: None,
                },
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            });
        vertices
    }

    fn rendered_tile(app: &App, entity: Entity) -> &RenderedTile {
        app.world().get::<RenderedTile>(entity).unwrap()
    }

    fn remesh_pending(app: &App, entity: Entity) -> bool {
        app.world().get::<RemeshPending>(entity).is_some()
    }

    fn cached_vertices(app: &App, handle: TileHandle) -> navara_buffer_store::Handle {
        app.world()
            .resource::<TerrainTileQuadtree>()
            .qt
            .get(handle)
            .unwrap()
            .cached_mesh_handle
            .as_ref()
            .unwrap()
            .vertices
    }

    /// Upsample-first, second half: a tile already `Rendered` with an
    /// upsampled mesh must be re-meshed once its own DEM lands — the query
    /// must not skip `Rendered` tiles.
    #[test]
    fn transfer_mesh_rebuilds_rendered_upsampled_tile_when_dem_lands() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());

        // --- Phase A: the landed DEM starts a construct task ---
        app.update();
        let constructors = constructor_entities(&mut app);
        assert_eq!(
            constructors.len(),
            1,
            "a Rendered upsampled tile with landed DEM spawns a construct task"
        );
        let rendered = app
            .world()
            .get::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap();
        assert_eq!(rendered.terrain_mesh_constructor, Some(constructors[0]));

        // --- Phase B: the worker result replaces the mesh in place ---
        let (vertices, indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![1.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![1.; 6]),
                buf.new_f32(vec![1.; 3]),
            )
        };
        app.world_mut()
            .entity_mut(constructors[0])
            .insert(ConstructTerrainMeshResult {
                geometry: TransferableGeometry {
                    vertices,
                    uvs,
                    indices,
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    skirt_heights: None,
                },
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            });
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;
        app.update();

        let mesh = app.world().get::<Mesh>(setup.mesh_entity).unwrap();
        assert_eq!(mesh.vertices, vertices, "geometry rewritten in place");
        assert!(mesh.active, "activation state survives the swap");
        assert_eq!(mesh.fill_quadrants, 1 << 3, "fill mode survives the swap");
        assert_eq!(
            app.world()
                .resource::<navara_event_store::EventStore>()
                .mesh_geometry_replaced,
            vec![setup.mesh_entity],
            "the swap is reported as a geometry-only replacement"
        );
        assert!(
            app.world().get::<TileCost>(setup.mesh_entity).is_some(),
            "swapped geometry is re-costed"
        );
        let tc = app.world().resource::<TileCacheManager>();
        assert_eq!(
            tc.rendered_tile_caches[&setup.handle].mesh_entity,
            Some(setup.mesh_entity),
            "no second mesh entity is spawned"
        );
        let qt = app.world().resource::<TerrainTileQuadtree>();
        let tile = qt.qt.get(setup.handle).unwrap();
        assert!(!tile.upsampled, "the tile now holds real terrain");
        assert_eq!(tile.cached_mesh_handle.as_ref().unwrap().vertices, vertices);
        let buf = app.world().resource::<BufferStore>();
        assert!(
            buf.get(&setup.old_vertices).is_none(),
            "the upsampled buffers are freed"
        );
        assert!(buf.get(&vertices).is_some());
        let rendered = app
            .world()
            .get::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap();
        assert_eq!(rendered.terrain_mesh_constructor, None);
        assert!(
            app.world()
                .get::<RemeshPending>(setup.rendered_tile_entity)
                .is_none(),
            "the re-mesh flag is cleared once the real mesh is transferred"
        );
    }

    /// The geometry swapped in place is re-costed with the drape the frontend
    /// reported: an undrawn drape stays out of the tile's cost, undrawn since
    /// the same frame.
    #[test]
    fn transfer_mesh_keeps_an_undrawn_drape_out_of_the_swapped_cost() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        TerrainCosts::new(7, 500, Some(1))
            .insert_now(&mut app.world_mut().entity_mut(setup.mesh_entity));
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());
        app.update();
        let constructor = constructor_entities(&mut app)[0];
        let (vertices, indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![1.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![1.; 6]),
                buf.new_f32(vec![1.; 3]),
            )
        };
        app.world_mut()
            .entity_mut(constructor)
            .insert(ConstructTerrainMeshResult {
                geometry: TransferableGeometry {
                    vertices,
                    uvs,
                    indices,
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    skirt_heights: None,
                },
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            });
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;

        app.update();

        let world = app.world();
        assert_eq!(
            world.get::<Mesh>(setup.mesh_entity).unwrap().vertices,
            vertices,
            "geometry swapped in place"
        );
        let gpu = *world.get::<TerrainTileGpuCost>(setup.mesh_entity).unwrap();
        assert_ne!(gpu.geometry, 7, "the swapped geometry is re-costed");
        assert_eq!(gpu.drape, 500);
        assert_eq!(
            world.get::<TileCost>(setup.mesh_entity).unwrap().gpu_est,
            gpu.geometry
        );
        let undrawn = *world.get::<UndrawnGpuCost>(setup.mesh_entity).unwrap();
        assert_eq!((undrawn.bytes, undrawn.since), (500, 1));
        assert_eq!(world.resource::<MemoryLedger>().undrawn_gpu_bytes, 500);
    }

    /// An upsample task that failed (and was despawned by the worker plugin)
    /// must not leave a dangling reference: the tile drops it, stops counting
    /// as upsamplable, and a later teardown does not panic on it.
    #[test]
    fn transfer_mesh_drops_a_lost_upsample_task_and_marks_the_tile() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        {
            // No landed DEM for this scenario: the tile is waiting on an
            // upsample whose task entity has already been despawned.
            let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
            let tile = qt.qt.get_mut(setup.handle).unwrap();
            tile.upsampled = false;
            tile.cached_mesh_handle = None;
        }
        let lost = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(lost);
        app.world_mut()
            .get_mut::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap()
            .terrain_mesh_upsampler = Some(lost);
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());

        app.update();

        let rendered = app
            .world()
            .get::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap();
        assert_eq!(rendered.terrain_mesh_upsampler, None);
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.get(setup.handle).unwrap().upsample_failed);

        // Tearing the tile down afterwards must not touch the dead entity.
        app.world_mut()
            .get_mut::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap()
            .terrain_mesh_upsampler = Some(lost);
        app.world_mut()
            .run_system_once(
                |mut commands: Commands, mut tiles: Query<&mut RenderedTile>| {
                    for mut t in &mut tiles {
                        t.destroy(&mut commands);
                    }
                },
            )
            .unwrap();
    }

    /// A re-mesh whose construct task failed (despawned by the worker plugin)
    /// keeps the upsampled mesh: the flag is dropped instead of respawning
    /// the task on every run.
    #[test]
    fn transfer_mesh_drops_a_lost_remesh_and_keeps_the_upsampled_mesh() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());

        app.update();
        let constructors = constructor_entities(&mut app);
        assert_eq!(constructors.len(), 1);
        app.world_mut().despawn(constructors[0]);

        for _ in 0..2 {
            app.world_mut()
                .resource_mut::<TileCacheManager>()
                .is_updated_in_this_frame = true;
            app.update();
        }

        assert!(
            constructor_entities(&mut app).is_empty(),
            "a lost re-mesh is not respawned"
        );
        assert!(
            app.world()
                .get::<RemeshPending>(setup.rendered_tile_entity)
                .is_none(),
            "the re-mesh flag is dropped with the lost task"
        );
        let rendered = app
            .world()
            .get::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap();
        assert_eq!(rendered.terrain_mesh_constructor, None);
        let mesh = app.world().get::<Mesh>(setup.mesh_entity).unwrap();
        assert_eq!(mesh.vertices, setup.old_vertices, "upsampled mesh stays");
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(qt.qt.get(setup.handle).unwrap().upsampled);
    }

    /// The in-place swap waits until the web side has built the mesh from
    /// its queued `mesh_added`: freeing the old buffers before that would
    /// leave the build without geometry.
    #[test]
    fn transfer_mesh_waits_for_the_web_mesh_before_replacing_it() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .rendered_tile_caches
            .get_mut(&setup.handle)
            .unwrap()
            .mesh_prepared = false;
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());

        app.update();
        let constructors = constructor_entities(&mut app);
        assert_eq!(
            constructors.len(),
            1,
            "the construct task starts right away"
        );

        let vertices = app
            .world_mut()
            .resource_mut::<BufferStore>()
            .new_f32(vec![1.; 9]);
        let (indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![1.; 6]),
                buf.new_f32(vec![1.; 3]),
            )
        };
        app.world_mut()
            .entity_mut(constructors[0])
            .insert(ConstructTerrainMeshResult {
                geometry: TransferableGeometry {
                    vertices,
                    uvs,
                    indices,
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    skirt_heights: None,
                },
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            });
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;
        app.update();

        let mesh = app.world().get::<Mesh>(setup.mesh_entity).unwrap();
        assert_eq!(
            mesh.vertices, setup.old_vertices,
            "the swap is held while the web mesh is unprepared"
        );
        assert!(
            app.world()
                .resource::<BufferStore>()
                .get(&setup.old_vertices)
                .is_some(),
            "the buffers the queued mesh_added names stay alive"
        );
        assert_eq!(constructor_entities(&mut app), constructors);

        // The web side reports the mesh built: the swap goes through.
        {
            let mut tc = app.world_mut().resource_mut::<TileCacheManager>();
            tc.rendered_tile_caches
                .get_mut(&setup.handle)
                .unwrap()
                .mesh_prepared = true;
            tc.is_updated_in_this_frame = true;
        }
        app.update();
        let mesh = app.world().get::<Mesh>(setup.mesh_entity).unwrap();
        assert_eq!(mesh.vertices, vertices);
        assert!(
            app.world()
                .get::<RemeshPending>(setup.rendered_tile_entity)
                .is_none()
        );
    }

    /// In the overscale band there is no DEM to fall back to, so a lost
    /// upsample is retried rather than latched.
    #[test]
    fn transfer_mesh_retries_a_lost_upsample_in_the_overscale_band() {
        let mut app = new_app();
        // A z1 tile in the overscale band: the band starts past `max_zoom`,
        // so the root is never in it.
        let setup = setup_upsampled_tile_with_landed_dem_at(&mut app, Some((0, 0, 1)));
        add_raster_dem_source(&mut app, 0, 8);
        {
            let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
            let tile = qt.qt.get_mut(setup.handle).unwrap();
            tile.upsampled = false;
            tile.cached_mesh_handle = None;
        }
        let lost = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(lost);
        app.world_mut()
            .get_mut::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap()
            .terrain_mesh_upsampler = Some(lost);
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());

        app.update();

        let rendered = app
            .world()
            .get::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap();
        assert_eq!(rendered.terrain_mesh_upsampler, None);
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(
            !qt.qt.get(setup.handle).unwrap().upsample_failed,
            "no DEM exists in the overscale band: the upsample is retried"
        );
    }

    /// Upsample-first, first half: a newly selected tile whose own DEM fetch
    /// is still in flight (the SSE leaf requests it in the same traversal
    /// that selects it) is upsampled from its ready ancestor right away. The
    /// pending fetch neither blocks the upsample nor starts a construct: the
    /// two run in parallel, and the real mesh replaces the stand-in when it
    /// lands.
    #[test]
    fn transfer_mesh_upsamples_a_selected_tile_while_its_own_dem_fetch_is_pending() {
        let mut app = new_app();
        spawn_raster_dem_terrain(&mut app, 8);

        // The root holds a mesh built from real terrain; its z=1 child was
        // just selected and has a DEM request in flight.
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let root = qt.qt.zero().unwrap().handle();
        let child = qt
            .qt
            .initialize_leaf((0, 0, 1), &|(x, y, z)| {
                TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
            })
            .unwrap();

        let (vertices, indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![0.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![0.; 6]),
                buf.new_f32(vec![0.; 3]),
            )
        };
        {
            let tile = qt.qt.get_mut(root).unwrap();
            tile.upsampled = false;
            tile.cached_mesh_handle = Some(CachedMeshHandle {
                vertices,
                indices,
                uvs,
                heights: Some(heights),
                normals: None,
                watermask: None,
            });
        }

        let pending_requester = app
            .world_mut()
            .spawn((
                TerrainDataRequesterMarker(child),
                DataRequester::new(
                    0,
                    "https://example.com/1/0/0.png".to_string(),
                    DataRequesterExtension::Png,
                ),
            ))
            .id();
        assert_eq!(
            app.world()
                .get::<DataRequester>(pending_requester)
                .unwrap()
                .status,
            DataRequesterStatus::Pending
        );
        qt.qt.get_mut(child).unwrap().terrain_data = Some(Box::new(RasterDEMData {
            data_requester_entity_id: Some(pending_requester),
            ..Default::default()
        }));

        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: child,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
            ))
            .id();
        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            child,
            RenderedTileCache {
                mesh_entity: None,
                ready_parent_tile_handle: Some(root),
                layer_parents: None,
                rendered_tile_entity,
                mesh_prepared: false,
                needs_material_update: false,
                prefetched: false,
            },
        );
        tc.is_updated_in_this_frame = true;
        app.insert_resource(tc);
        app.insert_resource(qt);
        app.add_systems(Update, transfer_mesh);

        app.update();

        let rendered = app
            .world()
            .get::<RenderedTile>(rendered_tile_entity)
            .unwrap();
        let upsampler = rendered
            .terrain_mesh_upsampler
            .expect("the pending DEM fetch does not block the upsample");
        let params = app
            .world()
            .get::<UpsampleTerrainMeshParameters>(upsampler)
            .expect("an upsample task was spawned");
        assert_eq!(params.tile_handle, child);
        assert_eq!(
            params.source_tile_handle, root,
            "upsampled from the ready real-data ancestor"
        );
        assert_eq!(
            rendered.terrain_mesh_constructor, None,
            "nothing to construct from until the DEM lands"
        );
        assert!(constructor_entities(&mut app).is_empty());
        assert_eq!(
            app.world()
                .get::<DataRequester>(pending_requester)
                .unwrap()
                .status,
            DataRequesterStatus::Pending,
            "the fetch keeps running alongside the upsample"
        );
        let qt = app.world().resource::<TerrainTileQuadtree>();
        assert!(!qt.qt.get(child).unwrap().upsample_failed);
    }

    /// An overscale-band tile flagged for a re-mesh has no DEM of its own to
    /// construct from, so `transfer_mesh` rebuilds it with a fresh upsample —
    /// from the nearest real-data ancestor, not the coarse one it was showing.
    /// The traversal sets the flag (see
    /// `traverse_terrain_flags_a_stale_band_upsample`).
    #[test]
    fn flagged_band_upsample_is_rebuilt_from_the_nearer_real_ancestor() {
        let mut app = new_app();
        // Built from the root: three levels up, past MAX_UPSAMPLE_DEPTH.
        let rendered_tile_entity = setup_band_tile_upsampled_from(&mut app, 0);
        let handle = rendered_tile(&app, rendered_tile_entity).tile_handle;
        app.add_systems(Update, transfer_mesh);
        settle_new_tiles(&mut app);

        update_tiles(&mut app);
        assert!(
            upsampler_entities(&mut app).is_empty(),
            "a rendered tile is revisited only when flagged"
        );

        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        update_tiles(&mut app);

        let upsampler = rendered_tile(&app, rendered_tile_entity)
            .terrain_mesh_upsampler
            .expect("a fresh upsample task was spawned");
        let source_handle = app
            .world()
            .get::<UpsampleTerrainMeshParameters>(upsampler)
            .unwrap()
            .source_tile_handle;
        assert_eq!(
            app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(source_handle)
                .unwrap()
                .coords
                .z,
            1,
            "rebuilt from the nearest real-data ancestor, not the root"
        );
        assert!(
            remesh_pending(&app, rendered_tile_entity),
            "the flag stays while its task is in flight"
        );

        // --- The worker result lands: the mesh and the recorded level are
        // rewritten, and the flag is dropped ---
        let vertices = complete_upsample(&mut app, upsampler);
        update_tiles(&mut app);

        assert_eq!(cached_vertices(&app, handle), vertices);
        assert_eq!(
            app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .unwrap()
                .upsample_source_z,
            Some(1),
            "the tile now records the level it was rebuilt from"
        );
        assert!(!remesh_pending(&app, rendered_tile_entity));

        // --- ...so the next frame does not start the rebuild over again ---
        update_tiles(&mut app);
        assert!(
            upsampler_entities(&mut app).is_empty(),
            "no second task: a flag left behind would re-dispatch every frame"
        );
    }

    /// A built mesh is bounded by the heights of its own build, not the range
    /// the tile carried before it: the web side frustum-culls the mesh by
    /// these bounds, and a stale range (inherited, often 0 m) sinks them below
    /// the surface so a low-pitched camera culls a visible tile.
    #[test]
    fn transfer_mesh_bounds_a_built_mesh_by_its_own_heights() {
        let mut app = new_app();
        let rendered_tile_entity = setup_band_tile_upsampled_from(&mut app, 0);
        let handle = rendered_tile(&app, rendered_tile_entity).tile_handle;
        app.add_systems(Update, transfer_mesh);
        settle_new_tiles(&mut app);

        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        update_tiles(&mut app);
        let upsampler = rendered_tile(&app, rendered_tile_entity)
            .terrain_mesh_upsampler
            .expect("a fresh upsample task was spawned");

        let stale_aabb = app
            .world()
            .resource::<TerrainTileQuadtree>()
            .qt
            .get(handle)
            .unwrap()
            .aabb()
            .clone();
        complete_upsample(&mut app, upsampler);
        {
            let mut result = app
                .world_mut()
                .get_mut::<UpsampleTerrainMeshResult>(upsampler)
                .unwrap();
            result.min_height = 500.;
            result.max_height = 600.;
        }
        update_tiles(&mut app);

        let mesh_entity = app
            .world()
            .resource::<TileCacheManager>()
            .rendered_tile_caches[&handle]
            .mesh_entity
            .unwrap();
        let mesh_aabb = app.world().get::<Mesh>(mesh_entity).unwrap().aabb.clone();
        let tile = app
            .world()
            .resource::<TerrainTileQuadtree>()
            .qt
            .get(handle)
            .unwrap();
        assert_eq!(tile.max_height, 600.);
        assert_eq!(tile.min_height, 500.);
        let built = tile.mesh_bounds(500., 600.).aabb;
        assert_eq!(
            (mesh_aabb.center, mesh_aabb.extents),
            (built.center, built.extents),
            "the mesh is bounded by the heights it was built with"
        );
        assert_ne!(
            (mesh_aabb.center, mesh_aabb.extents),
            (stale_aabb.center, stale_aabb.extents),
            "not by the range the tile carried before the build"
        );
    }

    /// The first material of a built mesh already leaves hidden layers out:
    /// it carries one composite slot per shown layer, in draw order.
    #[test]
    fn transfer_mesh_gives_hidden_layers_no_slot() {
        use navara_material::{Appearance, RasterMaterial};
        let mut app = new_app();
        for (i, (id, opacity, show)) in [("A", 0.1, true), ("B", 0.2, false), ("C", 0.3, true)]
            .into_iter()
            .enumerate()
        {
            app.world_mut().spawn((
                TilesLayer {
                    layer_id: id.to_string(),
                    source_id: None,
                    appearance: Some(Appearance::TerrainTile(RasterMaterial {
                        show,
                        opacity,
                        ..Default::default()
                    })),
                    elevation_heatmap_config: None,
                    hillshade_config: None,
                },
                Order(i),
            ));
        }
        // No terrain layer: the tile gets a flat mesh, built with its first
        // material in this frame.
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let handle = qt.qt.zero().unwrap().handle();
        app.insert_resource(qt);
        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
            ))
            .id();
        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            handle,
            crate::tile::tile_cache_manager::RenderedTileCache {
                mesh_entity: None,
                ready_parent_tile_handle: None,
                layer_parents: None,
                rendered_tile_entity,
                mesh_prepared: false,
                needs_material_update: false,
                prefetched: false,
            },
        );
        app.insert_resource(tc);
        app.add_systems(Update, transfer_mesh);
        update_tiles(&mut app);

        let mesh_entity = app
            .world()
            .resource::<TileCacheManager>()
            .rendered_tile_caches[&handle]
            .mesh_entity
            .unwrap();
        let material = app
            .world()
            .get::<RasterTileInternalMaterial>(mesh_entity)
            .unwrap();
        assert_eq!(material.opacities, vec![0.1, 0.3]);
        assert_eq!(material.shows.len(), 2);
        assert_eq!(material.is_hillshades, vec![false, false]);
    }

    /// The level a mesh was clipped from is known even when the source tile
    /// is gone by the time the result lands (evicted mid flight): without it
    /// the tile could never be found stale again.
    #[test]
    fn transfer_mesh_records_the_source_level_of_a_vanished_source() {
        let mut app = new_app();
        let rendered_tile_entity = setup_band_tile_upsampled_from(&mut app, 0);
        let handle = rendered_tile(&app, rendered_tile_entity).tile_handle;
        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        app.add_systems(Update, transfer_mesh);
        update_tiles(&mut app);
        let upsampler = rendered_tile(&app, rendered_tile_entity)
            .terrain_mesh_upsampler
            .unwrap();

        let source = app
            .world()
            .get::<UpsampleTerrainMeshParameters>(upsampler)
            .unwrap()
            .source_tile_handle;
        app.world_mut()
            .resource_mut::<TerrainTileQuadtree>()
            .qt
            .remove(source);
        complete_upsample(&mut app, upsampler);
        update_tiles(&mut app);

        assert_eq!(
            app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .unwrap()
                .upsample_source_z,
            Some(1)
        );
    }

    /// A rebuild whose task is lost leaves the tile on the mesh it shows. Its
    /// own DEM request failed (the other case where the bound is lifted), so
    /// with the upsample lost too it has nothing to build from — but it has a
    /// mesh, and the flat last-resort mesh is only for a tile without one.
    #[test]
    fn transfer_mesh_keeps_the_mesh_when_a_rebuild_task_is_lost() {
        let mut app = new_app();
        // Fetchable past this level, so the tile is an ordinary one.
        let rendered_tile_entity = setup_tile_upsampled_from(&mut app, 0, 8, 8);
        let handle = rendered_tile(&app, rendered_tile_entity).tile_handle;
        let mut requester = DataRequester::new(
            0,
            "https://example.com/3/0/0.png".to_string(),
            DataRequesterExtension::Png,
        );
        requester.status = DataRequesterStatus::Fail;
        let requester = app
            .world_mut()
            .spawn((TerrainDataRequesterMarker(handle), requester))
            .id();
        {
            let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
            qt.qt.get_mut(handle).unwrap().terrain_data = Some(Box::new(RasterDEMData {
                data_requester_entity_id: Some(requester),
                ..Default::default()
            }));
        }
        let lost = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(lost);
        app.world_mut()
            .get_mut::<RenderedTile>(rendered_tile_entity)
            .unwrap()
            .terrain_mesh_upsampler = Some(lost);
        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        let vertices = cached_vertices(&app, handle);
        let meshes = mesh_entity_count(&mut app);
        app.add_systems(Update, transfer_mesh);

        update_tiles(&mut app);

        assert_eq!(cached_vertices(&app, handle), vertices, "the mesh is kept");
        assert_eq!(mesh_entity_count(&mut app), meshes, "no flat mesh is added");
        assert!(!remesh_pending(&app, rendered_tile_entity));
        assert!(
            app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .unwrap()
                .upsample_failed
        );
    }

    /// In the overscale band a lost rebuild is not retried on the spot: the
    /// tile keeps its mesh and drops the flag, and a fresh flag from the
    /// traversal starts the retry, with the flag held until its task lands.
    #[test]
    fn transfer_mesh_retries_a_lost_band_rebuild_once_flagged_again() {
        let mut app = new_app();
        let rendered_tile_entity = setup_band_tile_upsampled_from(&mut app, 0);
        let handle = rendered_tile(&app, rendered_tile_entity).tile_handle;
        let lost = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(lost);
        app.world_mut()
            .get_mut::<RenderedTile>(rendered_tile_entity)
            .unwrap()
            .terrain_mesh_upsampler = Some(lost);
        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        let vertices = cached_vertices(&app, handle);
        app.add_systems(Update, transfer_mesh);

        update_tiles(&mut app);

        assert!(upsampler_entities(&mut app).is_empty());
        assert!(!remesh_pending(&app, rendered_tile_entity));
        assert_eq!(cached_vertices(&app, handle), vertices);
        assert!(
            !app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .unwrap()
                .upsample_failed,
            "no DEM exists in the overscale band: the rebuild may be retried"
        );

        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        update_tiles(&mut app);
        update_tiles(&mut app);

        assert_eq!(upsampler_entities(&mut app).len(), 1);
        assert!(
            remesh_pending(&app, rendered_tile_entity),
            "the flag outlives the frames its task is in flight"
        );
    }

    /// A tile whose own DEM lands while its first upsample is still in flight
    /// starts the real mesh right away: the upsample is cancelled rather than
    /// waited for and then thrown away.
    #[test]
    fn transfer_mesh_constructs_a_landed_dem_without_waiting_for_the_upsample() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        // Not rendered yet: no mesh, its first upsample in flight.
        app.world_mut()
            .entity_mut(setup.rendered_tile_entity)
            .remove::<Rendered>();
        {
            let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
            let tile = qt.qt.get_mut(setup.handle).unwrap();
            tile.upsampled = false;
            tile.cached_mesh_handle = None;
        }
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .rendered_tile_caches
            .get_mut(&setup.handle)
            .unwrap()
            .mesh_entity = None;
        let upsampler = app
            .world_mut()
            .spawn((WorkerTaskMarker, UpsampleTerrainMeshMarker))
            .id();
        app.world_mut()
            .get_mut::<RenderedTile>(setup.rendered_tile_entity)
            .unwrap()
            .terrain_mesh_upsampler = Some(upsampler);
        app.add_systems(Update, transfer_mesh);
        settle_new_tiles(&mut app);

        // What `mark_landed_dem_for_remesh` does when the DEM lands.
        app.world_mut()
            .entity_mut(setup.rendered_tile_entity)
            .insert(RemeshPending);
        update_tiles(&mut app);

        assert_eq!(constructor_entities(&mut app).len(), 1);
        assert!(app.world().get::<Deleted>(upsampler).is_some());
        assert_eq!(
            rendered_tile(&app, setup.rendered_tile_entity).terrain_mesh_upsampler,
            None
        );
    }

    /// A finished task re-runs the tile systems in the frame it completes, not
    /// every frame after: one `transfer_mesh` holds back is re-triggered by
    /// the prepared event instead.
    #[test]
    fn a_completed_terrain_task_triggers_one_update() {
        let mut app = new_app();
        app.insert_resource(TileCacheManager::default());
        app.add_systems(Update, handle_tile_worker_task_completed);
        app.world_mut()
            .spawn((UpsampleTerrainMeshMarker, WorkerTaskCompleted));

        app.update();
        assert!(
            app.world()
                .resource::<TileCacheManager>()
                .is_updated_in_this_frame
        );

        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = false;
        app.update();
        assert!(
            !app.world()
                .resource::<TileCacheManager>()
                .is_updated_in_this_frame
        );
    }

    /// A rebuild waits for the web side to report the live mesh prepared, as
    /// the construct path does: the finished upsample is held, not dropped —
    /// its task entity keeps the buffers and is applied once the mesh is
    /// prepared.
    #[test]
    fn transfer_mesh_waits_for_the_web_mesh_before_replacing_an_upsample() {
        let mut app = new_app();
        let rendered_tile_entity = setup_band_tile_upsampled_from(&mut app, 0);
        let handle = app
            .world()
            .get::<RenderedTile>(rendered_tile_entity)
            .unwrap()
            .tile_handle;
        let old_vertices = app
            .world()
            .resource::<TerrainTileQuadtree>()
            .qt
            .get(handle)
            .unwrap()
            .cached_mesh_handle
            .as_ref()
            .unwrap()
            .vertices;
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .rendered_tile_caches
            .get_mut(&handle)
            .unwrap()
            .mesh_prepared = false;
        app.world_mut()
            .entity_mut(rendered_tile_entity)
            .insert(RemeshPending);
        app.add_systems(Update, transfer_mesh);

        app.update();
        let upsamplers = upsampler_entities(&mut app);
        assert_eq!(upsamplers.len(), 1, "the rebuild task starts right away");

        let (vertices, indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![1.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![1.; 6]),
                buf.new_f32(vec![1.; 3]),
            )
        };
        app.world_mut()
            .entity_mut(upsamplers[0])
            .insert(UpsampleTerrainMeshResult {
                geometry: TransferableGeometry {
                    vertices,
                    uvs,
                    indices,
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    skirt_heights: None,
                },
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            });
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;
        app.update();

        assert_eq!(
            app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .unwrap()
                .cached_mesh_handle
                .as_ref()
                .unwrap()
                .vertices,
            old_vertices,
            "the mesh the web side has not built yet is left alone"
        );
        assert_eq!(
            upsampler_entities(&mut app),
            upsamplers,
            "the finished task is kept, buffers and all, for the retry"
        );

        // The web side reports the mesh prepared: the held result goes in.
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .rendered_tile_caches
            .get_mut(&handle)
            .unwrap()
            .mesh_prepared = true;
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;
        app.update();

        assert_eq!(
            app.world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .unwrap()
                .cached_mesh_handle
                .as_ref()
                .unwrap()
                .vertices,
            vertices,
            "the held rebuild lands once the mesh is prepared"
        );
        assert!(
            app.world()
                .get::<RemeshPending>(rendered_tile_entity)
                .is_none()
        );
    }

    /// The root with a mesh of real terrain and its descendants down to
    /// `depth`, every one selected (a rendered tile, no mesh yet) at the same
    /// distance. Returns the descendants.
    fn selected_under_real_root(app: &mut App, depth: usize) -> Vec<TileHandle> {
        spawn_raster_dem_terrain(app, 8);
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let root = qt.qt.zero().unwrap().handle();
        let mesh = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            CachedMeshHandle {
                vertices: buf.new_f32(vec![0.; 9]),
                indices: buf.new_u32(vec![0, 1, 2]),
                uvs: buf.new_f32(vec![0.; 6]),
                heights: Some(buf.new_f32(vec![0.; 3])),
                normals: None,
                watermask: None,
            }
        };
        qt.qt.get_mut(root).unwrap().cached_mesh_handle = Some(mesh);

        let mut tc = TileCacheManager::default();
        let mut selected = Vec::new();
        for z in 1..=depth {
            for x in 0..1 << z {
                for y in 0..1 << z {
                    let handle = qt
                        .qt
                        .initialize_leaf((x, y, z), &|(x, y, z)| {
                            TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                        })
                        .unwrap();
                    let rendered_tile_entity = app
                        .world_mut()
                        .spawn((
                            RenderedTile {
                                tile_handle: handle,
                                ..Default::default()
                            },
                            OrderByDistance {
                                sse: 0.,
                                distance: 0.,
                            },
                        ))
                        .id();
                    tc.rendered_tile_caches.insert(
                        handle,
                        RenderedTileCache {
                            mesh_entity: None,
                            ready_parent_tile_handle: Some(root),
                            layer_parents: None,
                            rendered_tile_entity,
                            mesh_prepared: false,
                            needs_material_update: false,
                            prefetched: false,
                        },
                    );
                    selected.push(handle);
                }
            }
        }
        app.insert_resource(tc);
        app.insert_resource(qt);
        selected
    }

    fn reset_examined(app: &mut App) {
        app.world_mut().resource_mut::<TileCacheManager>().examined = Default::default();
    }

    /// The cost of a run follows what changed, not the tiles waiting for a
    /// mesh: with their upsample tasks in flight and none landed, a run
    /// examines none of them, and a landed result brings its tile alone.
    #[test]
    fn transfer_mesh_examines_only_the_tiles_with_something_to_do() {
        let mut app = new_app();
        let selected = selected_under_real_root(&mut app, 2);
        app.add_systems(Update, transfer_mesh);
        update_tiles(&mut app);
        let upsamplers = upsampler_entities(&mut app);
        assert_eq!(
            upsamplers.len(),
            selected.len(),
            "precondition: each selected tile is upsampling"
        );

        reset_examined(&mut app);
        update_tiles(&mut app);
        assert_eq!(
            app.world()
                .resource::<TileCacheManager>()
                .examined
                .transfer_mesh,
            0,
            "no tile waiting on its task is examined"
        );

        complete_upsample(&mut app, upsamplers[0]);
        reset_examined(&mut app);
        update_tiles(&mut app);
        let tc = app.world().resource::<TileCacheManager>();
        assert_eq!(tc.examined.transfer_mesh, 1, "the landed task's tile alone");
        assert_eq!(
            selected
                .iter()
                .filter(|h| tc.rendered_tile_caches[*h].mesh_entity.is_some())
                .count(),
            1
        );
    }

    /// `navara_worker::system::handle_failed_event` then `remove`: the worker
    /// tears down a task the platform reports failed.
    fn tear_down_failed_tasks(
        mut commands: Commands,
        mut failed: MessageReader<WorkerTaskFailedEvent>,
    ) {
        for event in failed.read() {
            if let Ok(mut task) = commands.get_entity(event.delegator_id) {
                task.despawn();
            }
        }
    }

    /// A failure the platform reports starts a run by itself: with nothing
    /// else changing (a still camera), the tile waiting on the failed upsample
    /// drops it within the next frames and turns to its own DEM, whether the
    /// worker tears the task down before or after `transfer_mesh` runs. Then
    /// no further run is asked for.
    #[test]
    fn a_reported_failure_brings_its_tile_to_a_run_with_a_still_camera() {
        for teardown_first in [true, false] {
            let mut app = new_app();
            app.add_message::<WorkerTaskFailedEvent>();
            let selected = selected_under_real_root(&mut app, 1);
            app.add_systems(bevy_app::PreUpdate, handle_tile_worker_task_failed);
            if teardown_first {
                app.add_systems(Update, (tear_down_failed_tasks, transfer_mesh).chain());
            } else {
                app.add_systems(Update, (transfer_mesh, tear_down_failed_tasks).chain());
            }
            update_tiles(&mut app);
            let upsamplers = upsampler_entities(&mut app);
            assert_eq!(
                upsamplers.len(),
                selected.len(),
                "precondition: each selected tile is upsampling"
            );
            settle_new_tiles(&mut app);

            let failed = upsamplers[0];
            let tile = app
                .world()
                .get::<UpsampleTerrainMeshParameters>(failed)
                .unwrap()
                .tile_handle;
            let rendered_tile_entity = app
                .world()
                .resource::<TileCacheManager>()
                .rendered_tile_caches[&tile]
                .rendered_tile_entity;
            app.world_mut().write_message(WorkerTaskFailedEvent {
                delegator_id: failed,
            });
            // Frames in which nothing else changes: `clear_caches` leaves the
            // flag down at the end of each.
            for _ in 0..2 {
                settle_new_tiles(&mut app);
            }

            assert_eq!(
                rendered_tile(&app, rendered_tile_entity).terrain_mesh_upsampler,
                None,
                "teardown first: {teardown_first}: the torn-down task is dropped"
            );
            assert!(
                app.world()
                    .resource::<TerrainTileQuadtree>()
                    .qt
                    .get(tile)
                    .unwrap()
                    .upsample_failed,
                "teardown first: {teardown_first}: the tile turns to its own DEM"
            );
            assert_eq!(
                upsampler_entities(&mut app).len(),
                selected.len() - 1,
                "the other tiles keep their tasks"
            );
            settle_new_tiles(&mut app);
            assert!(
                app.world()
                    .resource::<TileCacheManager>()
                    .failed_mesh_tasks
                    .is_empty()
                    && !app
                        .world()
                        .resource::<TileCacheManager>()
                        .is_updated_in_this_frame,
                "teardown first: {teardown_first}: once handled, the failure asks for no more runs"
            );
        }
    }

    /// Tiles are visited nearest first (`OrderByDistance`), whatever order
    /// their entities have: a quantized-mesh tile whose real mesh lands in a
    /// run is a source for a farther tile rebuilt later in the same run.
    #[test]
    fn transfer_mesh_visits_the_nearer_tile_first() {
        use navara_tile_component::QuantizedMeshData;

        let mut app = new_app();
        app.world_mut().resource_mut::<SourceStore>().add(
            "qm".to_string(),
            navara_source::Source::QuantizedMesh(navara_source::QuantizedMeshSource {
                source_id: "qm".to_string(),
                url: "https://example.com/{z}/{x}/{y}.terrain".to_string(),
                tiling_scheme: TilingScheme::WebMercator { tms: false },
                request_vertex_normals: false,
                request_water_mask: false,
                token: None,
                min_zoom: 0,
                max_zoom: 1,
                overscaled_max_zoom: 2,
            }),
        );
        app.world_mut().spawn(TerrainLayer {
            layer_id: "terrain".to_string(),
            source_id: Some("qm".to_string()),
            terrain_type: navara_layer::TerrainDataType::QuantizedMesh,
            appearance: None,
        });
        let mesh_handle = |app: &mut App| {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            CachedMeshHandle {
                vertices: buf.new_f32(vec![0.; 9]),
                indices: buf.new_u32(vec![0, 1, 2]),
                uvs: buf.new_f32(vec![0.; 6]),
                heights: Some(buf.new_f32(vec![0.; 3])),
                normals: None,
                watermask: None,
            }
        };
        let new_tile = |(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.);
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt.initialize_zero(&new_tile);
        let root = qt.qt.zero().unwrap().handle();
        let near = qt.qt.initialize_leaf((0, 0, 1), &new_tile).unwrap();
        let far = qt.qt.initialize_leaf((0, 0, 2), &new_tile).unwrap();
        qt.qt.get_mut(root).unwrap().cached_mesh_handle = Some(mesh_handle(&mut app));
        // The far tile is in the overscale band and shows a mesh clipped
        // from the root.
        {
            let mesh = mesh_handle(&mut app);
            let tile = qt.qt.get_mut(far).unwrap();
            tile.upsampled = true;
            tile.upsample_source_z = Some(0);
            tile.cached_mesh_handle = Some(mesh);
        }
        // The near tile's own data has landed.
        let mut requester = DataRequester::new(
            0,
            "https://example.com/1/0/0.terrain".to_string(),
            DataRequesterExtension::Png,
        );
        requester.status = DataRequesterStatus::Success;
        let requester = app
            .world_mut()
            .spawn((TerrainDataRequesterMarker(near), requester))
            .id();
        let mut data =
            QuantizedMeshData::new_with_tiling_scheme(TilingScheme::WebMercator { tms: false });
        data.data_requester_entity_id = Some(requester);
        qt.qt.get_mut(near).unwrap().terrain_data = Some(Box::new(data));

        // The far tile's entity orders first, so visiting in entity order
        // would rebuild it before the near tile's mesh lands.
        let far_mesh = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle: far,
                    ready_parent_tile_handle: None,
                },
                Mesh {
                    fill_quadrants: 0,
                    vertices: 0,
                    uvs: 0,
                    indices: 0,
                    active: true,
                    render_order: 0,
                    aabb: Aabb::default(),
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    heights: None,
                    skirt_heights: None,
                    min_height: 0.,
                    max_height: 0.,
                    watermask: None,
                },
                Transform::default(),
            ))
            .id();
        let mut tc = TileCacheManager::default();
        let mut select = |app: &mut App, handle: TileHandle, sse: f64, mesh: Option<Entity>| {
            let mut entity = app.world_mut().spawn((
                RenderedTile {
                    tile_handle: handle,
                    ..Default::default()
                },
                OrderByDistance { sse, distance: 0. },
            ));
            if mesh.is_some() {
                entity.insert(Rendered);
            }
            let e = entity.id();
            tc.rendered_tile_caches.insert(
                handle,
                RenderedTileCache {
                    mesh_entity: mesh,
                    ready_parent_tile_handle: None,
                    layer_parents: None,
                    rendered_tile_entity: e,
                    mesh_prepared: mesh.is_some(),
                    needs_material_update: false,
                    prefetched: false,
                },
            );
            e
        };
        let near_entity = select(&mut app, near, 2., None);
        let far_entity = select(&mut app, far, 1., Some(far_mesh));
        assert!(far_entity < near_entity, "precondition: entity order");
        app.insert_resource(tc);
        app.insert_resource(qt);
        app.add_systems(Update, transfer_mesh);
        settle_new_tiles(&mut app);

        // The near tile's data landed (`mark_landed_dem_for_remesh`): its
        // construct task starts.
        app.world_mut()
            .entity_mut(near_entity)
            .insert(RemeshPending);
        update_tiles(&mut app);
        let construct = rendered_tile(&app, near_entity)
            .terrain_mesh_constructor
            .expect("precondition: the near tile constructs its mesh");

        // In one run its mesh lands and the far tile is flagged for a rebuild.
        let (vertices, indices, uvs, heights) = {
            let mut buf = app.world_mut().resource_mut::<BufferStore>();
            (
                buf.new_f32(vec![1.; 9]),
                buf.new_u32(vec![0, 1, 2]),
                buf.new_f32(vec![1.; 6]),
                buf.new_f32(vec![1.; 3]),
            )
        };
        app.world_mut()
            .entity_mut(construct)
            .insert(ConstructTerrainMeshResult {
                geometry: TransferableGeometry {
                    vertices,
                    uvs,
                    indices,
                    normals: None,
                    skirt_vertices: None,
                    skirt_uvs: None,
                    skirt_indices: None,
                    skirt_normals: None,
                    skirt_heights: None,
                },
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            });
        app.world_mut().entity_mut(far_entity).insert(RemeshPending);
        update_tiles(&mut app);

        let upsample = rendered_tile(&app, far_entity)
            .terrain_mesh_upsampler
            .expect("the far tile is rebuilt");
        assert_eq!(
            app.world()
                .get::<UpsampleTerrainMeshParameters>(upsample)
                .unwrap()
                .source_tile_handle,
            near,
            "rebuilt from the near tile's mesh, which landed earlier in the run"
        );
    }

    /// A `Rendered` tile that already holds a real-DEM mesh is never revisited:
    /// no flag, no construct task.
    #[test]
    fn transfer_mesh_leaves_rendered_real_terrain_alone() {
        let mut app = new_app();
        let setup = setup_upsampled_tile_with_landed_dem(&mut app);
        {
            let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
            qt.qt.get_mut(setup.handle).unwrap().upsampled = false;
        }
        app.add_systems(Update, (mark_landed_dem_for_remesh, transfer_mesh).chain());

        // Let the `Added<RenderedTile>` tick pass without a transfer, as for a
        // tile meshed long ago; only a re-mesh flag could bring it back.
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = false;
        app.update();
        app.world_mut()
            .resource_mut::<TileCacheManager>()
            .is_updated_in_this_frame = true;
        app.update();

        assert!(constructor_entities(&mut app).is_empty());
        assert!(
            app.world()
                .get::<RemeshPending>(setup.rendered_tile_entity)
                .is_none()
        );
    }
}

#[cfg(test)]
mod dem_decoder_tests {
    use super::dem_decoder;

    #[test]
    fn non_dem_sources_have_no_decoder_instead_of_panicking() {
        // A raster-tile source referenced by an elevation heatmap layer must
        // not reach Source::elevation_decoder's unreachable!().
        let raster = navara_source::Source::RasterTile(navara_source::RasterTileSource {
            source_id: "osm".to_string(),
            url: String::new(),
            tms: false,
            min_zoom: 0,
            max_zoom: 19,
            overscaled_max_zoom: 19,
        });
        assert_eq!(dem_decoder(&raster), None);
    }
}

#[cfg(test)]
mod draped_slot_tests {
    use super::*;
    use crate::tile::tile_cache_manager::RenderedTileCache;
    use bevy_app::{App, Update};
    use navara_material::{Appearance, HillshadeConfig, RasterMaterial};
    use navara_texture_fragment::{TextureFragment, TextureFragmentStatus};
    use navara_tile_component::{RasterTile, RasterTileQuadtree};

    fn layer(layer_id: &str, opacity: f32, show: bool, hillshade: bool) -> TilesLayer {
        TilesLayer {
            layer_id: layer_id.to_string(),
            source_id: None,
            appearance: Some(Appearance::TerrainTile(RasterMaterial {
                show,
                opacity,
                ..Default::default()
            })),
            elevation_heatmap_config: None,
            hillshade_config: hillshade.then_some(HillshadeConfig { exaggeration: 1.0 }),
        }
    }

    fn mesh() -> Mesh {
        Mesh {
            fill_quadrants: 0,
            vertices: 0,
            uvs: 0,
            indices: 0,
            active: true,
            render_order: 0,
            aabb: Aabb::default(),
            normals: None,
            skirt_vertices: None,
            skirt_uvs: None,
            skirt_indices: None,
            skirt_normals: None,
            heights: None,
            skirt_heights: None,
            min_height: 0.,
            max_height: 0.,
            watermask: None,
        }
    }

    /// One rendered root terrain tile of `scheme` with a mesh, run through
    /// `update_mesh_material`. Returns the app and the mesh entity.
    fn setup(
        scheme: TilingScheme,
        hillshade_entity_ids: Option<Vec<Option<Entity>>>,
        raster_qt: RasterTileQuadtree,
        app: &mut App,
    ) -> Entity {
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt.initialize_leaf((0, 0, 0), &|(x, y, z)| {
            TerrainTile::new_with_scheme(TileXYZ { x, y, z }, 0., 0., scheme.clone())
        });
        let handle = qt.qt.leaf((0, 0, 0)).unwrap().handle();
        qt.qt.get_mut(handle).unwrap().hillshade_entity_ids = hillshade_entity_ids;

        let mesh_entity = app
            .world_mut()
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                mesh(),
                RasterTileInternalMaterial::default(),
            ))
            .id();
        let rendered_tile_entity = app
            .world_mut()
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                Rendered,
            ))
            .id();

        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(
            handle,
            RenderedTileCache {
                mesh_entity: Some(mesh_entity),
                ready_parent_tile_handle: None,
                layer_parents: None,
                rendered_tile_entity,
                mesh_prepared: true,
                needs_material_update: false,
                prefetched: false,
            },
        );
        app.insert_resource(tc);
        app.insert_resource(qt);
        app.insert_resource(raster_qt);
        app.insert_resource(navara_source::SourceStore::new());
        app.add_systems(Update, update_mesh_material);
        mesh_entity
    }

    fn material(app: &App, mesh_entity: Entity) -> &RasterTileInternalMaterial {
        app.world()
            .get::<RasterTileInternalMaterial>(mesh_entity)
            .unwrap()
    }

    fn set_show(app: &mut App, layer: Entity, show: bool) {
        let mut l = app.world_mut().get_mut::<TilesLayer>(layer).unwrap();
        if let Some(Appearance::TerrainTile(m)) = l.appearance.as_mut() {
            m.show = show;
        }
    }

    /// A hidden layer takes no composite slot on Geographic terrain: the baked
    /// slots (fragment `None`) and the hillshade slot keep the shown layers'
    /// draw order, and the hillshade slot still reads its entity by the sorted
    /// layer index. Showing the layer again gives its slot back in place.
    #[test]
    fn hidden_layers_take_no_slot_on_geographic_terrain() {
        let mut app = App::new();
        let hillshade = app
            .world_mut()
            .spawn(DataRequester {
                status: DataRequesterStatus::Success,
                ..Default::default()
            })
            .id();
        app.world_mut()
            .spawn((layer("A", 0.1, true, false), Order(0)));
        app.world_mut()
            .spawn((layer("H", 0.2, true, true), Order(1)));
        let b = app
            .world_mut()
            .spawn((layer("B", 0.3, false, false), Order(2)))
            .id();
        app.world_mut()
            .spawn((layer("C", 0.4, true, false), Order(3)));
        let mesh_entity = setup(
            TilingScheme::Geographic { tms: true },
            Some(vec![None, Some(hillshade), None, None]),
            RasterTileQuadtree::new_with_linear_qt(),
            &mut app,
        );

        app.update();
        let m = material(&app, mesh_entity);
        assert_eq!(m.opacities, vec![0.1, 0.2, 0.4]);
        assert_eq!(m.shows, vec![true, true, true]);
        assert_eq!(m.is_hillshades, vec![false, true, false]);
        assert_eq!(m.texture_fragments, Some(vec![None, Some(hillshade), None]));
        assert_eq!(m.layer_reproject, vec![true, false, true]);

        set_show(&mut app, b, true);
        app.update();
        let m = material(&app, mesh_entity);
        assert_eq!(m.opacities, vec![0.1, 0.2, 0.3, 0.4]);
        assert_eq!(m.is_hillshades, vec![false, true, false, false]);
        assert_eq!(
            m.texture_fragments,
            Some(vec![None, Some(hillshade), None, None])
        );

        set_show(&mut app, b, false);
        app.update();
        assert_eq!(material(&app, mesh_entity).opacities, vec![0.1, 0.2, 0.4]);
    }

    /// A layer's `raster` material sets the slot of its imagery, elevation
    /// heatmap or hillshade alike: `opacity` and `color` come from it (the
    /// frontend applies `color` to imagery only), a hidden layer takes no slot
    /// whatever it draws, and an `opacity` update reaches the slot on the next
    /// run.
    #[test]
    fn raster_material_sets_every_slot_kind() {
        let mut app = App::new();
        let ready = || DataRequester {
            status: DataRequesterStatus::Success,
            ..Default::default()
        };
        let hillshade = app.world_mut().spawn(ready()).id();
        let hidden_hillshade = app.world_mut().spawn(ready()).id();
        let with = |mut l: TilesLayer, color: u32| {
            l.source_id = Some("dem".to_string());
            if let Some(Appearance::TerrainTile(m)) = l.appearance.as_mut() {
                m.color = color;
            }
            l
        };
        app.world_mut()
            .spawn((with(layer("I", 0.1, true, false), 0xff0000), Order(0)));
        let mut heatmap = with(layer("E", 0.5, true, false), 0x00ff00);
        heatmap.elevation_heatmap_config = Some(navara_material::ElevationHeatmapConfig {
            max_height: 100.,
            min_height: 0.,
            logarithmic: false,
            log_boundary: 0.,
            filter: "linear".to_string(),
            color_map_hash: None,
            color_stops_hash: None,
        });
        let e = app.world_mut().spawn((heatmap, Order(1))).id();
        let h = app
            .world_mut()
            .spawn((with(layer("H", 0.25, true, true), 0x0000ff), Order(2)))
            .id();
        app.world_mut()
            .spawn((with(layer("HX", 0.9, false, true), 0xffffff), Order(3)));
        let mesh_entity = setup(
            TilingScheme::Geographic { tms: true },
            Some(vec![None, None, Some(hillshade), Some(hidden_hillshade)]),
            RasterTileQuadtree::new_with_linear_qt(),
            &mut app,
        );
        app.world_mut()
            .resource_mut::<navara_source::SourceStore>()
            .add(
                "dem".to_string(),
                navara_source::Source::RasterDem(navara_source::RasterDemSource {
                    source_id: "dem".to_string(),
                    url: String::new(),
                    tms: false,
                    elevation_decoder: Default::default(),
                    tile_size: 512,
                    min_zoom: 0,
                    max_zoom: 14,
                    overscaled_max_zoom: 14,
                }),
            );

        app.update();
        let m = material(&app, mesh_entity);
        assert_eq!(m.opacities, vec![0.1, 0.5, 0.25]);
        assert_eq!(m.colors, vec![0xff0000, 0x00ff00, 0x0000ff]);
        assert_eq!(m.is_hillshades, vec![false, false, true]);
        assert_eq!(
            m.elevation_heatmap_layers
                .iter()
                .map(|d| d.as_ref().map(|d| d.layer_id.as_str()))
                .collect::<Vec<_>>(),
            vec![None, Some("E"), None]
        );
        assert_eq!(
            m.texture_fragments,
            Some(vec![None, None, Some(hillshade)]),
            "the hidden hillshade layer takes no slot"
        );

        for (layer, opacity) in [(e, 0.75), (h, 0.)] {
            let mut l = app.world_mut().get_mut::<TilesLayer>(layer).unwrap();
            if let Some(Appearance::TerrainTile(m)) = l.appearance.as_mut() {
                m.opacity = opacity;
            }
        }
        app.update();
        assert_eq!(material(&app, mesh_entity).opacities, vec![0.1, 0.75, 0.]);
    }

    /// On WebMercator terrain each slot binds its layer's own fragment, looked
    /// up by the sorted layer index: hiding the middle layer must not shift the
    /// next layer onto the hidden layer's texture.
    #[test]
    fn hidden_layers_take_no_slot_on_web_mercator_terrain() {
        let mut app = App::new();
        let fragments: Vec<Entity> = (0..3)
            .map(|_| {
                app.world_mut()
                    .spawn((
                        TileTextureFragmentMarker(0),
                        TextureFragment::with_status("u".into(), TextureFragmentStatus::Success),
                    ))
                    .id()
            })
            .collect();
        let mut raster_qt = RasterTileQuadtree::new_with_linear_qt();
        raster_qt
            .qt
            .initialize_zero(&|(x, y, z)| RasterTile::new(TileXYZ { x, y, z }, 0., 0.));
        let root = raster_qt.qt.zero().unwrap().handle();
        raster_qt
            .qt
            .get_mut(root)
            .unwrap()
            .texture_fragment_entity_ids = Some(fragments.iter().copied().map(Some).collect());

        app.world_mut()
            .spawn((layer("A", 0.1, true, false), Order(0)));
        let b = app
            .world_mut()
            .spawn((layer("B", 0.2, false, false), Order(1)))
            .id();
        app.world_mut()
            .spawn((layer("C", 0.3, true, false), Order(2)));
        let mesh_entity = setup(
            TilingScheme::WebMercator { tms: false },
            None,
            raster_qt,
            &mut app,
        );

        app.update();
        let m = material(&app, mesh_entity);
        assert_eq!(m.opacities, vec![0.1, 0.3]);
        assert_eq!(
            m.texture_fragments,
            Some(vec![Some(fragments[0]), Some(fragments[2])])
        );

        set_show(&mut app, b, true);
        app.update();
        let m = material(&app, mesh_entity);
        assert_eq!(m.opacities, vec![0.1, 0.2, 0.3]);
        assert_eq!(
            m.texture_fragments,
            Some(fragments.iter().copied().map(Some).collect())
        );
    }
}
