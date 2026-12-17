//! The drape memory of terrain tiles the last rendered frame did not draw.
//!
//! The frontend reports each terrain tile's drape bytes (the composite atlas
//! and the drape render targets) and whether the frame drew it. A drawn drape
//! counts in the mesh's [`TileCost`], an undrawn one in its [`UndrawnGpuCost`]
//! instead, outside `usage`, so tile eviction, the load gate and the SSE
//! pressure decide as if the frontend had freed it. [`free_undrawn_drapes`]
//! frees undrawn drapes while `usage + undrawn` exceeds the budget.

use bevy_ecs::prelude::*;
use bevy_ecs::system::EntityCommands;
use bevy_ecs::world::EntityWorldMut;
use navara_buffer_store::BufferStore;
use navara_component::{Deleted, OrderByDistance};
use navara_event_store::EventStore;
use navara_memory::{MemoryLedger, TileCost, UndrawnGpuCost};
use navara_tile_component::{TerrainTileGpuCost, TileHandle, TileMeshMarker};

use super::tile_cache_manager::TileCacheManager;

/// The cost components of a terrain mesh: its `geometry` and `drape` bytes,
/// with the drape counted in [`TileCost`] while drawn, or in
/// [`UndrawnGpuCost`] while undrawn since the frame `undrawn_since`. Every
/// writer of a terrain mesh's cost goes through it, so the two never both hold
/// the drape.
#[derive(Debug, Clone, Copy)]
pub struct TerrainCosts {
    pub gpu: TerrainTileGpuCost,
    pub tile: TileCost,
    pub undrawn: Option<UndrawnGpuCost>,
}

impl TerrainCosts {
    pub fn new(geometry: u64, drape: u64, undrawn_since: Option<usize>) -> Self {
        let gpu = TerrainTileGpuCost { geometry, drape };
        match undrawn_since {
            Some(since) if drape > 0 => Self {
                gpu,
                tile: TileCost {
                    cpu: 0,
                    gpu_est: geometry,
                },
                undrawn: Some(UndrawnGpuCost {
                    bytes: drape,
                    since,
                }),
            },
            _ => Self {
                gpu,
                tile: TileCost {
                    cpu: 0,
                    gpu_est: gpu.total(),
                },
                undrawn: None,
            },
        }
    }

    /// Writes the components to the mesh by command.
    pub fn insert(self, entity: &mut EntityCommands) {
        entity.insert((self.gpu, self.tile));
        match self.undrawn {
            Some(undrawn) => entity.insert(undrawn),
            None => entity.remove::<UndrawnGpuCost>(),
        };
    }

    /// Writes the components to the mesh at once.
    pub fn insert_now(self, entity: &mut EntityWorldMut) {
        entity.insert((self.gpu, self.tile));
        match self.undrawn {
            Some(undrawn) => entity.insert(undrawn),
            None => entity.remove::<UndrawnGpuCost>(),
        };
    }
}

/// Marks a terrain mesh `Deleted` (the next frame's `remove_removed_mesh`
/// despawns it) and drops its undrawn drape from the ledger at once: the
/// frontend frees that drape with the mesh, and [`free_undrawn_drapes`] must
/// not name the handle, which a new mesh may take in the meantime.
pub(crate) fn delete_terrain_mesh(commands: &mut Commands, mesh_entity: Entity) {
    commands
        .entity(mesh_entity)
        .try_insert(Deleted)
        .try_remove::<UndrawnGpuCost>();
}

/// Frees undrawn drapes while `usage + undrawn` exceeds the budget, all of
/// them without a budget ([`MemoryLedger::undrawn_excess`]): the oldest
/// undrawn first, the farther first among equals
/// ([`navara_memory::eviction::order`]). A freed tile's drape term drops to
/// 0 and its handle is listed once in `terrain_drape_evicted`, whose handler
/// frees the render targets and the atlas before the frame's render. Runs in
/// `PostUpdate` after every system that writes usage, so
/// `undrawn <= max(0, budget - usage)` holds once the update ends.
#[allow(clippy::type_complexity)]
pub fn free_undrawn_drapes(
    mut commands: Commands,
    ledger: Res<MemoryLedger>,
    buf: Res<BufferStore>,
    tc: Res<TileCacheManager>,
    distances: Query<&OrderByDistance>,
    mut undrawn: Query<
        (
            Entity,
            &TileMeshMarker,
            &UndrawnGpuCost,
            &mut TerrainTileGpuCost,
        ),
        Without<Deleted>,
    >,
    mut events: ResMut<EventStore>,
) {
    let excess = ledger.undrawn_excess(ledger.usage(buf.total_bytes() as u64));
    if excess == 0 {
        return;
    }
    let mut candidates: Vec<(usize, f64, TileHandle, Entity, u64)> = undrawn
        .iter()
        .map(|(entity, marker, cost, _)| {
            let distance = tc
                .rendered_tile_caches
                .get(&marker.handle)
                .and_then(|cache| distances.get(cache.rendered_tile_entity).ok())
                .map_or(0., |order| order.distance);
            (cost.since, distance, marker.handle, entity, cost.bytes)
        })
        .collect();
    candidates
        .sort_by(|a, b| navara_memory::eviction::order((a.0, a.1), (b.0, b.1)).then(a.2.cmp(&b.2)));

    let mut freed = 0;
    for (_, _, handle, entity, bytes) in candidates {
        if freed >= excess {
            break;
        }
        freed += bytes;
        commands.entity(entity).remove::<UndrawnGpuCost>();
        let (.., mut cost) = undrawn
            .get_mut(entity)
            .expect("a candidate is an undrawn mesh");
        cost.drape = 0;
        events.terrain_drape_evicted.push(handle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy_app::{App, Update};
    use bevy_ecs::system::RunSystemOnce;

    use crate::tile::render::RenderedTile;
    use crate::tile::tile_cache_manager::RenderedTileCache;

    const MB: u64 = 1 << 20;

    fn new_app(budget_bytes: Option<u64>) -> App {
        let mut app = App::new();
        app.init_resource::<BufferStore>();
        app.init_resource::<EventStore>();
        app.init_resource::<TileCacheManager>();
        app.insert_resource(MemoryLedger {
            budget_bytes,
            ..Default::default()
        });
        app.add_systems(Update, free_undrawn_drapes);
        app
    }

    /// A terrain tile whose mesh holds `geometry` bytes and a `drape` of
    /// `drape` bytes, undrawn since `since` (drawn when `None`), at `distance`
    /// from the camera.
    fn tile(
        app: &mut App,
        handle: TileHandle,
        geometry: u64,
        drape: u64,
        since: Option<usize>,
        distance: f64,
    ) -> Entity {
        let world = app.world_mut();
        let costs = TerrainCosts::new(geometry, drape, since);
        let mesh = world
            .spawn(TileMeshMarker {
                handle,
                ready_parent_tile_handle: None,
            })
            .id();
        costs.insert_now(&mut world.entity_mut(mesh));
        let rendered_tile_entity = world
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    terrain_mesh_constructor: None,
                    terrain_mesh_upsampler: None,
                },
                OrderByDistance { sse: 0., distance },
            ))
            .id();
        world
            .resource_mut::<TileCacheManager>()
            .rendered_tile_caches
            .insert(
                handle,
                RenderedTileCache {
                    mesh_entity: Some(mesh),
                    ready_parent_tile_handle: None,
                    layer_parents: None,
                    rendered_tile_entity,
                    mesh_prepared: true,
                    needs_material_update: false,
                    prefetched: false,
                },
            );
        mesh
    }

    fn evicted(app: &App) -> Vec<TileHandle> {
        app.world()
            .resource::<EventStore>()
            .terrain_drape_evicted
            .clone()
    }

    #[test]
    fn a_drawn_drape_counts_in_tile_cost_and_an_undrawn_one_beside_it() {
        let drawn = TerrainCosts::new(10, 5, None);
        assert_eq!(drawn.tile.gpu_est, 15);
        assert!(drawn.undrawn.is_none());

        let undrawn = TerrainCosts::new(10, 5, Some(3));
        assert_eq!(undrawn.gpu.drape, 5);
        assert_eq!(undrawn.tile.gpu_est, 10);
        let cost = undrawn.undrawn.unwrap();
        assert_eq!((cost.bytes, cost.since), (5, 3));

        // An undrawn tile that holds no drape has nothing undrawn.
        let empty = TerrainCosts::new(10, 0, Some(3));
        assert_eq!(empty.tile.gpu_est, 10);
        assert!(empty.undrawn.is_none());
    }

    #[test]
    fn frees_oldest_first_down_to_the_budget_line() {
        // usage = 3 MB of geometry; undrawn = 3 + 2 + 1 MB; budget 6 MB, so
        // 3 MB must go: the oldest (since 1, 3 MB) alone covers it.
        let mut app = new_app(Some(6 * MB));
        let old = tile(&mut app, 1, MB, 3 * MB, Some(1), 0.);
        let mid = tile(&mut app, 2, MB, 2 * MB, Some(2), 0.);
        let new = tile(&mut app, 3, MB, MB, Some(3), 0.);

        app.update();

        assert_eq!(evicted(&app), vec![1]);
        let world = app.world();
        assert!(world.get::<UndrawnGpuCost>(old).is_none());
        assert_eq!(world.get::<TerrainTileGpuCost>(old).unwrap().drape, 0);
        assert_eq!(world.get::<TileCost>(old).unwrap().gpu_est, MB);
        assert!(world.get::<UndrawnGpuCost>(mid).is_some());
        assert!(world.get::<UndrawnGpuCost>(new).is_some());
        let ledger = world.resource::<MemoryLedger>();
        assert_eq!(ledger.undrawn_gpu_bytes, 3 * MB);
        assert_eq!(ledger.usage(0) + ledger.undrawn_gpu_bytes, 6 * MB);
    }

    #[test]
    fn frees_the_farther_first_among_tiles_undrawn_as_long() {
        let mut app = new_app(Some(3 * MB));
        tile(&mut app, 1, MB, MB, Some(1), 10.);
        tile(&mut app, 2, MB, MB, Some(1), 30.);
        tile(&mut app, 3, MB, MB, Some(1), 20.);

        // usage 3 MB + undrawn 3 MB over a 3 MB budget: all go, farthest first.
        app.update();

        assert_eq!(evicted(&app), vec![2, 3, 1]);
    }

    #[test]
    fn keeps_every_undrawn_drape_the_budget_has_room_for() {
        let mut app = new_app(Some(10 * MB));
        let mesh = tile(&mut app, 1, MB, 4 * MB, Some(1), 0.);

        app.update();

        assert!(evicted(&app).is_empty());
        assert!(app.world().get::<UndrawnGpuCost>(mesh).is_some());
        assert_eq!(
            app.world().resource::<MemoryLedger>().undrawn_gpu_bytes,
            4 * MB
        );
    }

    #[test]
    fn frees_every_undrawn_drape_without_a_budget() {
        let mut app = new_app(None);
        tile(&mut app, 1, MB, 4 * MB, Some(1), 0.);
        tile(&mut app, 2, MB, MB, Some(2), 0.);
        let drawn = tile(&mut app, 3, MB, 2 * MB, None, 0.);

        app.update();

        assert_eq!(evicted(&app), vec![1, 2]);
        assert_eq!(app.world().resource::<MemoryLedger>().undrawn_gpu_bytes, 0);
        // A drawn drape is not the free system's to touch.
        assert_eq!(
            app.world().get::<TerrainTileGpuCost>(drawn).unwrap().drape,
            2 * MB
        );
    }

    #[test]
    fn frees_every_undrawn_drape_while_usage_alone_is_over_the_budget() {
        let mut app = new_app(Some(MB));
        tile(&mut app, 1, MB, MB, Some(1), 0.);
        tile(&mut app, 2, MB, MB, Some(2), 0.);

        app.update();

        assert_eq!(evicted(&app), vec![1, 2]);
    }

    #[test]
    fn a_deleted_mesh_leaves_the_ledger_and_is_never_named() {
        let mut app = new_app(None);
        let mesh = tile(&mut app, 1, MB, 4 * MB, Some(1), 0.);
        app.world_mut()
            .run_system_once(move |mut commands: Commands| delete_terrain_mesh(&mut commands, mesh))
            .unwrap();

        assert_eq!(app.world().resource::<MemoryLedger>().undrawn_gpu_bytes, 0);
        assert!(app.world().get::<Deleted>(mesh).is_some());

        app.update();

        assert!(evicted(&app).is_empty());
    }
}
