#![doc = include_str!("../README.md")]

mod model;

use bevy_ecs::{entity::Entity, prelude::Resource};

pub use model::*;

#[derive(Debug, Default, Resource)]
pub struct EventStore {
    pub camera_transform_updated: Option<Entity>,
    pub camera_frustum_updated: Option<Entity>,
    pub camera_flight_ended: Vec<CameraFlightEnded>,
    pub object_transform_updated: Vec<Entity>,
    pub mesh_removed: Vec<Entity>,
    pub mesh_added: Vec<Entity>,
    pub mesh_updated: Vec<Entity>,
    /// A live tile mesh whose geometry buffers were rewritten in place (an
    /// upsampled terrain mesh replaced by its real DEM). Emitted instead of
    /// `mesh_updated` so the platform swaps only the geometry and leaves the
    /// material, textures and drape state untouched.
    pub mesh_geometry_replaced: Vec<Entity>,
    pub data_requested: Vec<Entity>,
    pub data_requester_removed: Vec<Entity>,
    pub texture_fragment_reqested: Vec<Entity>,
    pub texture_fragment_removed: Vec<Entity>,
    pub worker_task_delegated: Vec<Entity>,
    pub worker_task_removed: Vec<Entity>,
    pub renderable_feature_added: Vec<Entity>,
    pub renderable_feature_changed: Vec<Entity>,
    pub renderable_feature_removed: Vec<Entity>,
    pub update_sample_terrain_height: Vec<Entity>,
    pub update_terrain_height_range: Vec<Entity>,
    pub hillshade_backfilled: Vec<Entity>,
    pub hillshade_canceled: Vec<Entity>,
    pub terrain_exaggeration_updated: Option<TerrainExaggerationUpdated>,
    /// Terrain tiles (handles) whose vector drape sources were handed over anew.
    pub vector_drape_changed: Vec<u64>,
    /// Terrain tiles (handles) whose undrawn drape the engine freed: the
    /// frontend frees their drape render targets and composite atlas.
    pub terrain_drape_evicted: Vec<u64>,
    pub tileset_loaded: Vec<TilesetLoaded>,
    /// Layer IDs of 3D Tiles layers whose tileset was unloaded (layer deleted
    /// or reset by a source update).
    pub tileset_unloaded: Vec<String>,
}

impl EventStore {
    pub fn clear(&mut self) {
        self.camera_transform_updated = None;
        self.camera_frustum_updated = None;
        self.camera_flight_ended.clear();
        self.object_transform_updated.clear();
        self.mesh_removed.clear();
        self.mesh_added.clear();
        self.mesh_updated.clear();
        self.mesh_geometry_replaced.clear();
        self.data_requested.clear();
        self.data_requester_removed.clear();
        self.texture_fragment_reqested.clear();
        self.texture_fragment_removed.clear();
        self.worker_task_delegated.clear();
        self.worker_task_removed.clear();
        self.renderable_feature_added.clear();
        self.renderable_feature_changed.clear();
        self.renderable_feature_removed.clear();
        self.update_sample_terrain_height.clear();
        self.update_terrain_height_range.clear();
        self.hillshade_backfilled.clear();
        self.hillshade_canceled.clear();
        self.terrain_exaggeration_updated = None;
        self.vector_drape_changed.clear();
        self.terrain_drape_evicted.clear();
        self.tileset_loaded.clear();
        self.tileset_unloaded.clear();
    }
}
