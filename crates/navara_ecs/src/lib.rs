#![doc = include_str!("../README.md")]

use bevy_ecs::{
    change_detection::DetectChangesMut,
    entity::Entity,
    query::{With, Without},
    system::SystemState,
    world::Mut,
};
use navara_buffer_store::{BufferStore, Handle};
use navara_camera::{
    CamDirType, CameraControlUpdateEvent, CameraController, CameraDirection, CameraEvent,
    CameraFrustum, CameraGround, CameraMarker, CameraOrientation, CameraStatus, FitBoundsTarget,
    FitBoundsTargets, FlightIdAllocator, FlyToEasing, FrustumEvent, fit_bounds_positions,
    get_heading, get_pitch, get_roll, zoom_target_and_distance,
};
use navara_component::{Deleted, Rendered};
use navara_core::{
    CRS, ElevationDecoder, Extent, LLE, LngLat, Radians, WGS84_64, WGS84_A_64, camera_zoom_level,
    zoom_level_to_camera_distance,
};
use navara_data_requester::DataRequester;
use navara_event::Events;
use navara_feature_component::{
    batch::{FeatureBatchIdMap, GlobalBatchIds},
    batched_geometry::{
        BatchedPolygonGeometry, BatchedPolylineGeometry, TakenPolygonGeometry,
        TakenPolylineGeometry,
    },
    render::RenderableFeature,
};
use navara_frame::FrameManager;
use navara_globe::Globe;
use navara_layer::{LayerDescStore, LayerDescription, LayerId, TerrainLayer};
use navara_material::{PolygonMaterial, PolylineMaterial};
use navara_math::{FloatType, Transform, Vec3};
use navara_source::{Source, SourceStore};
use navara_texture_fragment::{TextureFragmentLoadedEvent, TextureFragmentStatus};
use navara_tile_component::{
    MartiniComponent, RasterTileQuadtree, TerrainExaggeration, TerrainHeightObserver,
    TerrainHeightRangeObserver, TerrainTile, TerrainTileQuadtree, TileHandle,
    TileTerrainDataRequesterQuery, compute_terrain_height_at_point, terrain_height_range,
};
use navara_vector_tile::VectorDrapeSources;
use navara_window::{Window, WindowResizeEvent};
use navara_worker::{
    DelegatedWorkerTasksResult, WorkerTaskCompleted, WorkerTaskCompletedEvent,
    WorkerTaskFailedEvent, WorkerTaskMarker,
};

mod app;
mod batch_property;
#[cfg(test)]
mod layer_lifecycle_tests;
mod memory;
#[cfg(test)]
mod surface_zoom_test;

pub use batch_property::*;
pub use memory::*;
pub use navara_tile::raster::ResolvedRasterTileState;
pub use navara_vector_tile::ResolvedVectorTileState;

pub struct App {
    app: bevy_app::App,
    win: bevy_ecs::entity::Entity,
}

impl App {
    pub fn new() -> Self {
        let mut app = bevy_app::App::new();

        app.add_plugins(app::Plugin);

        let win = app.world_mut().spawn_empty().id();

        Self { app, win }
    }

    pub fn update(&mut self, updated_at: f64) {
        self.set_updated_at(updated_at);
        self.app.update();
    }

    fn set_updated_at(&mut self, at: f64) {
        let Some(mut m) = self.app.world_mut().get_resource_mut::<FrameManager>() else {
            return;
        };
        m.set_updated_at(at);
    }

    pub fn trigger_event(&mut self, ev: navara_input::Input) {
        navara_input::trigger_event(self.app.world_mut(), self.win, ev);
    }

    pub fn read_events(&mut self) -> Option<Events<'_>> {
        let ev = self
            .app
            .world()
            .get_resource::<navara_event_store::EventStore>()?;
        Events::from_event_store(self.app.world(), ev)
    }

    pub fn get_buffer_u8(&self, handle: i32) -> Option<&[u8]> {
        let store = self.app.world().get_resource::<BufferStore>()?;
        store.get_u8(&handle)
    }

    pub fn get_buffer_u32(&self, handle: i32) -> Option<&[u32]> {
        let store = self.app.world().get_resource::<BufferStore>()?;
        store.get_u32(&handle)
    }

    pub fn get_buffer_f32(&self, handle: i32) -> Option<&[f32]> {
        let store = self.app.world().get_resource::<BufferStore>()?;
        store.get_f32(&handle)
    }

    pub fn get_buffer_f64(&self, handle: i32) -> Option<&[f64]> {
        let store = self.app.world().get_resource::<BufferStore>()?;
        store.get_f64(&handle)
    }

    pub fn set_buffer_u8(&mut self, handle: i32, bits: u64, data: Vec<u8>) {
        let Some(mut store) = self.app.world_mut().get_resource_mut::<BufferStore>() else {
            return;
        };
        store.set_u8(handle, data);

        // TODO: This is only for DataRequester, so curve out this function.
        self.app
            .world_mut()
            .write_message(navara_buffer_store::BufferStoreLoadedEvent {
                id: Entity::from_bits(bits),
                ty: navara_buffer_store::BufferType::U8,
                handle,
            });
    }

    /// Mirror of [`set_buffer_u8`](Self::set_buffer_u8) for the JS-side
    /// `InMemoryBufferStore`: registers an `External` entry (byte count only —
    /// the real bytes stay in JS) and fires `BufferStoreLoadedEvent` so the
    /// DataRequester finalizes exactly like a WASM-resident load. An `External`
    /// entry carries no element type, so unlike `set_buffer_u8` this is not
    /// typed; the event's `ty` is nominal (nothing reads it).
    pub fn set_external_buffer(&mut self, handle: i32, bits: u64, byte_len: usize) {
        let Some(mut store) = self.app.world_mut().get_resource_mut::<BufferStore>() else {
            return;
        };
        store.set_external(handle, byte_len);

        // TODO: This is only for DataRequester, so curve out this function.
        self.app
            .world_mut()
            .write_message(navara_buffer_store::BufferStoreLoadedEvent {
                id: Entity::from_bits(bits),
                ty: navara_buffer_store::BufferType::U8,
                handle,
            });
    }

    /// Issue a handle for a JS-side buffer whose real bytes live in the
    /// `InMemoryBufferStore` (byte count only tracked here).
    pub fn new_external_buffer(&mut self, byte_len: usize) -> Option<Handle> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        Some(store.new_external(byte_len))
    }

    /// Drain the handles of `External` entries removed since the last call so
    /// JS can evict them from its `InMemoryBufferStore` map.
    pub fn drain_removed_external_handles(&mut self) -> Vec<i32> {
        let Some(mut store) = self.app.world_mut().get_resource_mut::<BufferStore>() else {
            return Vec::new();
        };
        store.drain_removed_external()
    }

    pub fn new_buffer_u8(&mut self, data: Vec<u8>) -> Option<Handle> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        Some(store.new_u8(data))
    }

    pub fn new_buffer_u32(&mut self, data: Vec<u32>) -> Option<Handle> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        Some(store.new_u32(data))
    }

    pub fn new_buffer_f32(&mut self, data: Vec<f32>) -> Option<Handle> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        Some(store.new_f32(data))
    }

    pub fn new_buffer_f64(&mut self, data: Vec<f64>) -> Option<Handle> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        Some(store.new_f64(data))
    }

    pub fn remove_buffer(&mut self, handle: i32) {
        let Some(mut store) = self.app.world_mut().get_resource_mut::<BufferStore>() else {
            return;
        };
        store.remove(&handle);
    }

    pub fn remove_buffer_u8(&mut self, handle: i32) -> Option<Vec<u8>> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        store.remove_u8(&handle)
    }
    pub fn remove_buffer_u32(&mut self, handle: i32) -> Option<Vec<u32>> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        store.remove_u32(&handle)
    }
    pub fn remove_buffer_f32(&mut self, handle: i32) -> Option<Vec<f32>> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        store.remove_f32(&handle)
    }
    pub fn remove_buffer_f64(&mut self, handle: i32) -> Option<Vec<f64>> {
        let mut store = self.app.world_mut().get_resource_mut::<BufferStore>()?;
        store.remove_f64(&handle)
    }

    pub fn set_tile_mesh_prepared(&mut self, handle: TileHandle) {
        self.app
            .world_mut()
            .write_message(navara_tile::tile::MeshPreparedEvent {
                tile_handle: handle,
            });
    }

    pub fn mark_point_is_rendered(&mut self, bits: u64) {
        let entity = Entity::from_bits(bits);
        let world = self.app.world_mut();
        let mut query = world.query::<&mut RenderableFeature>();

        let Ok(mut feature) = query.get_mut(world, entity) else {
            return;
        };
        // The frontend never reads `is_rendered` back, so the write is not a
        // change: a change re-applies the whole feature there (and re-bakes a
        // draped one). The traversals re-run on `Rendered` instead.
        let render_info = match feature.bypass_change_detection() {
            RenderableFeature::Point { render_info, .. } => render_info,
            RenderableFeature::Billboard { render_info, .. } => render_info,
            RenderableFeature::Text { render_info, .. } => render_info,
            RenderableFeature::Scatter { render_info, .. } => render_info,
            _ => unreachable!("Unexpected RenderableFeature type"),
        };
        render_info.is_rendered = true;
        world.commands().entity(entity).insert(Rendered);
    }

    pub fn mark_polyline_is_rendered(&mut self, bits: u64) {
        let entity = Entity::from_bits(bits);
        let world = self.app.world_mut();
        let mut query = world.query::<&mut RenderableFeature>();

        let Ok(mut feature) = query.get_mut(world, entity) else {
            return;
        };
        // Not a change for the frontend; see `mark_point_is_rendered`.
        let RenderableFeature::Polyline { render_info, .. } = feature.bypass_change_detection()
        else {
            unreachable!("Unexpected RenderableFeature type");
        };
        render_info.is_rendered = true;
        world.commands().entity(entity).insert(Rendered);
    }

    pub fn mark_polygon_is_rendered(&mut self, bits: u64) {
        let entity = Entity::from_bits(bits);
        let world = self.app.world_mut();
        let mut query = world.query::<&mut RenderableFeature>();

        let Ok(mut feature) = query.get_mut(world, entity) else {
            return;
        };
        // Not a change for the frontend; see `mark_point_is_rendered`.
        let RenderableFeature::Polygon { render_info, .. } = feature.bypass_change_detection()
        else {
            unreachable!("Unexpected RenderableFeature type");
        };
        render_info.is_rendered = true;
        world.commands().entity(entity).insert(Rendered);
    }

    pub fn mark_model_is_rendered(&mut self, bits: u64) {
        let entity = Entity::from_bits(bits);
        let world = self.app.world_mut();
        let mut query = world.query::<&mut RenderableFeature>();

        let Ok(mut feature) = query.get_mut(world, entity) else {
            return;
        };
        let RenderableFeature::Model { render_info, .. } = feature.as_mut() else {
            unreachable!("Unexpected RenderableFeature type");
        };
        render_info.is_rendered = true;
        world.commands().entity(entity).insert(Rendered);
    }

    pub fn trigger_data_requester_loaded(&mut self, bits: u64, handle: i32) {
        self.app
            .world_mut()
            .write_message(navara_buffer_store::BufferStoreLoadedEvent {
                id: Entity::from_bits(bits),
                ty: navara_buffer_store::BufferType::U8,
                handle,
            });
    }

    pub fn trigger_data_requester_failed(&mut self, bits: u64, handle: i32) {
        self.app
            .world_mut()
            .write_message(navara_buffer_store::BufferStoreFailedEvent {
                id: Entity::from_bits(bits),
                handle,
            });
    }

    pub fn resize(&mut self, width: FloatType, height: FloatType, pixel_ratio: FloatType) {
        let Some(mut window_res) = self.app.world_mut().get_resource_mut::<Window>() else {
            return;
        };

        window_res.height = height * pixel_ratio;
        window_res.width = width * pixel_ratio;
        window_res.pixel_ratio = pixel_ratio;

        self.app.world_mut().write_message(WindowResizeEvent {
            width,
            height,
            pixel_ratio,
        });
    }

    pub fn trigger_texture_fragment_loaded(&mut self, bits: u64, status: TextureFragmentStatus) {
        self.app
            .world_mut()
            .write_message(TextureFragmentLoadedEvent {
                id: Entity::from_bits(bits),
                status,
            });
    }

    pub fn trigger_worker_task_completed(&mut self, bits: u64, result: DelegatedWorkerTasksResult) {
        self.app
            .world_mut()
            .write_message(WorkerTaskCompletedEvent {
                parameters_id: Entity::from_bits(bits),
                result,
            });
    }

    /// Report a delegated task that ended without a deliverable result so the
    /// engine releases its delegator (see [`WorkerTaskFailedEvent`]).
    pub fn trigger_worker_task_failed(&mut self, delegator_bits: u64) {
        self.app.world_mut().write_message(WorkerTaskFailedEvent {
            delegator_id: Entity::from_bits(delegator_bits),
        });
    }

    /// Adds a layer under `layer_id`, which must never have been used, a
    /// deleted layer's id included: `navara_wasm`'s `addLayer` generates a new
    /// one per add.
    pub fn add_layer(&mut self, layer_id: &str, desc: LayerDescription) {
        if let Some(mut layer_desc_store) =
            self.app.world_mut().get_resource_mut::<LayerDescStore>()
        {
            layer_desc_store.add(layer_id.to_owned(), desc.clone());
        }

        self.app
            .world_mut()
            .write_message(navara_layer_event::AddLayerEvent { desc });
    }

    pub fn get_layer_index(&self, layer_id: &str) -> Option<usize> {
        let store = self.app.world().get_resource::<LayerDescStore>()?;
        store.get_order(layer_id).copied()
    }

    /// The source-based layer type (`vector`/`raster`/`terrain`/`3d-tiles`) of a
    /// layer — the same type accepted by `build_source_layer`. `update_layer`
    /// uses this so a partial update payload doesn't need to repeat `type`.
    pub fn get_layer_type(&self, layer_id: &str) -> Option<&'static str> {
        Some(match self.layer_description(layer_id)? {
            LayerDescription::Tiles(_) => "raster",
            LayerDescription::Terrain(_) => "terrain",
            LayerDescription::GeoJson(_) | LayerDescription::Mvt(_) => "vector",
            LayerDescription::B3dm(_)
            | LayerDescription::Pnts(_)
            | LayerDescription::Cesium3dTiles(_) => "3d-tiles",
        })
    }

    /// The description JS named last for a layer: its pending reset's while
    /// one is queued, as the reset re-adds the layer from it; the store holds
    /// the description from before the reset, or none once the teardown ran.
    pub fn get_layer_description(&self, layer_id: &str) -> Option<LayerDescription> {
        self.layer_description(layer_id).cloned()
    }

    fn layer_description(&self, layer_id: &str) -> Option<&LayerDescription> {
        let world = self.app.world();
        world
            .get_resource::<navara_layer_event::LayerReloadQueue>()
            .and_then(|queue| {
                queue
                    .pending
                    .iter()
                    .find(|reload| reload.layer_id == layer_id)
            })
            .map(|reload| &reload.desc)
            .or_else(|| world.get_resource::<LayerDescStore>()?.get(layer_id))
    }

    pub fn update_layer(&mut self, layer_id: &str, mut desc: LayerDescription) {
        // A pending reset re-adds the layer from its description and tears
        // down the entity an update event would reach.
        if let Some(mut queue) = self
            .app
            .world_mut()
            .get_resource_mut::<navara_layer_event::LayerReloadQueue>()
            && let Some(reload) = queue
                .pending
                .iter_mut()
                .find(|reload| reload.layer_id == layer_id)
        {
            reload.desc = desc;
            return;
        }

        match &mut desc {
            LayerDescription::GeoJson(layer) => {
                for appearance in &layer.appearances {
                    self.app
                        .world_mut()
                        .write_message(navara_layer_event::UpdateLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            appearance: appearance.clone(),
                            elevation_heatmap_config: None,
                            hillshade_config: None,
                        });
                }
            }
            LayerDescription::B3dm(layer) => {
                for appearance in &layer.appearances {
                    self.app
                        .world_mut()
                        .write_message(navara_layer_event::UpdateLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            appearance: appearance.clone(),
                            elevation_heatmap_config: None,
                            hillshade_config: None,
                        });
                }
            }
            LayerDescription::Pnts(layer) => {
                for appearance in &layer.appearances {
                    self.app
                        .world_mut()
                        .write_message(navara_layer_event::UpdateLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            appearance: appearance.clone(),
                            elevation_heatmap_config: None,
                            hillshade_config: None,
                        });
                }
            }
            LayerDescription::Cesium3dTiles(layer) => {
                for appearance in &layer.appearances {
                    self.app
                        .world_mut()
                        .write_message(navara_layer_event::UpdateLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            appearance: appearance.clone(),
                            elevation_heatmap_config: None,
                            hillshade_config: None,
                        });
                }
            }
            LayerDescription::Mvt(layer) => {
                for appearance in &layer.appearances {
                    self.app
                        .world_mut()
                        .write_message(navara_layer_event::UpdateLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            appearance: appearance.clone(),
                            elevation_heatmap_config: None,
                            hillshade_config: None,
                        });
                }
            }
            LayerDescription::Tiles(layer) => {
                if let Some(appearance) = layer.appearance.clone() {
                    self.app
                        .world_mut()
                        .write_message(navara_layer_event::UpdateLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            appearance,
                            elevation_heatmap_config: layer.elevation_heatmap_config.clone(),
                            hillshade_config: layer.hillshade_config.clone(),
                        });
                }
            }
            LayerDescription::Terrain(layer) => {
                // `Appearance` has no terrain variant, so terrain material updates
                // flow through a dedicated event. A source change is handled by
                // rebuilding the layer in `Core::update_layer`, not here.
                if let Some(material) = layer.appearance.clone() {
                    self.app.world_mut().write_message(
                        navara_layer_event::UpdateTerrainLayerEvent {
                            layer_id: LayerId(layer_id.to_owned()),
                            material,
                        },
                    );
                }
            }
        }

        if let Some(mut layer_desc_store) =
            self.app.world_mut().get_resource_mut::<LayerDescStore>()
        {
            layer_desc_store.update(layer_id.to_owned(), desc.clone());
        }
    }

    /// Deletes a layer. Its description goes at once, so the rest of the JS
    /// task sees no layer (`get_layer_index`, `update_layer`); its entity is
    /// torn down in the next frame.
    pub fn delete_layer(&mut self, layer_id: &str) {
        let world = self.app.world_mut();
        if let Some(mut source_store) = world.get_resource_mut::<SourceStore>() {
            source_store.unlink_layer(layer_id);
        }

        // Drop any queued reset for this layer so an in-flight source update can't
        // re-add (resurrect) a layer the caller has explicitly deleted.
        let mut reset_kind = None;
        if let Some(mut queue) = world.get_resource_mut::<navara_layer_event::LayerReloadQueue>() {
            queue.pending.retain(|reload| {
                let queued = reload.layer_id == layer_id;
                if queued {
                    reset_kind = Some(navara_layer_event::LayerKind::from(&reload.desc));
                }
                !queued
            });
        }

        let stored_kind = world
            .get_resource_mut::<LayerDescStore>()
            .and_then(|mut store| {
                let kind = store.get(layer_id).map(navara_layer_event::LayerKind::from);
                store.delete(layer_id);
                kind
            });
        // A queued reset has asked for the teardown already. Terrain still gets
        // a plain one, as its marker's `reset` decides whether the globe keeps
        // the tiling scheme; `process_delete_events` merges the two when the
        // reset's has not run yet.
        let kind = match (stored_kind, reset_kind) {
            (kind, None) => kind,
            (_, Some(navara_layer_event::LayerKind::Terrain)) => {
                Some(navara_layer_event::LayerKind::Terrain)
            }
            (_, Some(_)) => None,
        };
        if let Some(kind) = kind {
            world.write_message(navara_layer_event::DeleteLayerEvent {
                layer_id: LayerId(layer_id.to_owned()),
                kind,
                reset: false,
            });
        }
    }

    /// Record that a layer references a source so the source is reference-counted
    /// and protected from deletion while in use.
    pub fn link_layer_source(&mut self, layer_id: &str, source_id: &str) {
        if let Some(mut source_store) = self.app.world_mut().get_resource_mut::<SourceStore>() {
            source_store.link_layer(layer_id.to_owned(), source_id);
        }
    }

    /// Drop a layer's reference to its current source (decrementing that source's
    /// count), without deleting the layer. Used when a layer is re-pointed at a
    /// different source so the old source is dereferenced but kept.
    pub fn unlink_layer_source(&mut self, layer_id: &str) {
        if let Some(mut source_store) = self.app.world_mut().get_resource_mut::<SourceStore>() {
            source_store.unlink_layer(layer_id);
        }
    }

    pub fn add_source(&mut self, source_id: &str, source: Source) {
        // A duplicate id overrides the existing source (later wins) while keeping
        // its reference count.
        if let Some(mut source_store) = self.app.world_mut().get_resource_mut::<SourceStore>() {
            source_store.add(source_id.to_owned(), source);
        }
    }

    // TODO: Remove with the legacy layer API.
    /// Register an implicit source created for a legacy layer. Unlike
    /// [`add_source`](Self::add_source), the source is reclaimed automatically
    /// once the referencing layer is deleted.
    pub fn add_implicit_source(&mut self, source_id: &str, source: Source) {
        if let Some(mut source_store) = self.app.world_mut().get_resource_mut::<SourceStore>() {
            source_store.add_implicit(source_id.to_owned(), source);
        }
    }

    pub fn update_source(&mut self, source_id: &str, source: Source) {
        if let Some(mut source_store) = self.app.world_mut().get_resource_mut::<SourceStore>() {
            source_store.update(source_id.to_owned(), source);
        }
    }

    /// Remove a source and its resources, returning whether it was deleted.
    ///
    /// Returns `false` (and deletes nothing) while any layer still references the
    /// source, or if the source id is unknown; `true` once it has been removed.
    /// Sources own no ECS entities, so removing the store entry is the cleanup.
    pub fn delete_source(&mut self, source_id: &str) -> bool {
        if let Some(mut source_store) = self.app.world_mut().get_resource_mut::<SourceStore>() {
            let ref_count = source_store.ref_count(source_id);
            if ref_count > 0 {
                #[cfg(feature = "debug")]
                bevy_log::warn!(
                    "Cannot delete source `{source_id}` while {ref_count} layer(s) reference it"
                );
                return false;
            }
            return source_store.delete(source_id).is_some();
        }
        false
    }

    /// The ids of every layer currently referencing `source_id`.
    pub fn layers_for_source(&self, source_id: &str) -> Vec<String> {
        self.app
            .world()
            .get_resource::<SourceStore>()
            .map(|store| store.layers_for_source(source_id))
            .unwrap_or_default()
    }

    /// Reset a layer: tear down its current resources and re-add it with `desc`
    /// once the teardown completes. Used when a referenced source changes so the
    /// layer reloads against the new fetch config.
    ///
    /// The source reference is intentionally left intact (this does not go through
    /// [`delete_layer`](Self::delete_layer), which would unlink it), so the layer
    /// keeps its single reference across the reset. The re-add is deferred until
    /// teardown finishes — see `navara_layer_event::flush_layer_reloads`. A
    /// layer the store does not hold, such as a deleted one, is left alone.
    pub fn reset_layer(&mut self, layer_id: &str, desc: LayerDescription) {
        let world = self.app.world_mut();
        // Dedup: several source updates can land within one teardown window
        // (e.g. dragging a source-level slider). Only one entity is ever torn
        // down, so replace any existing pending reload's description instead of
        // enqueuing a duplicate — otherwise `flush_layer_reloads` would re-add
        // the same layer once per queued entry. Keep the first-captured order;
        // the queued reset has asked for the teardown already.
        if let Some(mut queue) = world.get_resource_mut::<navara_layer_event::LayerReloadQueue>()
            && let Some(existing) = queue
                .pending
                .iter_mut()
                .find(|reload| reload.layer_id == layer_id)
        {
            existing.desc = desc;
            return;
        }

        // Capture the layer's current order index before teardown drops it, so the
        // re-add can restore it and `get_layer_index` stays stable across the reset.
        let Some((kind, order)) = world.get_resource::<LayerDescStore>().and_then(|store| {
            let kind = navara_layer_event::LayerKind::from(store.get(layer_id)?);
            Some((kind, store.get_order(layer_id).copied()))
        }) else {
            return;
        };

        world.write_message(navara_layer_event::DeleteLayerEvent {
            layer_id: LayerId(layer_id.to_owned()),
            kind,
            reset: true,
        });
        if let Some(mut queue) = world.get_resource_mut::<navara_layer_event::LayerReloadQueue>() {
            queue.pending.push(navara_layer_event::PendingReload {
                layer_id: layer_id.to_owned(),
                desc,
                seen_alive: false,
                order,
            });
        }
    }

    pub fn get_source_type(&self, source_id: &str) -> Option<&str> {
        let store = self.app.world().get_resource::<SourceStore>()?;
        Some(store.get(source_id)?.source_type())
    }

    pub fn get_source_description(&self, source_id: &str) -> Option<Source> {
        let store = self.app.world().get_resource::<SourceStore>()?;
        store.get(source_id).cloned()
    }

    /// Exaggeration of the surface rendered from `source_id`: that of the
    /// terrain layer `sync_terrain_exaggeration` mirrors when it renders
    /// `source_id`, identity otherwise. An `update_layer` is reflected from
    /// the next frame.
    pub fn terrain_exaggeration_for_source(&mut self, source_id: &str) -> TerrainExaggeration {
        let world = self.app.world_mut();
        let mut layers = world.query::<&TerrainLayer>();
        layers
            .iter(world)
            .next()
            .filter(|layer| layer.source_id.as_deref() == Some(source_id))
            .map(TerrainExaggeration::of_layer)
            .unwrap_or_default()
    }

    pub fn has_data_requester(&mut self, bits: u64) -> bool {
        let entity = Entity::from_bits(bits);
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<&DataRequester, Without<Deleted>>();

        query.get(world, entity).is_ok()
    }

    pub fn has_worker_task(&mut self, bits: u64) -> bool {
        let entity = Entity::from_bits(bits);
        let world = self.app.world_mut();
        let mut query = world
            .query_filtered::<&WorkerTaskMarker, (Without<Deleted>, Without<WorkerTaskCompleted>)>(
            );

        query.get(world, entity).is_ok()
    }

    pub fn get_martini(&mut self, martini_id: u64) -> Option<&MartiniComponent> {
        let martini_id = Entity::from_bits(martini_id);
        let world = self.app.world_mut();
        let mut query = world.query::<&MartiniComponent>();

        query.get(world, martini_id).ok()
    }

    pub fn get_tile(&mut self, handle: TileHandle) -> Option<&TerrainTile> {
        let world = self.app.world_mut();
        let qt = world.get_resource::<TerrainTileQuadtree>()?;

        qt.qt.get(handle)
    }

    pub fn calc_meters_per_texel(
        &mut self,
        tile_handle: TileHandle,
        texture_zoom: usize,
        texture_width: u32,
    ) -> Option<f32> {
        let world = self.app.world_mut();
        let qt = world.get_resource::<TerrainTileQuadtree>()?;
        let tile = qt.qt.get(tile_handle)?;

        // Delegate to pure function in navara_core
        Some(navara_core::calc_meters_per_texel(
            tile.coords.y,
            tile.coords.z,
            texture_zoom,
            texture_width,
            WGS84_64.a,
        ))
    }

    /// Buffer handle of the tile's loaded raw DEM bytes, the height data a
    /// descendant's upsample resamples from. `None` unless the DEM has landed.
    pub fn get_terrain_dem_bytes(
        &mut self,
        handle: TileHandle,
    ) -> Option<navara_buffer_store::Handle> {
        let world = self.app.world_mut();
        let qt = world.get_resource::<TerrainTileQuadtree>()?;
        let terrain_data = qt.qt.get(handle)?.terrain_data.as_ref()?;
        let requester = world.get::<DataRequester>(terrain_data.data_requester_entity_id()?)?;
        requester.is_succeeded().then_some(requester.handle)
    }

    /// The WebMercator texturized-vector tiles handed over to drape on a terrain tile,
    /// flattened across clamp-to-ground vector layers for the wasm boundary (see
    /// [`VectorDrapeSources`](navara_vector_tile::VectorDrapeSources)). The frontend re-reads
    /// a tile when its handle is listed in the `vector_drape_changed` event.
    pub fn get_vector_tiles(&self, handle: TileHandle) -> Vec<ResolvedVectorTileState> {
        self.app
            .world()
            .get_resource::<VectorDrapeSources>()
            .map(|sources| sources.handed(handle).to_vec())
            .unwrap_or_default()
    }

    /// Resolve the WebMercator raster tiles to bake into per-layer drape render targets
    /// for a terrain tile, flattened across the baked (non-hillshade, elevation
    /// heatmaps included) layers for the wasm boundary. Only Geographic terrain bakes —
    /// WebMercator terrain drapes 1:1 through the per-slot material path (and keeps the
    /// snapshot empty) — so this returns empty there. Reads the per-revision
    /// [`RasterBakeSnapshot`](navara_tile::raster::RasterBakeSnapshot) (sorted baked
    /// layers + loaded fragment set — this runs per visible terrain tile, so it must
    /// not rebuild them) and delegates the N:M overlap + per-layer budget logic to
    /// [`resolve_raster_tile_states`](navara_tile::raster::resolve_raster_tile_states).
    pub fn get_raster_tiles(&mut self, handle: TileHandle) -> Vec<ResolvedRasterTileState> {
        let world = self.app.world();

        let Some(snapshot) = world.get_resource::<navara_tile::raster::RasterBakeSnapshot>() else {
            return vec![];
        };
        if snapshot.layers.is_empty() {
            return vec![];
        }

        let Some((terrain_extent, terrain_is_geographic)) = world
            .get_resource::<TerrainTileQuadtree>()
            .and_then(|qt| qt.qt.get(handle))
            .map(|tile| (tile.extent, tile.tiling_scheme.is_geographic()))
        else {
            return vec![];
        };
        if !terrain_is_geographic {
            return vec![];
        }

        let Some(raster_qt) = world.get_resource::<RasterTileQuadtree>() else {
            return vec![];
        };

        navara_tile::raster::resolve_raster_tile_states(
            raster_qt,
            &terrain_extent,
            terrain_is_geographic,
            &snapshot.layers,
            &|e| snapshot.loaded.contains(&e),
        )
    }

    /// Monotonic counter that changes only when the raster drape resolution could have
    /// changed (a raster traverse ran — fragment loads and layer/terrain changes are
    /// inputs of its change gate). The web side reads this once per frame and skips the
    /// per-terrain-tile `get_raster_tiles` calls while it is unchanged.
    pub fn raster_revision(&self) -> u32 {
        self.app
            .world()
            .get_resource::<navara_tile::raster::RasterResolveRevision>()
            .map(|r| r.0)
            .unwrap_or(0)
    }

    pub fn get_tile_elevation_decoder(&mut self, handle: TileHandle) -> Option<ElevationDecoder> {
        let world = self.app.world_mut();
        let qt = world.get_resource::<TerrainTileQuadtree>()?;

        let tile = qt.qt.get(handle).unwrap();
        tile.terrain_data.as_ref()?.decoder().copied()
    }

    pub fn get_buffer_store(&self) -> Option<&BufferStore> {
        let world = self.app.world();
        world.get_resource::<BufferStore>()
    }

    pub fn get_buffer_store_mut(&mut self) -> Option<Mut<'_, BufferStore>> {
        let world = self.app.world_mut();
        world.get_resource_mut::<BufferStore>()
    }

    /// Take polygon geometry data from BufferStore via the `BatchedPolygonGeometry` component.
    /// Returns owned Vecs ready for WASM transfer, along with batch IDs and material.
    pub fn take_batched_polygon_geometry(
        &mut self,
        batched_feature_id: u64,
    ) -> Option<(TakenPolygonGeometry, GlobalBatchIds, PolygonMaterial)> {
        let entity = Entity::from_bits(batched_feature_id);
        let world = self.app.world_mut();
        // Read small component data (handles + CRS) and drop the entity borrow
        let (geom, batch_ids, material) = {
            let entity_ref = world.get_entity(entity).ok()?;
            let batch_ids = entity_ref.get::<GlobalBatchIds>()?.clone();
            let material = entity_ref.get::<PolygonMaterial>()?.clone();
            let geom = entity_ref.get::<BatchedPolygonGeometry>()?.clone();
            (geom, batch_ids, material)
        };
        let mut buf = world.get_resource_mut::<BufferStore>()?;
        let taken = geom.take_from_buf(&mut buf);
        Some((taken, batch_ids, material))
    }

    /// Take polyline geometry data from BufferStore via the `BatchedPolylineGeometry` component.
    /// Returns owned Vecs ready for WASM transfer, along with batch IDs and material.
    pub fn take_batched_polyline_geometry(
        &mut self,
        batched_feature_id: u64,
    ) -> Option<(TakenPolylineGeometry, GlobalBatchIds, PolylineMaterial)> {
        let entity = Entity::from_bits(batched_feature_id);
        let world = self.app.world_mut();
        let (geom, batch_ids, material) = {
            let entity_ref = world.get_entity(entity).ok()?;
            let batch_ids = entity_ref.get::<GlobalBatchIds>()?.clone();
            let material = entity_ref.get::<PolylineMaterial>()?.clone();
            let geom = entity_ref.get::<BatchedPolylineGeometry>()?.clone();
            (geom, batch_ids, material)
        };
        let mut buf = world.get_resource_mut::<BufferStore>()?;
        let taken = geom.take_from_buf(&mut buf);
        Some((taken, batch_ids, material))
    }

    /// Find the entity owning `global_batch_id`, the feature ordinal (the row
    /// index into the batch properties) of the picked instance, and the
    /// feature's canonical global batch id (Its first instance's id. The id
    /// the evaluator reports, so callers can correlate picks with styling).
    pub fn search_feature_entity_by_global_batch_id(
        &self,
        global_batch_id: &u32,
    ) -> Option<(Entity, usize, u32)> {
        let map = self.app.world().get_resource::<FeatureBatchIdMap>()?;

        map.map.iter().find_map(|(entity, batch_ids)| {
            self.get_buffer_u32(batch_ids.handle).and_then(|vec_ids| {
                vec_ids
                    .iter()
                    .position(|id| id == global_batch_id)
                    .map(|instance| {
                        // Multi-instance features (e.g. MultiPoint) share one
                        // property row across instances; resolve the instance
                        // position to the owning feature's ordinal and to the
                        // feature's first instance (canonical) id.
                        match batch_ids
                            .instance_feature_indices
                            .and_then(|handle| self.get_buffer_u32(handle))
                            .and_then(|indices| {
                                let feature = indices.get(instance).copied()?;
                                let first = indices.iter().position(|&f| f == feature)?;
                                let canonical_id = vec_ids.get(first).copied()?;
                                Some((feature as usize, canonical_id))
                            }) {
                            Some((feature_index, canonical_id)) => {
                                (*entity, feature_index, canonical_id)
                            }
                            None => (*entity, instance, *global_batch_id),
                        }
                    })
            })
        })
    }

    pub fn change_camera(
        &mut self,
        position: Option<Vec<FloatType>>,
        pitch: Option<FloatType>,
        heading: Option<FloatType>,
        roll: Option<FloatType>,
        distance: Option<FloatType>,
    ) {
        let pos = position.and_then(|v| (v.len() == 3).then(|| Vec3::new(v[0], v[1], v[2])));
        self.app.world_mut().write_message(CameraEvent::Change {
            position: pos,
            orientation: Some(CameraOrientation {
                pitch,
                heading,
                roll,
            }),
            distance,
        });
    }

    pub fn move_camera(&mut self, direction: CameraDirection, amount: FloatType) {
        self.app.world_mut().write_message(CameraEvent::Translate {
            direction: CamDirType::Standard(direction),
            amount,
        });
    }

    pub fn move_camera_with_direction(&mut self, direction: Vec<FloatType>, amount: FloatType) {
        if direction.len() != 3 {
            return;
        }
        self.app.world_mut().write_message(CameraEvent::Translate {
            direction: CamDirType::Custom(Vec3::new(direction[0], direction[1], direction[2])),
            amount,
        });
    }

    /// Starts a camera flight and returns its id. The flight's terminal
    /// record is delivered later as a `CameraFlightEnded` event carrying the
    /// same id.
    #[allow(clippy::too_many_arguments)]
    pub fn fly_to(
        &mut self,
        position: Option<Vec<FloatType>>,
        pitch: Option<FloatType>,
        heading: Option<FloatType>,
        roll: Option<FloatType>,
        duration: Option<FloatType>,
        max_height: Option<FloatType>,
        distance: Option<FloatType>,
        easing: Option<u8>,
    ) -> u32 {
        let id = self
            .app
            .world_mut()
            .get_resource_or_insert_with(FlightIdAllocator::default)
            .allocate();

        let pos = position.and_then(|v| (v.len() == 3).then(|| Vec3::new(v[0], v[1], v[2])));
        self.app.world_mut().write_message(CameraEvent::FlyTo {
            position: pos,
            orientation: Some(CameraOrientation {
                pitch,
                heading,
                roll,
            }),
            duration,
            max_height,
            distance,
            easing: easing.and_then(|v| FlyToEasing::try_from(v).ok()),
            id,
        });

        id
    }

    /// Starts a flight that frames `positions` (`[lng, lat, height]`
    /// triples) or `bbox` (`[west, south, east, north]`) in the canvas less
    /// `padding` (`[top, right, bottom, left]`, CSS pixels), and returns its
    /// id. When no camera frames them, the flight ends at once as not
    /// completed, through the same `CameraFlightEnded` event as `fly_to`.
    #[allow(clippy::too_many_arguments)]
    pub fn fit_bounds(
        &mut self,
        positions: Option<Vec<FloatType>>,
        bbox: Option<Vec<FloatType>>,
        padding: Vec<FloatType>,
        heading: Option<FloatType>,
        pitch: Option<FloatType>,
        duration: Option<FloatType>,
        max_height: Option<FloatType>,
        easing: Option<u8>,
    ) -> u32 {
        let id = self
            .app
            .world_mut()
            .get_resource_or_insert_with(FlightIdAllocator::default)
            .allocate();

        let target = match bbox.as_deref() {
            Some(&[west, south, east, north]) => FitBoundsTarget::Box {
                west,
                south,
                east,
                north,
            },
            _ => FitBoundsTarget::Positions(
                positions
                    .unwrap_or_default()
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .map(|&[lng, lat, height]| Vec3::new(lng, lat, height))
                    .collect(),
            ),
        };
        let padding = match padding.as_slice() {
            &[top, right, bottom, left] => [top, right, bottom, left],
            _ => [0.; 4],
        };
        let world = self.app.world_mut();
        world
            .get_resource_or_insert_with(FitBoundsTargets::default)
            .insert(id, fit_bounds_positions(&target));
        world.write_message(CameraEvent::FitBounds {
            padding,
            heading,
            pitch,
            duration,
            max_height,
            easing: easing.and_then(|v| FlyToEasing::try_from(v).ok()),
            id,
        });

        id
    }

    pub fn look_at(&mut self, target: Vec<FloatType>, offset: Vec<FloatType>) {
        self.app.world_mut().write_message(CameraEvent::LookAt {
            target: Vec3::new(target[0], target[1], target[2]),
            offset: Vec3::new(offset[0], offset[1], offset[2]),
        });
    }

    pub fn camera_follow(
        &mut self,
        enabled: bool,
        target: Option<Vec<FloatType>>,
        offset: Option<Vec<FloatType>>,
    ) {
        let target_vec3 = target.and_then(|v| (v.len() == 3).then(|| Vec3::new(v[0], v[1], v[2])));
        let offset_vec3 = offset.and_then(|v| (v.len() == 3).then(|| Vec3::new(v[0], v[1], v[2])));

        self.app.world_mut().write_message(CameraEvent::Follow {
            enabled,
            target: target_vec3,
            offset: offset_vec3,
        });
    }

    pub fn camera_free_look(&mut self, enabled: bool, target: Option<Vec<FloatType>>) {
        let target_vec3 = target.and_then(|v| (v.len() == 3).then(|| Vec3::new(v[0], v[1], v[2])));

        self.app
            .world_mut()
            .write_message(CameraEvent::FollowFreeLook {
                enabled,
                target: target_vec3,
            });
    }

    pub fn get_camera_status(&mut self) -> Option<CameraStatus> {
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<&CameraStatus, With<CameraMarker>>();

        if let Some(cam_st) = query.iter(world).next() {
            return Some(cam_st.clone());
        }

        None
    }

    pub fn get_camera_position_lle(&mut self) -> Option<Vec<FloatType>> {
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<&Transform, With<CameraMarker>>();

        if let Some(transform) = query.iter(world).next() {
            let lle = CRS::Geocentric.to_lle(WGS84_64, transform.translation, 0.0);
            let start = lle.deg();
            return Some(vec![start.lng.val(), start.lat.val(), start.height.val()]);
        }

        None
    }

    pub fn get_camera_position_ecef(&mut self) -> Option<Vec<FloatType>> {
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<&Transform, With<CameraMarker>>();

        if let Some(transform) = query.iter(world).next() {
            return Some(vec![
                transform.translation.x,
                transform.translation.y,
                transform.translation.z,
            ]);
        }

        None
    }

    pub fn get_camera_orientation(&mut self) -> Option<(FloatType, FloatType, FloatType)> {
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<&Transform, With<CameraMarker>>();

        if let Some(transform) = query.iter(world).next() {
            return Some((
                get_heading(transform),
                get_pitch(transform),
                get_roll(transform),
            ));
        }

        None
    }

    /// The whole camera in one query: `[lng, lat, height, heading, pitch,
    /// roll, fov]`; angles in degrees (fov is the vertical field of view),
    /// height in meters above the ellipsoid.
    pub fn get_camera_state(&mut self) -> Option<[FloatType; 7]> {
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<(&Transform, &CameraFrustum), With<CameraMarker>>();

        let (transform, frustum) = query.iter(world).next()?;
        let lle = CRS::Geocentric
            .to_lle(WGS84_64, transform.translation, 0.0)
            .deg();
        Some([
            lle.lng.val(),
            lle.lat.val(),
            lle.height.val(),
            get_heading(transform),
            get_pitch(transform),
            get_roll(transform),
            frustum.fov.to_degrees(),
        ])
    }

    /// Vertical field of view in radians as set via `set_frustum`.
    pub fn get_camera_fov(&mut self) -> Option<FloatType> {
        let world = self.app.world_mut();
        let mut query = world.query_filtered::<&CameraFrustum, With<CameraMarker>>();

        if let Some(frustum) = query.iter(world).next() {
            return Some(frustum.fov);
        }

        None
    }

    /// Effective Web Mercator zoom level the camera is viewing the surface at.
    ///
    /// Calculated from the camera-to-target distance (along the forward direction),
    /// target point latitude, FOV, and viewport. This ensures the zoom level is
    /// consistent with the `distance` parameter used in `setCamera`, matching
    /// MapLibre's zoom semantics where zoom is independent of pitch. Above the
    /// ellipsoid the target is on the ellipsoid; below it, on the ground under
    /// the camera (see [`zoom_target_and_distance`]).
    ///
    /// # Arguments
    /// * `tile_size_px` - Optional tile size for zoom calculation. Defaults to 256.
    ///   Use 512 for MapLibre-compatible zoom values.
    pub fn get_zoom_level(&mut self, tile_size_px: Option<FloatType>) -> Option<FloatType> {
        // Get camera transform, frustum and the ground measured under it
        let (transform, fov_y, ground) = {
            let world = self.app.world_mut();
            let mut query = world
                .query_filtered::<(&Transform, &CameraFrustum, &CameraGround), With<CameraMarker>>(
                );
            let (transform, frustum, ground) = query.iter(world).next()?;
            (*transform, frustum.fov, *ground)
        };

        // Get viewport height in CSS px
        let viewport_height = self.app.world_mut().get_resource::<Window>()?.raw_height();

        // Calculate camera-to-target distance and target latitude
        // This matches MapLibre's behavior where zoom is based on the ground point being viewed
        let (target_point, distance) = zoom_target_and_distance(&transform, &ground)?;
        let target_lle = CRS::Geocentric.to_lle(WGS84_64, target_point, 0.0);
        let target_lat = target_lle.lat.val();

        // Guard the inputs
        if distance <= 0.0
            || viewport_height <= 0.0
            || !fov_y.is_finite()
            || fov_y <= 0.0
            || !target_lat.is_finite()
        {
            return None;
        }

        let tile_size = match tile_size_px {
            Some(t) if t <= 0.0 => return None, // Invalid tile size provided
            Some(t) => Some(t),                 // Valid tile size provided
            None => None,                       // Use default (256)
        };

        // Use camera-to-target distance instead of camera altitude
        // This ensures zoom level is consistent with the distance parameter used in setCamera
        let zoom = camera_zoom_level(
            distance,
            fov_y,
            viewport_height,
            target_lat,
            WGS84_A_64,
            tile_size,
        );
        zoom.is_finite().then_some(zoom)
    }

    /// Distance in meters from the camera to the drawn surface at the center
    /// of the view, which [`Self::get_surface_zoom_level`] takes its zoom
    /// from ([`navara_tile::ViewSurface`]): at most the camera's height above
    /// the drawn ground under it, or above the surface met where that is
    /// greater, over the sine of 15 degrees, and, while a user's drag or tilt
    /// moves the camera, to the height of the surface it started on.
    /// `None` where the view ray meets no surface.
    pub fn get_camera_target_distance(&self) -> Option<FloatType> {
        let hit = self
            .app
            .world()
            .get_resource::<navara_tile::ViewSurface>()?
            .hit?;
        (hit.distance > 0.).then_some(hit.distance)
    }

    /// Web Mercator zoom level of the drawn surface at the center of the view:
    /// as [`Self::get_zoom_level`], with the distance to where the view ray
    /// meets the drawn terrain ([`navara_tile::ViewSurface`]) instead of the
    /// ellipsoid, or, from below the drawn ground, the camera's depth from it.
    /// While a user's drag or tilt moves the camera, until it comes to rest,
    /// the distance is to the height of the surface the motion started on
    /// ([`navara_tile::ViewSurface`]). The distance is at most the camera's
    /// height above the drawn ground under it, or above the surface met where
    /// that is greater, over the sine of 15 degrees, so that a view near the
    /// horizon does not measure to ground ever farther away.
    /// Equal to [`Self::get_zoom_level`] without terrain while the camera is
    /// above the ellipsoid and the view ray at least 15 degrees below the
    /// horizontal, about; below the ellipsoid, the depth is used where
    /// [`Self::get_zoom_level`] measures to the far side of the globe. `None`
    /// where the view ray meets no surface, or, during such a motion, does
    /// not meet that height.
    ///
    /// # Arguments
    /// * `tile_size_px` - Tile size for the zoom calculation. Defaults to 256.
    ///   Use 512 for MapLibre-compatible zoom values.
    pub fn get_surface_zoom_level(&mut self, tile_size_px: Option<FloatType>) -> Option<FloatType> {
        let world = self.app.world_mut();
        let hit = world.get_resource::<navara_tile::ViewSurface>()?.hit?;
        let fov_y = world
            .query_filtered::<&CameraFrustum, With<CameraMarker>>()
            .iter(world)
            .next()?
            .fov;
        let viewport_height = world.get_resource::<Window>()?.raw_height();
        if hit.distance <= 0.
            || viewport_height <= 0.
            || !fov_y.is_finite()
            || fov_y <= 0.
            || tile_size_px.is_some_and(|t| t <= 0.)
        {
            return None;
        }
        let zoom = camera_zoom_level(
            hit.distance,
            fov_y,
            viewport_height,
            hit.latitude,
            WGS84_A_64,
            tile_size_px,
        );
        zoom.is_finite().then_some(zoom)
    }

    /// Whether [`Self::get_surface_zoom_level`] is final for the camera and
    /// terrain as they are. While it is not, a later update measures the
    /// surface again possibly without emitting an event (the next one, or the
    /// one that ends a drag or tilt's hold), so a frontend that renders on
    /// change asks for another frame to read it.
    pub fn surface_zoom_settled(&self) -> bool {
        self.app
            .world()
            .get_resource::<navara_tile::ViewSurface>()
            .is_none_or(|surface| surface.settled())
    }

    /// Inverse of [`Self::get_zoom_level`]: computes the camera viewing distance required to
    /// achieve a given Web Mercator zoom level at the specified latitude.
    ///
    /// # Arguments
    /// * `zoom_level` - Target Web Mercator zoom level
    /// * `lat_deg` - Latitude in degrees (affects scale due to Web Mercator projection)
    /// * `tile_size_px` - Tile size used in zoom calculation (e.g., 256 for standard, 512 for MapLibre)
    /// * `fov_rad` - Optional FOV override in radians. If None, uses camera's current FOV.
    ///
    /// # Returns
    /// Camera viewing distance to target in meters, or `None` if inputs are invalid
    /// or required resources (camera FOV, window) are not available.
    pub fn zoom_level_to_camera_distance(
        &mut self,
        zoom_level: FloatType,
        lat_deg: FloatType,
        tile_size_px: FloatType,
        fov_rad: Option<FloatType>,
    ) -> Option<FloatType> {
        // Validate inputs
        if !zoom_level.is_finite() || !lat_deg.is_finite() || tile_size_px <= 0.0 {
            return None;
        }

        // Get FOV: use override if provided, otherwise get from camera
        let fov_y_rad = match fov_rad {
            Some(fov) if fov.is_finite() && fov > 0.0 => fov,
            Some(_) => return None, // Invalid FOV override
            None => self.get_camera_fov()?,
        };

        // Get viewport height from window
        let viewport_height_px =
            self.app.world_mut().get_resource::<Window>()?.raw_height() as FloatType;

        let lat_rad = lat_deg.to_radians();

        zoom_level_to_camera_distance(
            zoom_level,
            fov_y_rad,
            viewport_height_px,
            lat_rad,
            WGS84_A_64,
            tile_size_px,
        )
    }

    pub fn rotate_around_axis(&mut self, axis: Option<Vec<FloatType>>, angle: FloatType) {
        let axis = axis.and_then(|v| (v.len() == 3).then(|| Vec3::new(v[0], v[1], v[2])));
        self.app
            .world_mut()
            .write_message(CameraEvent::RotateAroundAxis { axis, angle });
    }

    /// See [`terrain_height_range`]. `None` before the terrain quadtree
    /// exists.
    pub fn sample_terrain_height_range(
        &self,
        extent: Extent<FloatType, Radians>,
    ) -> Option<(FloatType, FloatType)> {
        let world = self.app.world();
        let qt = world.get_resource::<TerrainTileQuadtree>()?;
        let exaggeration = world.get_resource::<TerrainExaggeration>()?;
        Some(terrain_height_range(qt, exaggeration, extent))
    }

    pub fn sample_terrain_height(&mut self, lle: LLE<FloatType, Radians>) -> Option<FloatType> {
        let world = self.app.world_mut();

        let _ = world.get_resource::<TerrainTileQuadtree>()?;
        let _ = world.get_resource::<BufferStore>()?;
        let exaggeration = *world.get_resource::<TerrainExaggeration>()?;

        world.resource_scope(|world, mut qt: Mut<TerrainTileQuadtree>| {
            world.resource_scope(|world, mut buf: Mut<BufferStore>| {
                let mut state: SystemState<TileTerrainDataRequesterQuery> = SystemState::new(world);
                let query = state.get(world).ok()?;

                compute_terrain_height_at_point(
                    &mut qt,
                    &mut buf,
                    &query,
                    &exaggeration,
                    &LngLat::new(lle.lat.val(), lle.lng.val()),
                )
            })
        })
    }

    pub fn add_terrain_height_observer(&mut self, lle: LLE<FloatType, Radians>) -> u64 {
        let world = self.app.world_mut();

        let e_id = world
            .commands()
            .spawn(TerrainHeightObserver { lle, height: None })
            .id();

        e_id.to_bits()
    }

    pub fn add_terrain_height_range_observer(&mut self, extent: Extent<FloatType, Radians>) -> u64 {
        let world = self.app.world_mut();

        let e_id = world
            .commands()
            .spawn(TerrainHeightRangeObserver {
                extent,
                range: None,
            })
            .id();

        e_id.to_bits()
    }

    pub fn remove_terrain_height_range_observer(&mut self, bits: u64) {
        let world = self.app.world_mut();
        let entity = Entity::from_bits(bits);
        if world.get_entity(entity).is_ok() {
            world.commands().entity(entity).despawn();
        }
    }

    pub fn remove_terrain_height_observer(&mut self, bits: u64) {
        let world = self.app.world_mut();
        let entity = Entity::from_bits(bits);
        if world.get_entity(entity).is_ok() {
            world.commands().entity(entity).despawn();
        }
    }

    pub fn set_frustum(
        &mut self,
        fov: Option<FloatType>,
        near: Option<FloatType>,
        far: Option<FloatType>,
    ) {
        self.app
            .world_mut()
            .write_message(FrustumEvent { fov, near, far });
    }

    pub fn set_camera_control(&mut self, event: CameraControlUpdateEvent) {
        self.app.world_mut().write_message(event);
    }

    /// The point the frontend measured at the center of the view, in world
    /// space, for the zoom (see [`CameraController::set_terrain_sample`]).
    pub fn set_terrain_sample(&mut self, point: Option<Vec3>) {
        let world = self.app.world_mut();
        let mut query = world.query::<(&CameraMarker, &Transform, &mut CameraController)>();
        for (_, transform, mut controller) in query.iter_mut(world) {
            controller.set_terrain_sample(point, transform);
        }
    }

    /// A gesture starts with the first button or finger down, with the point
    /// the frontend measured then (see [`CameraController::start_gesture`]).
    pub fn start_gesture(&mut self, point: Option<Vec3>) {
        let world = self.app.world_mut();
        let mut query = world.query::<(&CameraMarker, &Transform, &mut CameraController)>();
        for (_, transform, mut controller) in query.iter_mut(world) {
            controller.start_gesture(point, transform);
        }
    }

    /// Whether the held gesture takes its point again from the sample its
    /// next move brings (see [`CameraController::needs_gesture_sample`]).
    pub fn needs_gesture_sample(&mut self) -> bool {
        let world = self.app.world_mut();
        let mut query = world.query::<(&CameraMarker, &CameraController)>();
        query
            .iter(world)
            .any(|(_, controller)| controller.needs_gesture_sample())
    }

    /// The touch gesture the next frame recognizes with the fingers at
    /// `positions` (see [`navara_input::TouchList::next_gesture`]).
    pub fn next_touch_gesture(
        &self,
        positions: &[(i32, navara_math::Vec2)],
    ) -> Option<navara_input::TouchGesture> {
        self.app
            .world()
            .get_resource::<navara_input::TouchList>()?
            .next_gesture(positions)
    }

    pub fn get_globe(&self) -> Option<&Globe> {
        self.app.world().get_resource::<Globe>()
    }

    pub fn get_globe_mut(&mut self) -> Option<Mut<'_, Globe>> {
        self.app.world_mut().get_resource_mut::<Globe>()
    }

    // === Globe definition ===

    pub fn set_globe_transparent(&mut self, value: bool) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.transparent = value;
        }
    }

    pub fn set_globe_max_sse(&mut self, value: f32) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.max_sse = value;
        }
    }

    pub fn set_globe_segments(&mut self, value: usize) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.segments = value;
        }
    }

    pub fn set_globe_color(&mut self, value: u32) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.color = value;
        }
    }

    pub fn set_globe_hide_underground(&mut self, value: bool) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.hide_underground = value;
        }
    }

    pub fn set_globe_use_normal(&mut self, value: bool) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.use_normal = value;
        }
    }

    pub fn set_globe_opacity(&mut self, value: f32) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.opacity = value;
        }
    }

    pub fn set_globe_wireframe(&mut self, value: bool) {
        if let Some(mut globe) = self.get_globe_mut() {
            globe.wireframe = value;
        }
    }

    // === Globe definition ===
}

impl Default for App {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod zoom_test {
    use bevy_ecs::query::With;
    use navara_camera::{CameraFrustum, CameraGround, CameraMarker};
    use navara_core::{LLE, Radians, WGS84_64, WGS84_A_64, camera_zoom_level, xyz_to_vec3};
    use navara_math::{FloatType, Transform, Vec3};

    use crate::App;

    /// Over the sea floor of the ocean-floor example, off the coast of Japan.
    const LNG: FloatType = 138.4;
    const LAT: FloatType = 33.95;
    const SEA_FLOOR: FloatType = -3557.;
    const VIEWPORT_HEIGHT: FloatType = 600.;

    fn app() -> App {
        let mut app = App::new();
        app.update(0.);
        app.resize(800., VIEWPORT_HEIGHT, 1.);
        app.update(16.);
        app
    }

    /// `camera.zoom` with the camera `height` meters above the ellipsoid,
    /// looking north `pitch` degrees above the horizon, and the ground under
    /// it measured at `ground`.
    fn zoom(
        app: &mut App,
        height: FloatType,
        pitch: FloatType,
        ground: Option<FloatType>,
    ) -> Option<FloatType> {
        zoom_measured(app, height, pitch, ground, 0.)
    }

    /// [`zoom`] with the ground measured `sideways` meters east of the camera.
    fn zoom_measured(
        app: &mut App,
        height: FloatType,
        pitch: FloatType,
        ground: Option<FloatType>,
        sideways: FloatType,
    ) -> Option<FloatType> {
        let lle = LLE::<FloatType, Radians>::from_float(LNG.to_radians(), LAT.to_radians(), height);
        let position = xyz_to_vec3(lle.to_xyz(WGS84_64));
        let up = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_lle(lle));
        let east = Vec3::Z.cross(up).normalize();
        let north = up.cross(east);
        let pitch = pitch.to_radians();
        let mut pose = Transform::from_translation(position);
        pose.look_to(north * pitch.cos() + up * pitch.sin(), up);

        let world = app.app.world_mut();
        let mut camera =
            world.query_filtered::<(&mut Transform, &mut CameraGround), With<CameraMarker>>();
        let (mut transform, mut measured) = camera.single_mut(world).unwrap();
        *transform = pose;
        *measured = CameraGround {
            height: ground,
            at: position + east * sideways,
        };
        app.get_zoom_level(None)
    }

    /// The zoom a camera has `distance` meters along its view from the
    /// surface it looks at.
    fn zoom_from(app: &mut App, distance: FloatType) -> FloatType {
        let world = app.app.world_mut();
        let fov = world
            .query_filtered::<&CameraFrustum, With<CameraMarker>>()
            .single(world)
            .unwrap()
            .fov;
        camera_zoom_level(
            distance,
            fov,
            VIEWPORT_HEIGHT,
            LAT.to_radians(),
            WGS84_A_64,
            None,
        )
    }

    /// Distance along a view `pitch` degrees above the horizon from a camera
    /// `above` meters over a level surface to that surface.
    fn along_view(above: FloatType, pitch: FloatType) -> FloatType {
        above / -pitch.to_radians().sin()
    }

    fn assert_zoom(actual: Option<FloatType>, expected: FloatType, case: &str) {
        let actual = actual.unwrap_or_else(|| panic!("{case}: no zoom"));
        assert!(
            (actual - expected).abs() < 0.01,
            "{case}: zoom {actual}, expected {expected}"
        );
    }

    /// Below the ellipsoid, the zoom measures to the ground under the camera,
    /// as it measures to the ellipsoid above it: 50 m above the sea floor
    /// reads as 50 m above land at the ellipsoid, not as the far side of the
    /// globe where the view ray leaves the ellipsoid.
    #[test]
    fn below_the_ellipsoid_the_zoom_is_measured_to_the_ground() {
        let mut app = app();
        for pitch in [-90., -30.] {
            let over_land = zoom(&mut app, 50., pitch, Some(0.));
            let expected = zoom_from(&mut app, along_view(50., pitch));
            assert_zoom(over_land, expected, &format!("over land, pitch {pitch}"));
            let over_floor = zoom(&mut app, SEA_FLOOR + 50., pitch, Some(SEA_FLOOR));
            assert_zoom(
                over_floor,
                over_land.unwrap(),
                &format!("over the floor, pitch {pitch}"),
            );
        }
        // Looking above the horizon, the view meets neither.
        assert_eq!(zoom(&mut app, 50., 10., Some(0.)), None);
        assert_eq!(zoom(&mut app, SEA_FLOOR + 50., 10., Some(SEA_FLOOR)), None);
    }

    /// Above the ellipsoid, the zoom measures to the ellipsoid along the view,
    /// whatever the ground under the camera.
    #[test]
    fn above_the_ellipsoid_the_zoom_is_measured_to_the_ellipsoid() {
        let mut app = app();
        for (height, pitch) in [(500., -90.), (500., -30.), (10_000., -45.)] {
            let expected = zoom_from(&mut app, along_view(height, pitch));
            for ground in [None, Some(SEA_FLOOR), Some(300.)] {
                assert_zoom(
                    zoom(&mut app, height, pitch, ground),
                    expected,
                    &format!("{height} m, pitch {pitch}, ground {ground:?}"),
                );
            }
        }
        assert_eq!(zoom(&mut app, 500., 10., Some(SEA_FLOOR)), None);
    }

    /// Below the surface the zoom measures to (the ground under the camera,
    /// or the ellipsoid where that ground is unknown), the zoom is that of a
    /// camera looking straight down from as far above it, whichever way the
    /// camera looks.
    #[test]
    fn below_the_surface_the_zoom_is_measured_to_the_depth() {
        let mut app = app();
        let expected = zoom_from(&mut app, 50.);
        for pitch in [-90., -30., 20.] {
            assert_zoom(
                zoom(&mut app, -50., pitch, None),
                expected,
                &format!("ground unknown, pitch {pitch}"),
            );
            assert_zoom(
                zoom(&mut app, SEA_FLOOR - 50., pitch, Some(SEA_FLOOR)),
                expected,
                &format!("under the floor, pitch {pitch}"),
            );
        }
    }

    /// The ground counts while the camera stands within 10 m sideways of
    /// where it was measured; farther, it is unknown.
    #[test]
    fn the_zoom_takes_the_ground_measured_within_ten_meters_sideways() {
        let mut app = app();
        let height = SEA_FLOOR + 50.;
        assert_zoom(
            zoom_measured(&mut app, height, -90., Some(SEA_FLOOR), 9.),
            zoom_from(&mut app, 50.),
            "9 m sideways",
        );
        assert_zoom(
            zoom_measured(&mut app, height, -90., Some(SEA_FLOOR), 11.),
            zoom_from(&mut app, -height),
            "11 m sideways",
        );
    }
}
