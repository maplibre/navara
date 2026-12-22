use bevy_ecs::{component::Component, entity::Entity};
use navara_component::Priority;
use navara_core::TileXYZ;
use navara_memory::RetainedEntry;
use navara_tile_component::{MinZoomDescentBudget, TileHandle, VectorTileQuadtree};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::tile::supplement::TileSupplements;

// Manage the tiles that are going to be rendered.
#[derive(Default, Component)]
pub struct TileCacheManager {
    pub rendered_tile_caches: FxHashMap<TileHandle, Entity>,
    pub requested_tile_caches: FxHashMap<TileHandle, Entity>,
    /// The features of the layers that joined the source, on their way to the
    /// tiles built without them.
    pub supplements: TileSupplements,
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
    /// traversal changed had when it started, with the tile's coordinates.
    pub drape_sources_before: FxHashMap<TileHandle, (TileXYZ, Option<TileHandle>)>,
    /// The tiles whose node changed for the drape resolve since the drape
    /// hand-over last took them.
    pub drape_changes: DrapeChanges,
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

    /// Whether features built for `target` are still wanted: it is the
    /// tile's [`RenderedTile`](crate::RenderedTile) entity, or that of one of
    /// its supplements.
    pub fn takes_features(&self, handle: &TileHandle, target: Entity) -> bool {
        self.has_same_rendered_tile(handle, &target) || self.supplements.is_held_by(handle, target)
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
    /// the shown terrain tiles only then. Clears the records it compares,
    /// and adds the tiles whose source changed to [`Self::drape_changes`].
    pub fn take_drape_sources_changed(&mut self, qt: &VectorTileQuadtree) -> bool {
        let mut changed = false;
        for (handle, (coords, before)) in self.drape_sources_before.drain() {
            if qt
                .qt
                .get(handle)
                .is_none_or(|tile| tile.ready_parent_tile_handle != before)
            {
                changed = true;
                self.drape_changes.record(coords);
            }
        }
        changed
    }
}

/// More changes than this between two hand-overs count as a change of every
/// tile, so a source whose changes nothing takes holds a bounded list. The
/// tests take fewer, so that the drape hand-over's exploration reaches it.
#[cfg(not(test))]
const MAX_DRAPE_CHANGES: usize = 4096;
#[cfg(test)]
const MAX_DRAPE_CHANGES: usize = 64;

/// The tiles of a draped source whose quadtree node changed in what the drape
/// resolve reads (`resolve::drape_walk_roots`): a node created or removed,
/// or its drape source changed. The drape hand-over
/// (`hand_over_vector_drape_sources`) takes them and resolves again the
/// terrain tiles whose walk reaches one.
#[derive(Default)]
pub struct DrapeChanges {
    /// Whether changes are kept: the source drapes (clamp-to-ground).
    pub recording: bool,
    tiles: Vec<TileXYZ>,
    /// More than [`MAX_DRAPE_CHANGES`] were recorded.
    overflowed: bool,
}

impl DrapeChanges {
    /// Records a change of the node at `coords`.
    pub fn record(&mut self, coords: TileXYZ) {
        if !self.recording || self.overflowed {
            return;
        }
        if self.tiles.len() == MAX_DRAPE_CHANGES {
            self.tiles = Vec::new();
            self.overflowed = true;
            return;
        }
        self.tiles.push(coords);
    }

    /// The changes recorded since the last call, `None` when they count as
    /// a change of every tile.
    pub fn take(&mut self) -> Option<Vec<TileXYZ>> {
        if std::mem::take(&mut self.overflowed) {
            return None;
        }
        Some(std::mem::take(&mut self.tiles))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Changes are kept only while recording, and more than a source keeps count as a
    /// change of every tile, once.
    #[test]
    fn it_should_keep_changes_while_recording_and_count_too_many_as_every_tile() {
        let tile = TileXYZ { x: 1, y: 0, z: 1 };
        let mut changes = DrapeChanges::default();
        changes.record(tile);
        assert_eq!(changes.take(), Some(vec![]));

        changes.recording = true;
        changes.record(tile);
        assert_eq!(changes.take(), Some(vec![tile]));

        for _ in 0..=MAX_DRAPE_CHANGES {
            changes.record(tile);
        }
        assert_eq!(changes.take(), None);
        assert_eq!(changes.take(), Some(vec![]));
    }
}
