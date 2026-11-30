use bevy_ecs::{component::Component, entity::Entity};
use navara_component::Priority;
use navara_memory::RetainedEntry;
use navara_tile_component::{MinZoomDescentBudget, TileHandle};
use rustc_hash::{FxHashMap, FxHashSet};

// Manage the tiles that are going to be rendered.
#[derive(Default, Component)]
pub struct TileCacheManager {
    pub rendered_tile_caches: FxHashMap<TileHandle, Entity>,
    pub requested_tile_caches: FxHashMap<TileHandle, Entity>,
    /// The tiles the last traversal asked data for, with the priority it
    /// asked at. A request still waiting for a slot is ranked by this, and is
    /// dropped once its tile is no longer in it.
    pub wanted_data: FxHashMap<TileHandle, Priority>,
    /// Tiles that left the view but are kept alive (deactivated) until the
    /// memory budget forces eviction. Keys are also present in
    /// `rendered_tile_caches`.
    pub retained: FxHashMap<TileHandle, RetainedEntry>,
    pub last_rendered_frame: usize,
    /// The frame of the traversal before the latest one: a tile it reached
    /// (`visited_at`) and the latest one culls has just left the view.
    pub previous_pass_frame: usize,
    /// The tiles the latest traversal keeps drawn only for an area outside
    /// the view: under a texturized tile outside the frustum, which backs the
    /// drape. `enforce_memory_budget` evicts them after the pooled tiles. A
    /// tile an ancestor takes back in the same pass leaves it.
    pub kept_off_view: FxHashSet<TileHandle>,
    pub is_updated_in_this_frame: bool,
    pub needs_update: bool,
    pub min_zoom_descent: MinZoomDescentBudget,
    /// Set by a traverse that changed a tile's drape source
    /// (`ready_parent_tile_handle`).
    pub drape_sources_changed: bool,
    /// The tiles under which the latest traversal dropped the drape sources,
    /// as nothing is drawn there (`TakeBack::NoData`), and those of the
    /// traversal before it.
    pub no_data_tiles: FxHashSet<TileHandle>,
    pub previous_no_data_tiles: FxHashSet<TileHandle>,
    /// How far above its terrain a tile's AABB is raised for frustum culling,
    /// in meters. Set by `update_tiles` before each traversal.
    pub feature_height_margin: f64,
}

impl TileCacheManager {
    pub fn has_same_rendered_tile(&self, handle: &TileHandle, target: &Entity) -> bool {
        self.rendered_tile_caches.get(handle) == Some(target)
    }
}
