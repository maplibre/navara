//! The frontend's side of the terrain drape contract, as `@navaramap/three`
//! keeps it: the tile meshes (`TileMesh`, the job handler `tileMeshJobHandler`
//! in `web/navara_three/src/event/tile.ts`), the handle's composite atlas
//! shared by the meshes holding it (`TileTextureCache`), the drape render
//! targets, the frame report (`TerrainDrapeReport.flush`) and the handler of
//! `terrain_drape_evicted` (`processTerrainDrapeEvicted`, `TileMesh.evictDrape`).
//! A free-at-once frontend also frees the drape of every registered mesh a
//! rendered frame did not draw, as the frontend did before drapes were kept
//! (`TileMesh.releaseDrapeGpuMemoryUnlessDrawn`).

use std::collections::{BTreeMap, BTreeSet};

use bevy_ecs::entity::Entity;
use navara_event_store::EventStore;
use navara_frame::FrameManager;
use navara_mesh::Mesh;
use navara_tile_component::{TileHandle, TileMeshMarker};

/// A composite atlas with no normal attachment (512² RGBA × 2).
pub(super) const ATLAS: u64 = 2 << 20;
/// One drape render target (512² RGBA).
pub(super) const RT: u64 = 1 << 20;

#[derive(Debug)]
struct MeshState {
    handle: TileHandle,
    /// Shown (the engine's `Mesh::active`): a frame may draw it.
    visible: bool,
    /// Its async init has not settled: the prepared report and a teardown
    /// wait for it.
    init_pending: bool,
    /// The engine removed it; the teardown waits for the init.
    removed: bool,
    /// Bytes of its drape render targets.
    rts: u64,
}

/// What the frontend did in a frame, for the checks.
#[derive(Debug, Default)]
pub(super) struct FrameOutcome {
    /// Handles the engine freed that the latest render drew.
    pub evicted_drawn: Vec<TileHandle>,
    /// Handles whose drape the engine freed but whose atlas another mesh
    /// still holds, with the number of such frees in a row.
    pub held_after_evict: Vec<(TileHandle, u32)>,
    /// A drawn mesh kept its drape from a frame that did not draw it.
    pub redrawn_retained: bool,
    /// The frame rendered.
    pub rendered: bool,
}

#[derive(Debug, Default)]
pub(super) struct Frontend {
    /// Free every undrawn drape right after each render.
    pub free_at_once: bool,
    /// Draped layers per tile: render targets a drawn mesh holds.
    pub layers: u64,
    /// Meshes added from now on settle their init only at [`Self::settle`].
    pub slow_init: bool,
    meshes: BTreeMap<Entity, MeshState>,
    registered: BTreeMap<TileHandle, Entity>,
    /// The handle's atlas entry: the meshes holding it and its bytes.
    atlas: BTreeMap<TileHandle, (u32, u64)>,
    drawn: BTreeSet<Entity>,
    drawn_last: BTreeSet<Entity>,
    changed: BTreeSet<Entity>,
    /// What the engine holds per mesh: bytes and drawn; absent = 0 bytes.
    reported: BTreeMap<Entity, (u64, bool)>,
    /// Per mesh reported undrawn, the frame of the first such report.
    undrawn_since: BTreeMap<Entity, usize>,
    retries: BTreeMap<TileHandle, u32>,
}

impl Frontend {
    pub(super) fn new(free_at_once: bool) -> Self {
        Self {
            free_at_once,
            layers: 1,
            ..Default::default()
        }
    }

    fn bytes(&self, entity: Entity) -> u64 {
        let mesh = &self.meshes[&entity];
        self.atlas.get(&mesh.handle).map_or(0, |a| a.1) + mesh.rts
    }

    /// The mesh the handle resolves to on the frontend.
    pub(super) fn registered(&self, handle: TileHandle) -> Option<Entity> {
        self.registered.get(&handle).copied()
    }

    /// Bytes the registered mesh of `handle` holds and whether the latest
    /// render drew it.
    pub(super) fn held(&self, handle: TileHandle) -> Option<(u64, bool)> {
        let entity = self.registered(handle)?;
        Some((self.bytes(entity), self.drawn_last.contains(&entity)))
    }

    /// The meshes the engine holds an undrawn drape for, as the frontend
    /// reported them: handle, first undrawn frame, bytes.
    pub(super) fn reported_undrawn(&self) -> Vec<(TileHandle, usize, u64)> {
        self.reported
            .iter()
            .filter(|(_, (bytes, drawn))| *bytes > 0 && !drawn)
            .filter_map(|(entity, (bytes, _))| {
                let mesh = self.meshes.get(entity)?;
                (self.registered.get(&mesh.handle) == Some(entity))
                    .then(|| (mesh.handle, self.undrawn_since[entity], *bytes))
            })
            .collect()
    }

    fn mark_changed_owner(&mut self, handle: TileHandle) {
        if let Some(owner) = self.registered(handle) {
            self.changed.insert(owner);
        }
    }

    /// `JobDispatcher.tick` over this frame's events: sync handlers first
    /// (`terrain_drape_evicted`), then the tile mesh jobs (starts, removes,
    /// changes).
    pub(super) fn handle_events(&mut self, app: &mut crate::App, out: &mut FrameOutcome) {
        let store = app.app.world().resource::<EventStore>();
        let evicted = store.terrain_drape_evicted.clone();
        let added = store.mesh_added.clone();
        let removed = store.mesh_removed.clone();
        let updated = store.mesh_updated.clone();

        for handle in evicted {
            let Some(entity) = self.registered(handle) else {
                continue;
            };
            if self.drawn_last.contains(&entity) {
                out.evicted_drawn.push(handle);
            }
            let mesh = self.meshes.get_mut(&entity).unwrap();
            mesh.rts = 0;
            let atlas = self.atlas.get_mut(&handle).unwrap();
            if atlas.0 == 1 {
                atlas.1 = 0;
            }
            self.reported.remove(&entity);
            self.undrawn_since.remove(&entity);
            self.changed.insert(entity);
            let held = self.bytes(entity);
            let retries = self.retries.entry(handle).or_default();
            *retries = if held > 0 { *retries + 1 } else { 0 };
            if held > 0 {
                out.held_after_evict.push((handle, *retries));
            }
        }

        let world = app.app.world();
        let mut prepared = vec![];
        for entity in added {
            let Some(marker) = world.get::<TileMeshMarker>(entity) else {
                continue;
            };
            let handle = marker.handle;
            self.meshes.insert(
                entity,
                MeshState {
                    handle,
                    visible: false,
                    init_pending: self.slow_init,
                    removed: false,
                    rts: 0,
                },
            );
            self.registered.insert(handle, entity);
            self.atlas.entry(handle).or_insert((0, 0)).0 += 1;
            self.changed.insert(entity);
            if !self.slow_init {
                prepared.push(handle);
            }
        }
        for entity in removed {
            let Some(mesh) = self.meshes.get_mut(&entity) else {
                continue;
            };
            mesh.removed = true;
            if !mesh.init_pending {
                self.teardown(entity);
            }
        }
        for entity in updated {
            let Some(mesh) = self.meshes.get_mut(&entity) else {
                continue;
            };
            if mesh.removed {
                continue;
            }
            mesh.visible = world.get::<Mesh>(entity).is_some_and(|m| m.active);
        }
        for handle in prepared {
            app.set_tile_mesh_prepared(handle);
        }
    }

    fn teardown(&mut self, entity: Entity) {
        let mesh = self.meshes.remove(&entity).unwrap();
        self.drawn.remove(&entity);
        self.drawn_last.remove(&entity);
        self.changed.remove(&entity);
        self.reported.remove(&entity);
        self.undrawn_since.remove(&entity);
        if self.registered.get(&mesh.handle) == Some(&entity) {
            self.registered.remove(&mesh.handle);
        }
        let atlas = self.atlas.get_mut(&mesh.handle).unwrap();
        atlas.0 -= 1;
        if atlas.0 == 0 {
            self.atlas.remove(&mesh.handle);
        }
    }

    /// Every pending init settles: the prepared reports go out and the
    /// removed meshes are torn down.
    pub(super) fn settle(&mut self, app: &mut crate::App) {
        let pending: Vec<Entity> = self
            .meshes
            .iter()
            .filter(|(_, m)| m.init_pending)
            .map(|(e, _)| *e)
            .collect();
        for entity in pending {
            let mesh = self.meshes.get_mut(&entity).unwrap();
            mesh.init_pending = false;
            if mesh.removed {
                self.teardown(entity);
            } else {
                let handle = mesh.handle;
                app.set_tile_mesh_prepared(handle);
            }
        }
    }

    /// A rendered frame: the visible meshes `culled` leaves in are drawn
    /// (a drawn mesh takes an atlas and one render target per draped
    /// layer), then the report goes out in one call.
    pub(super) fn render(
        &mut self,
        app: &mut crate::App,
        culled: impl Fn(TileHandle) -> bool,
        out: &mut FrameOutcome,
    ) {
        out.rendered = true;
        let drawable: Vec<Entity> = self
            .meshes
            .iter()
            .filter(|(_, m)| m.visible && !m.removed && !culled(m.handle))
            .map(|(e, _)| *e)
            .collect();
        for entity in drawable {
            let handle = self.meshes[&entity].handle;
            let registered = self.registered(handle) == Some(entity);
            if registered
                && !self.free_at_once
                && !self.drawn_last.contains(&entity)
                && self.bytes(entity) > 0
            {
                out.redrawn_retained = true;
            }
            let atlas = self.atlas.get_mut(&handle).unwrap();
            if atlas.1 == 0 {
                atlas.1 = ATLAS;
                if !registered {
                    self.mark_changed_owner(handle);
                }
            }
            self.meshes.get_mut(&entity).unwrap().rts = self.layers * RT;
            self.drawn.insert(entity);
        }
        if self.free_at_once {
            let undrawn: Vec<Entity> = self
                .registered
                .values()
                .copied()
                .filter(|e| !self.drawn.contains(e))
                .collect();
            for entity in undrawn {
                let before = self.bytes(entity);
                let handle = self.meshes[&entity].handle;
                self.meshes.get_mut(&entity).unwrap().rts = 0;
                let atlas = self.atlas.get_mut(&handle).unwrap();
                if atlas.0 == 1 {
                    atlas.1 = 0;
                }
                if self.bytes(entity) != before {
                    self.changed.insert(entity);
                }
            }
        }
        self.flush(app);
    }

    /// `TerrainDrapeReport.flush`.
    fn flush(&mut self, app: &mut crate::App) {
        let frame = app.app.world().resource::<FrameManager>().rendered_frame();
        let mut visit: Vec<Entity> = self.drawn.iter().copied().collect();
        visit.extend(self.drawn_last.difference(&self.drawn).copied());
        visit.extend(
            self.changed
                .iter()
                .filter(|e| !self.drawn.contains(e) && !self.drawn_last.contains(e))
                .copied(),
        );
        let (mut handles, mut bytes, mut drawn) = (vec![], vec![], vec![]);
        for entity in visit {
            let Some(mesh) = self.meshes.get(&entity) else {
                continue;
            };
            if self.registered.get(&mesh.handle) != Some(&entity) {
                continue;
            }
            let now = self.bytes(entity);
            let is_drawn = self.drawn.contains(&entity);
            let (prev, prev_drawn) = self.reported.get(&entity).copied().unwrap_or((0, false));
            if now == prev && (now > 0 && is_drawn) == (prev > 0 && prev_drawn) {
                continue;
            }
            if now > 0 {
                self.reported.insert(entity, (now, is_drawn));
            } else {
                self.reported.remove(&entity);
            }
            if now > 0 && !is_drawn {
                self.undrawn_since.entry(entity).or_insert(frame);
            } else {
                self.undrawn_since.remove(&entity);
            }
            handles.push(mesh.handle);
            bytes.push(now as f64);
            drawn.push(u8::from(is_drawn));
        }
        if !handles.is_empty() {
            app.report_terrain_drapes(&handles, &bytes, &drawn);
        }
        self.drawn_last = std::mem::take(&mut self.drawn);
        self.changed.clear();
    }
}
