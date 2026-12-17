use bevy_ecs::{
    entity::Entity,
    prelude::{Query, Res, ResMut},
};
use navara_buffer_store::BufferStore;
use navara_cesium3dtiles::ModelContentIndex;
use navara_feature_component::render::RenderableFeature;
use navara_fog::{DynamicSse, DynamicSseConfig, Fog, LodFogConfig};
use navara_frame::FrameManager;
use navara_memory::{MemoryLedger, TileCost, UndrawnGpuCost};
use navara_tile::tile::undrawn_drape::TerrainCosts;
use navara_tile_component::{TerrainTileGpuCost, TileHandle};
use navara_vector_tile::{OwningVectorTile, VectorTileGpuCost};

use crate::App;

/// Snapshot of engine memory usage for diagnostics (surfaced to JS via
/// `Core.getMemoryStats`).
#[derive(Debug, Clone, Copy)]
pub struct MemoryStatsData {
    /// WASM-resident `BufferStore` bytes (`total - external`); the JS-side
    /// `InMemoryBufferStore` bytes are reported separately as
    /// `external_buffer_bytes`.
    pub buffer_total_bytes: u64,
    /// Bytes held by `External` `BufferStore` entries — the real data lives in
    /// the JS `InMemoryBufferStore`, not in WASM linear memory.
    pub external_buffer_bytes: u64,
    pub buffer_count: u32,
    /// Every tile's GPU estimate, [`Self::undrawn_gpu_bytes`] included.
    pub gpu_bytes_est: u64,
    /// GPU bytes of terrain drapes the last rendered frame did not draw,
    /// which the engine frees first when the budget is tight
    /// ([`MemoryLedger::undrawn_gpu_bytes`]).
    pub undrawn_gpu_bytes: u64,
    /// CPU bytes held outside `BufferStore` (attribute tables); dominant for
    /// attribute-rich data like Overture.
    pub external_cpu_bytes: u64,
    /// Estimated cost of in-flight fetches reserved at dispatch time
    /// (`ReservedCost`); folded into the gate/pressure usage until the tile
    /// lands or the request aborts.
    pub reserved_bytes: u64,
    /// Estimated GPU bytes of fixed screen-sized allocations (the
    /// postprocessing render-target stack), reported from the JS side.
    pub fixed_gpu_bytes: u64,
    pub budget_bytes: Option<u64>,
    pub evicted_count: u64,
    pub sse_multiplier: f32,
    pub retained_vector: u32,
    pub retained_terrain: u32,
    pub retained_raster: u32,
    pub retained_tiles3d: u32,
}

impl App {
    /// Replaces the owning tile's `TileCost.gpu_est` with the actual GPU byte
    /// size a rendered feature was measured at on the JS side, where the final
    /// GPU-resident form is materialized (decode/expansion happens there, so
    /// Rust-side payload estimates can badly undercount). `feature_bits` is the
    /// `RenderableFeature` entity from the render event (the one
    /// `renderable_feature_added` delivers to JS). No-op if the owner was
    /// already evicted before the report arrived.
    ///
    /// Resolution is per feature kind; a kind without a wired-up owner lookup
    /// is a no-op. Currently wired (two O(1) hops each, no scans — JS reports
    /// per feature, so a scan made tileset load O(N²)):
    ///
    /// **3D Tiles models (glTF/Draco)** — the report *replaces* `gpu_est` on
    /// the owning `RenderedCesium3dTileContent` (decode happens JS-side, so
    /// the payload estimate can badly undercount):
    /// 1. RenderableFeature → ModelGeometry: `transfer_mesh` embeds the
    ///    `ModelGeometry` entity in the `RenderableFeature::Model.feature_id`
    ///    field, so we read it straight off the reported entity.
    /// 2. ModelGeometry → content: `construct_system` records the link in
    ///    [`ModelContentIndex`] (removed on the content's destroy path).
    ///
    /// **Vector tile features (points, billboards, text, polylines,
    /// polygons, scatters)** — the report is what the feature's JS mesh
    /// allocates and grows lazily: its batch data texture, plus a billboard's
    /// image atlas (CPU copy + GPU texture each) and a tile's scatter
    /// instances (their matrices on the GPU). It is *folded into* the owning vector
    /// tile's cost next to the geometry term, replacing this feature's
    /// previous report (`0` clears it — the mesh was disposed):
    /// 1. RenderableFeature → batched feature: `transfer_batched_mesh` embeds
    ///    the batched feature entity in the variant's `feature_id`.
    /// 2. Batched feature → tile: the [`OwningVectorTile`] component inserted
    ///    at tile finalize points back at the `RenderedTile` entity, whose
    ///    [`VectorTileGpuCost`] carries the per-feature terms.
    pub fn report_feature_gpu_bytes(&mut self, feature_bits: u64, gpu_bytes: u64) {
        let renderable_feature = Entity::from_bits(feature_bits);
        let world = self.app.world_mut();

        match world.get::<RenderableFeature>(renderable_feature) {
            // Hop 1: the `Model` variant carries the owning `ModelGeometry` entity.
            Some(RenderableFeature::Model { feature_id, .. }) => {
                let model_geometry = *feature_id;

                // Hop 2: invert ModelGeometry → content via the reverse index.
                let Some(rendered) = world
                    .get_resource::<ModelContentIndex>()
                    .and_then(|idx| idx.content_by_model.get(&model_geometry).copied())
                else {
                    return;
                };
                // Preserve cpu; re-inserting TileCost fires on_discard (subtract old)
                // then on_insert (add new), so the ledger auto-corrects.
                let cpu = world.get::<TileCost>(rendered).map(|t| t.cpu).unwrap_or(0);
                world.entity_mut(rendered).insert(TileCost {
                    cpu,
                    gpu_est: gpu_bytes,
                });
            }
            // Hop 1: these variants carry the batched feature entity.
            Some(
                RenderableFeature::Point { feature_id, .. }
                | RenderableFeature::Billboard { feature_id, .. }
                | RenderableFeature::Text { feature_id, .. }
                | RenderableFeature::Polyline { feature_id, .. }
                | RenderableFeature::Polygon { feature_id, .. }
                | RenderableFeature::Scatter { feature_id, .. },
            ) => {
                let batched_feature = *feature_id;

                // Hop 2: batched feature → owning rendered tile. Non-tiled
                // features (no `OwningVectorTile`) are a no-op — they are
                // user-managed layers outside the tile budget's reach.
                let Some(tile) = world
                    .get::<OwningVectorTile>(batched_feature)
                    .map(|owner| owner.0)
                else {
                    return;
                };
                let Some(mut gpu_cost) = world.get_mut::<VectorTileGpuCost>(tile) else {
                    return;
                };
                gpu_cost.set_js_measured(batched_feature, gpu_bytes);
                let gpu_est = gpu_cost.total();
                // Preserve cpu; re-inserting TileCost auto-corrects the ledger.
                let cpu = world.get::<TileCost>(tile).map(|t| t.cpu).unwrap_or(0);
                world.entity_mut(tile).insert(TileCost { cpu, gpu_est });
            }
            _ => {}
        }
    }

    /// Takes the frontend's report of terrain tile drapes after a rendered
    /// frame: per tile handle, the drape bytes it holds (the composite atlas
    /// and the drape render targets, allocated on the JS side) and whether the
    /// frame drew it (`drawn[i] != 0`). A drawn drape counts in the mesh's
    /// `TileCost` next to its geometry; an undrawn one in its
    /// [`UndrawnGpuCost`], undrawn since the frame of the first report that
    /// found it undrawn (see [`TerrainCosts`]). A handle whose tile is gone is
    /// skipped.
    pub fn report_terrain_drapes(&mut self, handles: &[TileHandle], bytes: &[f64], drawn: &[u8]) {
        debug_assert!(handles.len() == bytes.len() && handles.len() == drawn.len());
        let world = self.app.world_mut();
        let frame = world.resource::<FrameManager>().rendered_frame();
        for ((&handle, &bytes), &drawn) in handles.iter().zip(bytes).zip(drawn) {
            // Resolved through the tile cache: a destroyed tile's entry is
            // gone, so the report never lands on a mesh marked `Deleted`
            // (deferred despawn) while a new mesh reuses the same
            // position-stable handle.
            let Some(entity) = world
                .get_resource::<navara_tile::tile::tile_cache_manager::TileCacheManager>()
                .and_then(|tc| tc.rendered_tile_caches.get(&handle))
                .and_then(|cache| cache.mesh_entity)
            else {
                continue;
            };
            let geometry = world
                .get::<TerrainTileGpuCost>(entity)
                .map_or(0, |cost| cost.geometry);
            let undrawn_since = (drawn == 0).then(|| {
                world
                    .get::<UndrawnGpuCost>(entity)
                    .map_or(frame, |cost| cost.since)
            });
            TerrainCosts::new(geometry, bytes as u64, undrawn_since)
                .insert_now(&mut world.entity_mut(entity));
        }
    }

    /// Updates the LOD fog parameters (distance-based SSE relaxation used by
    /// the tile traversals). This does not affect any visual fog rendering.
    ///
    /// The value is buffered into [`LodFogConfig`] (`init_resource`'d at build)
    /// so a call that arrives BEFORE the first `App::update()` — when the `Fog`
    /// entity has not been spawned yet by the `Startup` system — is not dropped:
    /// the startup spawn reads the resource, and `apply_lod_fog_config` applies
    /// later changes to the live entity. The direct write below keeps the
    /// entity in step the same frame when it already exists.
    pub fn set_lod_fog(&mut self, enabled: bool, density: f64, sse_factor: f64) {
        let world = self.app.world_mut();
        if let Some(mut config) = world.get_resource_mut::<LodFogConfig>() {
            config.enabled = enabled;
            config.density = density;
            config.sse_factor = sse_factor;
        }
        let mut query = world.query::<&mut Fog>();
        for mut fog in query.iter_mut(world) {
            fog.enabled = enabled;
            fog.density = density;
            fog.sse_factor = sse_factor;
        }
    }

    /// Sets the dynamic screen-space-error relaxation (CesiumJS
    /// `dynamicScreenSpaceError` equivalent) applied by every tile traversal
    /// (3D Tiles, terrain, raster, vector), each scaling it by its own max SSE
    /// (`DynamicSseTerm::for_max_sse`).
    /// Buffered into [`DynamicSseConfig`] so a call before the first
    /// `App::update()` is honored, and applied to the live entity directly —
    /// same two-path shape as [`App::set_lod_fog`].
    #[allow(clippy::too_many_arguments)]
    pub fn set_dynamic_sse(
        &mut self,
        enabled: bool,
        density: f64,
        sse_factor: f64,
        height_falloff: f64,
        min_height: f64,
        max_height: f64,
    ) {
        let value = DynamicSse {
            enabled,
            density,
            sse_factor,
            height_falloff,
            min_height,
            max_height,
        };
        let world = self.app.world_mut();
        if let Some(mut config) = world.get_resource_mut::<DynamicSseConfig>() {
            config.0 = value.clone();
        }
        let mut query = world.query::<&mut DynamicSse>();
        for mut dynamic_sse in query.iter_mut(world) {
            *dynamic_sse = value.clone();
        }
    }

    /// Sets the memory-pressure SSE multiplier range: `min` is the resting
    /// base (far tiles are always this much coarser — >1 on mobile), `max`
    /// the ceiling the degrade may rise to under memory pressure.
    pub fn set_sse_multiplier_range(&mut self, min: f32, max: f32) {
        if let Some(mut ledger) = self.app.world_mut().get_resource_mut::<MemoryLedger>() {
            ledger.min_sse_multiplier = min.max(1.0);
            ledger.max_sse_multiplier = max.max(min.max(1.0));
        }
    }

    /// Caps the number of in-flight data fetches per tile pipeline. Mobile
    /// presets lower this to shrink the decode/upload burst on camera moves.
    pub fn set_max_pending_requests(&mut self, value: u32) {
        if let Some(mut limits) = self
            .app
            .world_mut()
            .get_resource_mut::<navara_data_requester::RequestLimits>()
        {
            limits.max_pendings = value;
        }
    }

    /// Caps the number of delegated worker tasks in flight across all task
    /// kinds; the frontend derives it from its worker pool size.
    pub fn set_max_worker_tasks(&mut self, value: u32) {
        if let Some(mut limits) = self
            .app
            .world_mut()
            .get_resource_mut::<navara_worker::WorkerLimits>()
        {
            limits.max_pendings = value;
        }
    }

    /// Reports the pool work the frontend runs outside delegated tasks; it
    /// takes from the delegated-task cap (see `WorkerLimits`).
    pub fn set_worker_external_load(&mut self, value: u32) {
        if let Some(mut limits) = self
            .app
            .world_mut()
            .get_resource_mut::<navara_worker::WorkerLimits>()
        {
            limits.external_load = value;
        }
    }

    /// Pauses or resumes worker intake (see `WorkerLimits`).
    pub fn set_worker_intake_paused(&mut self, paused: bool) {
        if let Some(mut limits) = self
            .app
            .world_mut()
            .get_resource_mut::<navara_worker::WorkerLimits>()
        {
            limits.intake_paused = paused;
        }
    }

    // === Memory budget ===

    pub fn set_cache_bytes(&mut self, bytes: Option<f64>) {
        if let Some(mut ledger) = self.app.world_mut().get_resource_mut::<MemoryLedger>() {
            ledger.budget_bytes = bytes.map(|b| b as u64);
        }
    }

    pub fn set_memory_cost_hints(&mut self, atlas_tile_bytes: f64, raster_tile_bytes: f64) {
        if let Some(mut ledger) = self.app.world_mut().get_resource_mut::<MemoryLedger>() {
            ledger.cost_hints.atlas_tile_bytes = atlas_tile_bytes as u64;
            ledger.cost_hints.raster_tile_bytes = raster_tile_bytes as u64;
        }
    }

    /// Sets the estimated GPU bytes of the fixed, screen-sized render-target
    /// stack (postprocessing ping-pong buffers, gbuffer MRT, depth textures).
    /// The JS side owns those allocations and re-reports on init, resize, and
    /// pass-list changes; see [`MemoryLedger::fixed_gpu_bytes`].
    pub fn set_fixed_gpu_bytes(&mut self, bytes: f64) {
        if let Some(mut ledger) = self.app.world_mut().get_resource_mut::<MemoryLedger>() {
            ledger.fixed_gpu_bytes = bytes as u64;
        }
    }

    pub fn memory_stats(&mut self) -> Option<MemoryStatsData> {
        let retained_vector: u32 = {
            let world = self.app.world_mut();
            let mut query = world.query::<&navara_vector_tile::TileCacheManager>();
            query.iter(world).map(|tc| tc.retained.len() as u32).sum()
        };

        let world = self.app.world();
        let store = world.get_resource::<BufferStore>()?;
        let ledger = world.get_resource::<MemoryLedger>();
        Some(MemoryStatsData {
            // WASM-resident only; the `External` entries' bytes live JS-side
            // (reported separately) so they don't inflate the WASM heap figure.
            buffer_total_bytes: (store.total_bytes() - store.external_bytes()) as u64,
            external_buffer_bytes: store.external_bytes() as u64,
            buffer_count: store.len() as u32,
            gpu_bytes_est: ledger
                .map(|l| l.gpu_bytes_est + l.undrawn_gpu_bytes)
                .unwrap_or(0),
            undrawn_gpu_bytes: ledger.map(|l| l.undrawn_gpu_bytes).unwrap_or(0),
            external_cpu_bytes: ledger.map(|l| l.external_cpu_bytes).unwrap_or(0),
            reserved_bytes: ledger.map(|l| l.reserved_bytes).unwrap_or(0),
            fixed_gpu_bytes: ledger.map(|l| l.fixed_gpu_bytes).unwrap_or(0),
            budget_bytes: ledger.and_then(|l| l.budget_bytes),
            evicted_count: ledger.map(|l| l.evicted_count).unwrap_or(0),
            sse_multiplier: ledger.map(|l| l.sse_multiplier).unwrap_or(1.0),
            retained_vector,
            retained_terrain: world
                .get_resource::<navara_tile::tile::tile_cache_manager::TileCacheManager>()
                .map(|tc| tc.retained.len() as u32)
                .unwrap_or(0),
            retained_raster: world
                .get_resource::<navara_tile::raster::RasterTileCacheManager>()
                .map(|tc| tc.retained.len() as u32)
                .unwrap_or(0),
            retained_tiles3d: world
                .get_resource::<navara_cesium3dtiles::Cesium3dTilesRetentionPool>()
                .map(|pool| pool.entries.len() as u32)
                .unwrap_or(0),
        })
    }
}

/// Sums every layer's fully-evictable retention pool into
/// [`MemoryLedger::retained_evictable_bytes`], so [`MemoryLedger::hard_usage`]
/// (which the load gate and pressure controller read) can exclude the
/// reclaimable cache. Runs in `MemoryAccountingSet` — before `update_sse_pressure`
/// — alongside the other ledger contributors.
///
/// Terrain / raster / 3D Tiles keep a single retention pool as a resource;
/// vector keeps one `TileCacheManager` per layer (a component), so it is summed
/// across the query.
pub fn sync_retained_bytes(
    terrain: Option<Res<navara_tile::tile::tile_cache_manager::TileCacheManager>>,
    raster: Option<Res<navara_tile::raster::RasterTileCacheManager>>,
    tiles3d: Option<Res<navara_cesium3dtiles::Cesium3dTilesRetentionPool>>,
    vector: Query<&navara_vector_tile::TileCacheManager>,
    mut ledger: ResMut<MemoryLedger>,
) {
    let mut total: u64 = 0;
    if let Some(t) = terrain {
        total += t.retained.values().map(|e| e.cost.total()).sum::<u64>();
    }
    if let Some(r) = raster {
        total += r.retained.values().map(|e| e.cost.total()).sum::<u64>();
    }
    if let Some(p) = tiles3d {
        total += p.entries.values().map(|e| e.cost.total()).sum::<u64>();
    }
    for tc in &vector {
        total += tc.retained.values().map(|e| e.cost.total()).sum::<u64>();
    }
    ledger.retained_evictable_bytes = total;
}

#[cfg(test)]
mod lod_fog_tests {
    use super::*;

    #[test]
    fn set_lod_fog_updates_the_fog_entity() {
        let mut app = App::new();
        // First update runs the startup schedule that spawns the Fog entity.
        app.update(0.);

        app.set_lod_fog(false, 4.0e-4, 6.0);

        let world = app.app.world_mut();
        let mut query = world.query::<&Fog>();
        let fog = query
            .iter(world)
            .next()
            .expect("Fog entity should be spawned at startup");
        assert!(!fog.enabled);
        assert_eq!(fog.density, 4.0e-4);
        assert_eq!(fog.sse_factor, 6.0);
    }

    #[test]
    fn set_lod_fog_before_first_update_takes_effect() {
        // `ThreeView.init()` calls `setLodFog` before the render loop's first
        // `App::update()`, so the `Fog` entity does not exist yet: the value must
        // be buffered into `LodFogConfig` and applied once the entity spawns.
        let mut app = App::new();
        // No update yet — the Startup system has not run, so no Fog entity.
        app.set_lod_fog(false, 1.0e-1, 12.0);

        // First update: the Startup spawn seeds from the buffered config.
        app.update(0.);

        let world = app.app.world_mut();
        let mut query = world.query::<&Fog>();
        let fog = query
            .iter(world)
            .next()
            .expect("Fog entity should be spawned at startup");
        assert!(!fog.enabled);
        assert_eq!(fog.density, 1.0e-1);
        assert_eq!(fog.sse_factor, 12.0);
    }
}

#[cfg(test)]
mod report_feature_gpu_bytes_tests {
    use super::*;
    use bevy_ecs::entity::Entity;
    use navara_cesium3dtiles::RenderedCesium3dTileContent;
    use navara_feature_component::model::ModelGeometry;

    /// Spawns a `RenderableFeature::Model` whose `feature_id` points at
    /// `model_geometry` — the same embed `transfer_mesh` builds — so
    /// `report_feature_gpu_bytes` can read the ModelGeometry entity off it (hop 1).
    fn spawn_model_renderable(
        world: &mut bevy_ecs::world::World,
        model_geometry: Entity,
    ) -> Entity {
        world
            .spawn(RenderableFeature::Model {
                coordinates: navara_math::Vec3::ZERO,
                crs: navara_core::CRS::Geocentric,
                active: true,
                material: navara_material::ModelMaterial::default(),
                transform: navara_math::Transform::default(),
                feature_id: model_geometry,
                render_info: Default::default(),
                bin: None,
                metadata: None,
                feature_id_sets: None,
                geometry: Default::default(),
                aabb: navara_core::Aabb::default(),
                feature_batch_id: 0,
                batch_length: 0,
            })
            .id()
    }

    #[test]
    fn replaces_tile_cost_and_corrects_ledger() {
        let mut app = App::new();
        app.update(0.);
        let world = app.app.world_mut();

        // Reproduce the real topology two-hop link: the tile's `feature_id`
        // points at the `ModelGeometry` entity, `ModelContentIndex` maps that
        // entity back to the content, and the reported `RenderableFeature::Model`
        // embeds the `ModelGeometry` entity in its `feature_id` field.
        let model_geometry = world
            .spawn(ModelGeometry {
                coords: navara_math::Vec3::ZERO,
                crs: navara_core::CRS::Geocentric,
            })
            .id();
        let renderable_feature = spawn_model_renderable(world, model_geometry);
        let layer = world.spawn_empty().id();
        let requester = world.spawn_empty().id();

        let content = world
            .spawn((
                RenderedCesium3dTileContent {
                    layer_id: layer,
                    feature_id: Some(model_geometry),
                    data_requester_id: requester,
                    is_visible: true,
                    touched: true,
                },
                TileCost {
                    cpu: 0,
                    gpu_est: 100,
                },
            ))
            .id();
        world
            .resource_mut::<ModelContentIndex>()
            .content_by_model
            .insert(model_geometry, content);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            100
        );

        // JS reports the real decoded size using the `RenderableFeature` id,
        // exactly as the `renderable_feature_added` event delivers it.
        app.report_feature_gpu_bytes(renderable_feature.to_bits(), 5000);

        let rendered_cost = app.app.world().get::<TileCost>(content).copied().unwrap();
        assert_eq!(rendered_cost.gpu_est, 5000);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            5000
        );
    }

    #[test]
    fn unknown_feature_is_a_noop() {
        let mut app = App::new();
        app.update(0.);
        // A bits value with no matching RenderableFeature must not panic.
        app.report_feature_gpu_bytes(Entity::from_bits(123).to_bits(), 5000);
    }

    #[test]
    fn feature_without_owning_tile_is_a_noop() {
        let mut app = App::new();
        app.update(0.);
        // A `RenderableFeature::Model` exists but its `ModelGeometry` is not in
        // the content index (no tile owns it) — the report must not panic.
        let model_geometry = app.app.world_mut().spawn_empty().id();
        let renderable_feature = spawn_model_renderable(app.app.world_mut(), model_geometry);
        app.report_feature_gpu_bytes(renderable_feature.to_bits(), 5000);
    }
}

#[cfg(test)]
mod report_vector_feature_bytes_tests {
    use super::*;
    use bevy_ecs::entity::Entity;

    /// Spawns a `RenderableFeature::Billboard` whose `feature_id` points at
    /// `batched_feature` — the same embed `transfer_batched_mesh` builds — so
    /// `report_feature_gpu_bytes` can read the batched entity off it (hop 1).
    fn spawn_billboard_renderable(
        world: &mut bevy_ecs::world::World,
        batched_feature: Entity,
    ) -> Entity {
        world
            .spawn(RenderableFeature::Billboard {
                coordinates: navara_math::Vec3::ZERO,
                crs: navara_core::CRS::Geocentric,
                active: true,
                material: navara_material::BillboardMaterial::default(),
                transform: navara_math::Transform::default(),
                feature_id: batched_feature,
                render_info: Default::default(),
                geometry: Default::default(),
                feature_batch_id: 0,
                batch_length: 0,
            })
            .id()
    }

    /// Spawns a rendered-tile entity with a geometry-only cost and one owned
    /// batched feature, reproducing the topology the finalize point in
    /// `navara_vector_tile` builds (`OwningVectorTile` + `VectorTileGpuCost`).
    fn spawn_tile_with_feature(app: &mut App, geometry: u64) -> (Entity, Entity, Entity) {
        let world = app.app.world_mut();
        let tile = world
            .spawn((
                VectorTileGpuCost::new(geometry),
                TileCost {
                    cpu: 0,
                    gpu_est: geometry,
                },
            ))
            .id();
        let batched_feature = world.spawn(OwningVectorTile(tile)).id();
        let renderable = spawn_billboard_renderable(world, batched_feature);
        (tile, batched_feature, renderable)
    }

    #[test]
    fn folds_atlas_into_owning_tile_and_corrects_ledger() {
        let mut app = App::new();
        app.update(0.);
        let (tile, _, renderable) = spawn_tile_with_feature(&mut app, 1000);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1000
        );

        // JS reports the measured atlas footprint using the RenderableFeature
        // id, exactly as the `renderable_feature_added` event delivers it.
        app.report_feature_gpu_bytes(renderable.to_bits(), 500);

        let cost = app.app.world().get::<TileCost>(tile).copied().unwrap();
        assert_eq!(cost.gpu_est, 1500);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1500
        );

        // A later report replaces (not accumulates) this feature's atlas term.
        app.report_feature_gpu_bytes(renderable.to_bits(), 200);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1200
        );

        // A zero report clears the term (the JS mesh was disposed).
        app.report_feature_gpu_bytes(renderable.to_bits(), 0);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1000
        );
    }

    #[test]
    fn sums_atlases_across_features_of_one_tile() {
        // One tile can own several billboard meshes (one per layer sharing the
        // source); each reports independently and the terms must sum.
        let mut app = App::new();
        app.update(0.);
        let (tile, _, renderable_a) = spawn_tile_with_feature(&mut app, 1000);
        let world = app.app.world_mut();
        let batched_b = world.spawn(OwningVectorTile(tile)).id();
        let renderable_b = spawn_billboard_renderable(world, batched_b);

        app.report_feature_gpu_bytes(renderable_a.to_bits(), 500);
        app.report_feature_gpu_bytes(renderable_b.to_bits(), 300);

        let cost = app.app.world().get::<TileCost>(tile).copied().unwrap();
        assert_eq!(cost.gpu_est, 1800);
    }

    #[test]
    fn feature_without_owning_tile_is_a_noop() {
        // GeoJSON-style billboards have no `OwningVectorTile`; the report must
        // not panic and must leave the ledger untouched.
        let mut app = App::new();
        app.update(0.);
        let batched_feature = app.app.world_mut().spawn_empty().id();
        let renderable = spawn_billboard_renderable(app.app.world_mut(), batched_feature);
        app.report_feature_gpu_bytes(renderable.to_bits(), 500);
        assert_eq!(app.app.world().resource::<MemoryLedger>().gpu_bytes_est, 0);
    }

    #[test]
    fn despawned_feature_drops_its_term_from_a_live_tile() {
        // One layer of a multi-layer source is removed: its features despawn
        // while the tile stays, and their JS `0` report arrives too late to
        // resolve the despawned feature.
        let mut app = App::new();
        app.update(0.);
        let (tile, batched_feature, renderable) = spawn_tile_with_feature(&mut app, 1000);
        app.report_feature_gpu_bytes(renderable.to_bits(), 500);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1500
        );

        let world = app.app.world_mut();
        world.despawn(renderable);
        world.despawn(batched_feature);
        world.flush();
        app.report_feature_gpu_bytes(renderable.to_bits(), 0);

        let cost = app.app.world().get::<TileCost>(tile).copied().unwrap();
        assert_eq!(cost.gpu_est, 1000);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1000
        );
    }

    #[test]
    fn folds_polygon_batch_texture_into_owning_tile() {
        let mut app = App::new();
        app.update(0.);
        let (tile, batched_feature, _) = spawn_tile_with_feature(&mut app, 1000);
        let polygon = app
            .app
            .world_mut()
            .spawn(RenderableFeature::Polygon {
                coordinates: navara_math::Vec3::ZERO,
                crs: navara_core::CRS::Geocentric,
                active: true,
                material: navara_material::PolygonMaterial::default(),
                geometry: Default::default(),
                outline_geometry: None,
                transform: navara_math::Transform::default(),
                feature_id: batched_feature,
                render_info: Default::default(),
                extent: None,
                bounding_sphere: None,
                feature_batch_id: 0,
                batch_length: 0,
            })
            .id();

        app.report_feature_gpu_bytes(polygon.to_bits(), 400);
        let cost = app.app.world().get::<TileCost>(tile).copied().unwrap();
        assert_eq!(cost.gpu_est, 1400);

        app.report_feature_gpu_bytes(polygon.to_bits(), 0);
        assert_eq!(
            app.app.world().resource::<MemoryLedger>().gpu_bytes_est,
            1000
        );
    }
}

#[cfg(test)]
mod report_terrain_drapes_tests {
    use super::*;
    use navara_component::Deleted;
    use navara_tile::tile::tile_cache_manager::{RenderedTileCache, TileCacheManager};
    use navara_tile_component::TileMeshMarker;

    /// Makes `mesh_entity` the mesh the terrain tile cache holds for `handle`.
    fn register_mesh(world: &mut bevy_ecs::world::World, handle: TileHandle, mesh_entity: Entity) {
        let rendered_tile_entity = world.spawn_empty().id();
        world
            .resource_mut::<TileCacheManager>()
            .rendered_tile_caches
            .insert(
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
    }

    /// A terrain mesh with a geometry-only cost, as `attach_terrain_mesh_cost`
    /// leaves it, registered for `handle`.
    fn spawn_mesh(app: &mut App, handle: TileHandle, geometry: u64) -> Entity {
        let world = app.app.world_mut();
        let mesh = world
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                TerrainTileGpuCost { geometry, drape: 0 },
                TileCost {
                    cpu: 0,
                    gpu_est: geometry,
                },
            ))
            .id();
        register_mesh(world, handle, mesh);
        mesh
    }

    fn frame(app: &App) -> usize {
        app.app.world().resource::<FrameManager>().rendered_frame()
    }

    fn ledger(app: &App) -> (u64, u64) {
        let ledger = app.app.world().resource::<MemoryLedger>();
        (ledger.gpu_bytes_est, ledger.undrawn_gpu_bytes)
    }

    #[test]
    fn a_drawn_drape_adds_to_the_geometry() {
        let mut app = App::new();
        app.update(0.);
        let mesh = spawn_mesh(&mut app, 42, 1000);
        assert_eq!(ledger(&app), (1000, 0));

        app.report_terrain_drapes(&[42], &[500.], &[1]);

        let world = app.app.world();
        assert_eq!(world.get::<TileCost>(mesh).unwrap().gpu_est, 1500);
        assert_eq!(world.get::<TerrainTileGpuCost>(mesh).unwrap().drape, 500);
        assert!(world.get::<UndrawnGpuCost>(mesh).is_none());
        assert_eq!(ledger(&app), (1500, 0));

        // A later report replaces (not accumulates) the drape term.
        app.report_terrain_drapes(&[42], &[200.], &[1]);
        assert_eq!(ledger(&app), (1200, 0));
    }

    #[test]
    fn an_undrawn_drape_counts_beside_usage_since_its_first_undrawn_report() {
        let mut app = App::new();
        // Room for every drape: the engine frees none across the updates.
        app.set_cache_bytes(Some(1e12));
        app.update(0.);
        let mesh = spawn_mesh(&mut app, 42, 1000);
        app.report_terrain_drapes(&[42], &[500.], &[1]);
        let first = frame(&app);

        app.report_terrain_drapes(&[42], &[500.], &[0]);

        let world = app.app.world();
        assert_eq!(world.get::<TileCost>(mesh).unwrap().gpu_est, 1000);
        assert_eq!(world.get::<TerrainTileGpuCost>(mesh).unwrap().drape, 500);
        let undrawn = *world.get::<UndrawnGpuCost>(mesh).unwrap();
        assert_eq!((undrawn.bytes, undrawn.since), (500, first));
        assert_eq!(ledger(&app), (1000, 500));

        // Undrawn again a frame later, with fewer bytes: still undrawn since
        // the first report.
        app.update(16.);
        assert_ne!(frame(&app), first);
        app.report_terrain_drapes(&[42], &[300.], &[0]);
        let undrawn = *app.app.world().get::<UndrawnGpuCost>(mesh).unwrap();
        assert_eq!((undrawn.bytes, undrawn.since), (300, first));
        assert_eq!(ledger(&app), (1000, 300));

        // Drawn again: the drape returns to the tile's cost.
        app.report_terrain_drapes(&[42], &[300.], &[1]);
        assert!(app.app.world().get::<UndrawnGpuCost>(mesh).is_none());
        assert_eq!(ledger(&app), (1300, 0));

        // Undrawn after being drawn: undrawn since this report's frame.
        app.update(32.);
        let later = frame(&app);
        app.report_terrain_drapes(&[42], &[300.], &[0]);
        assert_eq!(
            app.app.world().get::<UndrawnGpuCost>(mesh).unwrap().since,
            later
        );

        // An undrawn tile that holds nothing has nothing undrawn.
        app.report_terrain_drapes(&[42], &[0.], &[0]);
        assert!(app.app.world().get::<UndrawnGpuCost>(mesh).is_none());
        assert_eq!(ledger(&app), (1000, 0));
    }

    #[test]
    fn one_report_carries_several_tiles() {
        let mut app = App::new();
        app.update(0.);
        let drawn = spawn_mesh(&mut app, 1, 100);
        let undrawn = spawn_mesh(&mut app, 2, 100);

        app.report_terrain_drapes(&[1, 2], &[10., 20.], &[1, 0]);

        let world = app.app.world();
        assert_eq!(world.get::<TileCost>(drawn).unwrap().gpu_est, 110);
        assert_eq!(world.get::<TileCost>(undrawn).unwrap().gpu_est, 100);
        assert_eq!(ledger(&app), (210, 20));
    }

    #[test]
    fn unknown_handle_is_a_noop() {
        let mut app = App::new();
        app.update(0.);
        let mesh = spawn_mesh(&mut app, 1, 100);
        // A handle with no terrain tile is skipped; the others still land.
        app.report_terrain_drapes(&[999, 1], &[500., 10.], &[0, 1]);
        assert_eq!(app.app.world().get::<TileCost>(mesh).unwrap().gpu_est, 110);
        assert_eq!(ledger(&app), (110, 0));
    }

    #[test]
    fn skips_deleted_mesh_and_lands_on_live_tile() {
        let mut app = App::new();
        app.update(0.);
        let world = app.app.world_mut();

        // Mid mesh-replacement: an old mesh entity for this handle is marked
        // `Deleted` (deferred despawn) while a new live mesh reuses the same
        // position-stable handle. The drape report must skip the `Deleted` one.
        let handle: TileHandle = 42;
        let deleted_mesh = world
            .spawn((
                TileMeshMarker {
                    handle,
                    ready_parent_tile_handle: None,
                },
                TerrainTileGpuCost {
                    geometry: 1000,
                    drape: 0,
                },
                TileCost {
                    cpu: 0,
                    gpu_est: 1000,
                },
                Deleted,
            ))
            .id();
        let live_mesh = spawn_mesh(&mut app, handle, 2000);

        app.report_terrain_drapes(&[handle], &[500.], &[0]);

        // The drape lands on the live tile; the deleted one is untouched.
        let world = app.app.world();
        assert_eq!(world.get::<UndrawnGpuCost>(live_mesh).unwrap().bytes, 500);
        assert!(world.get::<UndrawnGpuCost>(deleted_mesh).is_none());
        assert_eq!(world.get::<TileCost>(deleted_mesh).unwrap().gpu_est, 1000);
    }

    #[test]
    fn memory_stats_counts_undrawn_drapes_in_the_gpu_estimate() {
        let mut app = App::new();
        app.update(0.);
        spawn_mesh(&mut app, 1, 100);
        spawn_mesh(&mut app, 2, 100);

        app.report_terrain_drapes(&[1, 2], &[10., 20.], &[1, 0]);

        let stats = app.memory_stats().unwrap();
        assert_eq!(stats.gpu_bytes_est, 230);
        assert_eq!(stats.undrawn_gpu_bytes, 20);
    }
}

#[cfg(test)]
mod sse_multiplier_range_tests {
    use super::*;

    #[test]
    fn sets_min_and_max_on_ledger() {
        let mut app = App::new();
        app.update(0.);
        app.set_sse_multiplier_range(2.0, 12.0);
        let ledger = app.app.world().resource::<MemoryLedger>();
        assert_eq!(ledger.min_sse_multiplier, 2.0);
        assert_eq!(ledger.max_sse_multiplier, 12.0);
    }

    #[test]
    fn guards_min_ge_one_and_max_ge_min() {
        let mut app = App::new();
        app.update(0.);
        app.set_sse_multiplier_range(0.5, 0.2);
        let ledger = app.app.world().resource::<MemoryLedger>();
        assert_eq!(ledger.min_sse_multiplier, 1.0);
        assert_eq!(ledger.max_sse_multiplier, 1.0);
    }
}
