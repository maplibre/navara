use bevy_ecs::{component::Component, entity::Entity};
use navara_component::Priority;
use navara_memory::RetainedEntry;
use navara_tile_component::{MinZoomDescentBudget, TileHandle, VectorTileQuadtree};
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
    /// `rendered_tile_caches`, and never in `active_handles`.
    pub retained: FxHashMap<TileHandle, RetainedEntry>,
    /// The tiles a traversal visited since they were last pooled or
    /// destroyed. `clear_caches` walks these instead of every rendered tile,
    /// so its cost follows the view, not the retention pool: one the traversal
    /// no longer reaches is pooled or destroyed if drawn, and its node dropped
    /// if only requested.
    pub active_handles: FxHashSet<TileHandle>,
    /// Pooled tiles the traversal reached again; `clear_caches` wakes their
    /// [`Dormant`](navara_feature_component::Dormant) features.
    pub woken: Vec<TileHandle>,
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
    /// The drape source (`ready_parent_tile_handle`) each tile the current
    /// traversal changed had when it started.
    pub drape_sources_before: FxHashMap<TileHandle, Option<TileHandle>>,
    /// Kept across traversals so dropping the drape sources where nothing is
    /// drawn allocates nothing once warm.
    pub drape_drop_scratch: DrapeDropScratch,
    /// How far above its terrain a tile's AABB is raised for frustum culling,
    /// in meters. Set by `update_tiles` before each traversal.
    pub feature_height_margin: f64,
    #[cfg(test)]
    pub(crate) examined: PassVisits,
}

/// How many tiles or pool entries the per-frame cache passes examined.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct PassVisits {
    /// Tiles `clear_caches` examined.
    pub(crate) clear_caches: usize,
    /// Pool entries `enforce_memory_budget` examined before deciding to evict.
    pub(crate) purge: usize,
}

/// The coordinates of the tiles taken back for no data and of the tiles
/// still queued, and the tiles found to drop, cleared after each use.
#[derive(Default)]
pub struct DrapeDropScratch {
    pub no_data: FxHashSet<(usize, usize, usize)>,
    pub drawn: FxHashSet<(usize, usize, usize)>,
    pub dropped: Vec<TileHandle>,
}

impl TileCacheManager {
    pub fn has_same_rendered_tile(&self, handle: &TileHandle, target: &Entity) -> bool {
        self.rendered_tile_caches.get(handle) == Some(target)
    }

    /// Records that the traversal stamps `handle` visited. A pooled tile
    /// leaves the pool: it is in view again, so it is reactivated, never
    /// evicted.
    pub fn visit(&mut self, handle: TileHandle) {
        self.active_handles.insert(handle);
        if self.retained.remove(&handle).is_some() {
            self.woken.push(handle);
        }
    }

    /// Whether the traversal that just ended left a tile's drape source
    /// different from what it was when it started; the drape re-resolves
    /// the shown terrain tiles only then. Clears the records it compares.
    pub fn take_drape_sources_changed(&mut self, qt: &VectorTileQuadtree) -> bool {
        let changed = self.drape_sources_before.iter().any(|(handle, before)| {
            qt.qt
                .get(*handle)
                .is_none_or(|tile| tile.ready_parent_tile_handle != *before)
        });
        self.drape_sources_before.clear();
        changed
    }
}
