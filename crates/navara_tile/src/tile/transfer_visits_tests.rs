//! A `transfer_mesh` run examines only the tiles it has something to do for
//! (`TerrainMeshVisits`: newly selected, flagged `RemeshPending`, a task
//! result landed or failed). The exploration below checks that this leaves
//! the world exactly as a run that also examines every tile waiting for its
//! first mesh, over any order of selections, DEM landings and failures, task
//! completions and failures, web reports, re-mesh flags and the view leaving
//! tiles.
//!
//! Real systems: the prepared / completed / failed handlers,
//! `mark_landed_dem_for_remesh`, `transfer_mesh`, `attach_terrain_mesh_cost`
//! and `clear_caches` under a memory budget. Mocked edges:
//! - the traversal: a scripted view, closed under ancestors, whose tiles a
//!   traversal frame stamps visited; a selection goes through
//!   `spawn_tile_entity`, as `traverse_terrain` does;
//! - the worker platform: a task's result or failure arrives between frames,
//!   for any task it was ever given, including ones the engine dropped since
//!   (mirrors `navara_worker::system::handle_completed_event`); the worker
//!   plugin's teardown of failed and deleted tasks (`handle_failed_event`,
//!   `remove`) is mirrored, before `transfer_mesh` in some cases and after
//!   it in others, as production does not order the two;
//! - the web side: a prepared report for a tile that has a mesh.
//!
//! Invariants after every step:
//! - `sameAsExaminingEveryWaitingTile`: the tiles, their meshes, tasks and
//!   flags, the buffers, the swap events and the reservation estimate equal
//!   those of the same steps on an app that examines every waiting tile;
//! - `poolHoldsDrawnTiles`: every pooled tile has a mesh (a tile without one
//!   leaves the view with its task);
//! - `renderedTilesAreCached`: every rendered tile is the one its handle's
//!   cache entry names;
//! - `failureHandledWithinAFrame` (checked at the end of every frame): a
//!   tile refers to a task the worker tore down, and `failed_mesh_tasks`
//!   (which asks for a run every frame while it holds one) keeps a torn-down
//!   task, for no frame after the one that left them so, whatever else
//!   changes: a still camera brings no other run.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_tile transfer_visits`.
//!
//! # Faults seen caught
//!
//! Each planted by hand on the engine and run at the PR seed.
//!
//! | Fault | Caught by |
//! | --- | --- |
//! | Reported failures bring no visit (`failed_mesh_tasks` left out of the visits) | `sameAsExaminingEveryWaitingTile` |
//! | Landed upsample results bring no visit | `sameAsExaminingEveryWaitingTile` |
//! | Landed construct results bring no visit | `sameAsExaminingEveryWaitingTile` |
//! | Tiles flagged `RemeshPending` are not visited | `sameAsExaminingEveryWaitingTile` |
//! | Newly selected tiles are not visited | `sameAsExaminingEveryWaitingTile` |
//! | A failed task leaves `failed_mesh_tasks` before the worker tore it down | `sameAsExaminingEveryWaitingTile` |
//! | `clear_caches` pools a tile without a mesh | `poolHoldsDrawnTiles` |
//! | `destroy_terrain_tile` leaves the rendered-tile entity alive | a panic in the run (`Option::unwrap` on `None`); an orphan rendered tile spawned by hand trips `renderedTilesAreCached` |
//! | A reported failure asks for no run (`handle_tile_worker_task_failed` without raising `is_updated_in_this_frame`) | `failureHandledWithinAFrame` |
//! | A failure asks for a run only in the frame it is reported | `failureHandledWithinAFrame` |
//! | `failed_mesh_tasks` keeps a task after the worker tore it down | `failureHandledWithinAFrame` |
//! | Visits in entity order only (both apps share the order) | not this exploration: `remesh_tests::transfer_mesh_visits_the_nearer_tile_first` |

use std::collections::{BTreeMap, BTreeSet};

use bevy_app::{App, PreUpdate, Update};
use bevy_ecs::prelude::*;
use bevy_ecs::system::RunSystemOnce;
use navara_buffer_store::BufferStore;
use navara_component::{Deleted, Rendered};
use navara_core::{ElevationDecoder, TileXYZ, TilingScheme};
use navara_data_requester::{DataRequester, DataRequesterExtension, DataRequesterStatus};
use navara_frame::{FrameManager, FramePlugin};
use navara_geometry::TransferableGeometry;
use navara_layer::{TerrainDataType, TerrainLayer};
use navara_memory::{MemoryLedger, ReserveEstimates, ReserveKey};
use navara_mesh::CachedMeshHandle;
use navara_source::SourceStore;
use navara_tile_component::{
    QuantizedMeshData, RasterDEMData, TerrainData, TerrainDataRequesterMarker,
    TerrainInformationQuadtree, TerrainTile, TerrainTileQuadtree, TileHandle,
};
use navara_worker::{
    WorkerTaskCompleted, WorkerTaskFailedEvent, WorkerTaskMarker,
    construct_terrain_mesh::{ConstructTerrainMeshMarker, ConstructTerrainMeshResult},
    upsample_terrain_mesh::UpsampleTerrainMeshResult,
};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestCaseError, TestRunner};

use super::{
    event::MeshPreparedEvent,
    render::{RemeshPending, RenderedTile},
    system::{
        attach_terrain_mesh_cost, clear_caches, handle_prepared_mesh_event,
        handle_tile_worker_task_completed, handle_tile_worker_task_failed,
        mark_landed_dem_for_remesh, transfer_mesh,
    },
    tile_cache_manager::TileCacheManager,
    traverse::spawn_tile_entity,
};

/// The tiles a case can select: the root's children, and below `(0, 0, 1)`
/// four tiles at z2 and four at z3. The terrain fetches down to z2, so z3 is
/// the overscale band.
const SLOTS: [(usize, usize, usize); 12] = [
    (0, 0, 1),
    (1, 0, 1),
    (0, 1, 1),
    (1, 1, 1),
    (0, 0, 2),
    (1, 0, 2),
    (0, 1, 2),
    (1, 1, 2),
    (0, 0, 3),
    (1, 0, 3),
    (0, 1, 3),
    (1, 1, 3),
];
/// The slots that fetch a DEM of their own (above the overscale band).
const FETCHING_SLOTS: usize = 8;

/// Few values, so that tiles tie on `OrderByDistance`.
const SSE: [f64; 3] = [0., 1., f64::INFINITY];
const DISTANCE: [f64; 2] = [0., 1.];

#[derive(Clone, Copy, Debug)]
enum Status {
    Pending,
    Success,
    Fail,
}

#[derive(Clone, Debug)]
enum Action {
    /// The traversal selects the tile with this `OrderByDistance`.
    Select {
        slot: usize,
        sse: usize,
        distance: usize,
    },
    /// The tile's DEM is requested (in view), or its request lands or fails.
    Dem { slot: usize, status: Status },
    /// The platform delivers the result of the n-th task it has not answered.
    Complete(usize),
    /// The platform reports the n-th task it has not answered failed.
    Fail(usize),
    /// The web side reports the tile's mesh built.
    Prepared(usize),
    /// The traversal flags the tile's upsampled mesh for a rebuild.
    Flag(usize),
    /// The view leaves the tile (with its descendants) or comes back to it
    /// (with its ancestors).
    ToggleView(usize),
    /// One frame, with a traversal or without.
    Frame { traverse: bool },
    /// Frames answering every task and reporting every mesh built.
    Settle,
    /// The view leaves the tile and the traversal runs until the tile is
    /// past the revisit grace.
    Leave(usize),
    /// The tile is selected, its DEM lands, and the frames of `Settle` run:
    /// reaches meshes built from the tile's own data.
    Land(usize),
    /// The tile's DEM lands before the traversal selects it (a prefetch or
    /// a ladder request), so it constructs its first mesh unflagged.
    LandedBeforeSelected(usize),
    /// The platform reports the n-th task it has not answered failed, then
    /// frames run with nothing else changing (a still camera).
    FailThenStill(usize),
}

#[derive(Clone, Debug)]
struct Case {
    terrain: TerrainDataType,
    /// Whether the mirrored worker teardown runs before `transfer_mesh`.
    teardown_first: bool,
    actions: Vec<Action>,
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        5 => (0..SLOTS.len(), 0..SSE.len(), 0..DISTANCE.len())
            .prop_map(|(slot, sse, distance)| Action::Select { slot, sse, distance }),
        3 => (
            0..FETCHING_SLOTS,
            prop_oneof![Just(Status::Pending), Just(Status::Success), Just(Status::Fail)],
        )
            .prop_map(|(slot, status)| Action::Dem { slot, status }),
        4 => (0..16usize).prop_map(Action::Complete),
        2 => (0..16usize).prop_map(Action::Fail),
        2 => (0..SLOTS.len()).prop_map(Action::Prepared),
        2 => (0..SLOTS.len()).prop_map(Action::Flag),
        1 => (0..SLOTS.len()).prop_map(Action::ToggleView),
        4 => any::<bool>().prop_map(|traverse| Action::Frame { traverse }),
        1 => Just(Action::Settle),
        1 => (0..SLOTS.len()).prop_map(Action::Leave),
        1 => (0..FETCHING_SLOTS).prop_map(Action::Land),
        1 => (0..FETCHING_SLOTS).prop_map(Action::LandedBeforeSelected),
        1 => (0..16usize).prop_map(Action::FailThenStill),
    ]
}

fn case() -> impl Strategy<Value = Case> {
    (
        prop_oneof![
            Just(TerrainDataType::RasterDEM),
            Just(TerrainDataType::QuantizedMesh)
        ],
        any::<bool>(),
        proptest::collection::vec(action(), 0..48),
    )
        .prop_map(|(terrain, teardown_first, actions)| Case {
            terrain,
            teardown_first,
            actions,
        })
}

/// The tiles in view, whether the next frame traverses them, and whether
/// the last one did.
#[derive(Resource, Default)]
struct View {
    slots: BTreeSet<usize>,
    traverse: bool,
    traversed: bool,
}

/// What waited on a task the worker tore down at the end of the last frame,
/// what still waited on it a frame later (`failureHandledWithinAFrame`), and
/// how many frames without a traversal followed such a state.
#[derive(Resource, Default)]
struct Liveness {
    waiting: BTreeSet<(Option<Entity>, Entity)>,
    stuck: Vec<(Option<Entity>, Entity)>,
    still_frames_after_a_failure: usize,
}

/// The rendered tiles referring to a task the worker tore down, and the
/// entries of `failed_mesh_tasks` holding one (without a tile), checked
/// against the end of the previous frame.
fn check_failures_handled(
    mut liveness: ResMut<Liveness>,
    view: Res<View>,
    tc: Res<TileCacheManager>,
    tiles: Query<(Entity, &RenderedTile)>,
    tasks: Query<(), With<WorkerTaskMarker>>,
) {
    let mut waiting: BTreeSet<(Option<Entity>, Entity)> = tiles
        .iter()
        .flat_map(|(e, t)| {
            [t.terrain_mesh_constructor, t.terrain_mesh_upsampler]
                .into_iter()
                .flatten()
                .map(move |task| (Some(e), task))
        })
        .filter(|&(_, task)| !tasks.contains(task))
        .collect();
    waiting.extend(
        tc.failed_mesh_tasks
            .iter()
            .filter(|&&(_, task)| !tasks.contains(task))
            .map(|&(_, task)| (None, task)),
    );
    if !liveness.waiting.is_empty() && !view.traversed {
        liveness.still_frames_after_a_failure += 1;
    }
    let stuck: Vec<_> = waiting.intersection(&liveness.waiting).copied().collect();
    liveness.stuck.extend(stuck);
    liveness.waiting = waiting;
}

/// What the mocked platform was given and has answered.
#[derive(Resource, Default)]
struct Platform {
    given: Vec<Entity>,
    answered: BTreeSet<Entity>,
}

fn new_tile((x, y, z): (usize, usize, usize)) -> TerrainTile {
    TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
}

/// The slot's node, created as the traversal creates a child it reaches.
fn node(qt: &mut TerrainTileQuadtree, slot: usize) -> TileHandle {
    let coords = SLOTS[slot];
    match qt.qt.leaf(coords) {
        Some(n) => n.handle(),
        None => qt.qt.initialize_leaf(coords, &new_tile).unwrap(),
    }
}

fn parent(slot: usize) -> Option<usize> {
    let (x, y, z) = SLOTS[slot];
    SLOTS
        .iter()
        .position(|&c| z > 1 && c == (x / 2, y / 2, z - 1))
}

/// A traversal frame stamps every tile in view visited.
fn mock_traverse(
    mut view: ResMut<View>,
    mut tc: ResMut<TileCacheManager>,
    mut qt: ResMut<TerrainTileQuadtree>,
    frame: Res<FrameManager>,
) {
    view.traversed = std::mem::take(&mut view.traverse);
    if !view.traversed {
        return;
    }
    tc.begin_traversal(frame.rendered_frame());
    tc.is_updated_in_this_frame = true;
    for &slot in &view.slots {
        let handle = node(&mut qt, slot);
        qt.qt.get_mut(handle).unwrap().visited_at = frame.rendered_frame();
        tc.visit(handle);
    }
}

/// `navara_worker::system::handle_failed_event` then `remove`: a task the
/// platform reports failed, and one the engine deleted, is despawned.
fn mirror_worker_teardown(
    mut commands: Commands,
    mut failed: MessageReader<WorkerTaskFailedEvent>,
    tasks: Query<(), With<WorkerTaskMarker>>,
    deleted: Query<Entity, (With<WorkerTaskMarker>, With<Deleted>)>,
) {
    for event in failed.read() {
        if tasks.contains(event.delegator_id) {
            commands.entity(event.delegator_id).despawn();
        }
    }
    for task in &deleted {
        commands.entity(task).despawn();
    }
}

/// The platform is given every task the engine spawns.
fn give_tasks(mut platform: ResMut<Platform>, tasks: Query<Entity, Added<WorkerTaskMarker>>) {
    platform.given.extend(tasks.iter());
}

fn new_app(case: &Case, examine_every_waiting_tile: bool) -> App {
    let mut app = App::new();
    app.add_plugins(FramePlugin);
    app.init_resource::<BufferStore>();
    app.init_resource::<ReserveEstimates>();
    app.init_resource::<navara_event_store::EventStore>();
    app.init_resource::<View>();
    app.init_resource::<Platform>();
    app.init_resource::<Liveness>();
    app.insert_resource(MemoryLedger {
        budget_bytes: Some(u64::MAX),
        ..Default::default()
    });
    app.insert_resource(TerrainInformationQuadtree::new_with_linear_qt());
    app.insert_resource(navara_globe::Globe::default());
    app.add_message::<MeshPreparedEvent>();
    app.add_message::<WorkerTaskFailedEvent>();

    let source = match case.terrain {
        TerrainDataType::QuantizedMesh => {
            navara_source::Source::QuantizedMesh(navara_source::QuantizedMeshSource {
                source_id: "terrain".to_string(),
                url: "https://example.com/{z}/{x}/{y}.terrain".to_string(),
                tiling_scheme: TilingScheme::WebMercator { tms: false },
                request_vertex_normals: false,
                request_water_mask: false,
                token: None,
                min_zoom: 0,
                max_zoom: 2,
                overscaled_max_zoom: 3,
            })
        }
        _ => navara_source::Source::RasterDem(navara_source::RasterDemSource {
            source_id: "terrain".to_string(),
            url: "https://example.com/{z}/{x}/{y}.png".to_string(),
            tms: false,
            elevation_decoder: ElevationDecoder::default(),
            tile_size: 256,
            min_zoom: 0,
            max_zoom: 2,
            overscaled_max_zoom: 3,
        }),
    };
    let mut sources = SourceStore::default();
    sources.add("terrain".to_string(), source);
    app.insert_resource(sources);
    app.world_mut().spawn(TerrainLayer {
        layer_id: "terrain".to_string(),
        source_id: Some("terrain".to_string()),
        terrain_type: case.terrain.clone(),
        appearance: None,
    });

    // The root holds a mesh of real terrain: the first upsample source.
    let mut qt = TerrainTileQuadtree::new_with_linear_qt();
    qt.qt.initialize_zero(&new_tile);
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
    app.insert_resource(qt);
    app.insert_resource(TileCacheManager {
        examine_every_waiting_tile,
        ..Default::default()
    });

    app.add_systems(
        PreUpdate,
        (
            handle_prepared_mesh_event,
            handle_tile_worker_task_completed,
            handle_tile_worker_task_failed,
        )
            .chain(),
    );
    if case.teardown_first {
        app.add_systems(
            Update,
            (
                mock_traverse,
                mark_landed_dem_for_remesh,
                mirror_worker_teardown,
                transfer_mesh,
                attach_terrain_mesh_cost,
                clear_caches,
                give_tasks,
                check_failures_handled,
            )
                .chain(),
        );
    } else {
        app.add_systems(
            Update,
            (
                mock_traverse,
                mark_landed_dem_for_remesh,
                transfer_mesh,
                attach_terrain_mesh_cost,
                mirror_worker_teardown,
                clear_caches,
                give_tasks,
                check_failures_handled,
            )
                .chain(),
        );
    }
    app
}

/// The view after `slot` enters (with its ancestors) or leaves (with its
/// descendants), as the traversal reaches a tile only through its parent.
fn toggle_view(view: &mut BTreeSet<usize>, slot: usize) {
    if view.contains(&slot) {
        let mut gone = vec![slot];
        while let Some(s) = gone.pop() {
            view.remove(&s);
            gone.extend((0..SLOTS.len()).filter(|&c| parent(c) == Some(s)));
        }
    } else {
        let mut s = Some(slot);
        while let Some(slot) = s {
            view.insert(slot);
            s = parent(slot);
        }
    }
}

fn select(app: &mut App, slot: usize, sse: usize, distance: usize) {
    {
        let mut view = app.world_mut().resource_mut::<View>();
        if !view.slots.contains(&slot) {
            toggle_view(&mut view.slots, slot);
        }
        view.traverse = true;
    }
    app.world_mut()
        .run_system_once(
            move |mut commands: Commands,
                  mut tc: ResMut<TileCacheManager>,
                  mut qt: ResMut<TerrainTileQuadtree>,
                  frame: Res<FrameManager>| {
                let handle = node(&mut qt, slot);
                let tile = qt.qt.get_mut(handle).unwrap();
                tile.sse = SSE[sse];
                tile.distance_from_camera = DISTANCE[distance];
                tile.visited_at = frame.rendered_frame();
                tc.visit(handle);
                spawn_tile_entity(
                    &mut commands,
                    &mut tc,
                    &frame,
                    tile,
                    handle,
                    None,
                    None,
                    false,
                );
            },
        )
        .unwrap();
}

fn dem(app: &mut App, slot: usize, status: Status, terrain: &TerrainDataType) {
    let in_view = app.world().resource::<View>().slots.contains(&slot);
    let world = app.world_mut();
    let Some(handle) = world
        .resource::<TerrainTileQuadtree>()
        .qt
        .leaf(SLOTS[slot])
        .map(|n| n.handle())
    else {
        return;
    };
    let requester = world
        .resource::<TerrainTileQuadtree>()
        .qt
        .get(handle)
        .unwrap()
        .terrain_data
        .as_ref()
        .and_then(|t| t.data_requester_entity_id());
    let status = match status {
        Status::Pending => DataRequesterStatus::Pending,
        Status::Success => DataRequesterStatus::Success,
        Status::Fail => DataRequesterStatus::Fail,
    };
    match requester {
        // A request settles once.
        Some(r) => {
            let mut requester = world.get_mut::<DataRequester>(r).unwrap();
            if requester.status == DataRequesterStatus::Pending && status != requester.status {
                requester.status = status;
            }
        }
        // The traversal requests the DEM of a tile in view.
        None if in_view => {
            let mut requester = DataRequester::new(
                0,
                "https://example.com/0/0/0".to_string(),
                DataRequesterExtension::Png,
            );
            requester.status = status;
            let r = world
                .spawn((TerrainDataRequesterMarker(handle), requester))
                .id();
            {
                let mut qt = world.resource_mut::<TerrainTileQuadtree>();
                let tile = qt.qt.get_mut(handle).unwrap();
                let data = tile
                    .terrain_data
                    .get_or_insert_with(|| -> Box<dyn TerrainData> {
                        match terrain {
                            TerrainDataType::QuantizedMesh => {
                                Box::new(QuantizedMeshData::new_with_tiling_scheme(
                                    TilingScheme::WebMercator { tms: false },
                                ))
                            }
                            _ => Box::new(RasterDEMData::new(ElevationDecoder::default())),
                        }
                    });
                data.set_data_requester_entity_id(Some(r));
            }
            world
                .resource_mut::<TileCacheManager>()
                .requested_tile_caches
                .insert(handle);
        }
        None => {}
    }
}

/// The n-th task the platform has not answered, now answered.
fn answer(app: &mut App, n: usize) -> Option<Entity> {
    let mut platform = app.world_mut().resource_mut::<Platform>();
    let open: Vec<Entity> = platform
        .given
        .iter()
        .copied()
        .filter(|e| !platform.answered.contains(e))
        .collect();
    let task = *open.get(n % open.len().max(1))?;
    platform.answered.insert(task);
    Some(task)
}

/// `handle_completed_event`: the result reaches a task still waiting for it;
/// for any other the result is dropped, and its buffers with it.
fn complete(app: &mut App, task: Entity) {
    let world = app.world_mut();
    let Ok(entity) = world.get_entity(task) else {
        return;
    };
    if !entity.contains::<WorkerTaskMarker>()
        || entity.contains::<Deleted>()
        || entity.contains::<WorkerTaskCompleted>()
    {
        return;
    }
    let construct = entity.contains::<ConstructTerrainMeshMarker>();
    let (geometry, heights) = {
        let mut buf = world.resource_mut::<BufferStore>();
        (
            TransferableGeometry {
                vertices: buf.new_f32(vec![1.; 9]),
                uvs: buf.new_f32(vec![1.; 6]),
                indices: buf.new_u32(vec![0, 1, 2]),
                normals: None,
                skirt_vertices: None,
                skirt_uvs: None,
                skirt_indices: None,
                skirt_normals: None,
                skirt_heights: Some(buf.new_f32(vec![1.; 3])),
            },
            buf.new_f32(vec![1.; 3]),
        )
    };
    let mut entity = world.entity_mut(task);
    if construct {
        entity.insert((
            ConstructTerrainMeshResult {
                geometry,
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            },
            WorkerTaskCompleted,
        ));
    } else {
        entity.insert((
            UpsampleTerrainMeshResult {
                geometry,
                heights,
                min_height: 1.,
                max_height: 2.,
                rtc_translation: None,
                watermask: None,
            },
            WorkerTaskCompleted,
        ));
    }
}

fn frame(app: &mut App, traverse: bool) {
    if traverse {
        app.world_mut().resource_mut::<View>().traverse = true;
    }
    app.update();
}

fn meshed_slots(app: &App) -> Vec<TileHandle> {
    let tc = app.world().resource::<TileCacheManager>();
    let qt = app.world().resource::<TerrainTileQuadtree>();
    SLOTS
        .iter()
        .filter_map(|&c| qt.qt.leaf(c).map(|n| n.handle()))
        .filter(|h| {
            tc.rendered_tile_caches
                .get(h)
                .is_some_and(|c| c.mesh_entity.is_some())
        })
        .collect()
}

fn apply(app: &mut App, case: &Case, action: &Action) {
    match *action {
        Action::Select {
            slot,
            sse,
            distance,
        } => select(app, slot, sse, distance),
        Action::Dem { slot, status } => dem(app, slot, status, &case.terrain),
        Action::Complete(n) => {
            if let Some(task) = answer(app, n) {
                complete(app, task);
            }
        }
        Action::Fail(n) => {
            if let Some(task) = answer(app, n) {
                app.world_mut()
                    .write_message(WorkerTaskFailedEvent { delegator_id: task });
            }
        }
        Action::Prepared(slot) => {
            let handle = app
                .world()
                .resource::<TerrainTileQuadtree>()
                .qt
                .leaf(SLOTS[slot])
                .map(|n| n.handle());
            if let Some(handle) = handle.filter(|h| meshed_slots(app).contains(h)) {
                app.world_mut().write_message(MeshPreparedEvent {
                    tile_handle: handle,
                });
            }
        }
        Action::Flag(slot) => {
            let world = app.world_mut();
            let Some(handle) = world
                .resource::<TerrainTileQuadtree>()
                .qt
                .leaf(SLOTS[slot])
                .map(|n| n.handle())
            else {
                return;
            };
            let upsampled = world
                .resource::<TerrainTileQuadtree>()
                .qt
                .get(handle)
                .is_some_and(|t| t.upsampled);
            let rendered_tile = world
                .resource::<TileCacheManager>()
                .rendered_tile_caches
                .get(&handle)
                .filter(|c| c.mesh_entity.is_some())
                .map(|c| c.rendered_tile_entity);
            if let Some(e) = rendered_tile.filter(|_| upsampled) {
                world.entity_mut(e).insert(RemeshPending);
                world.resource_mut::<View>().traverse = true;
            }
        }
        Action::ToggleView(slot) => {
            let mut view = app.world_mut().resource_mut::<View>();
            toggle_view(&mut view.slots, slot);
            view.traverse = true;
        }
        Action::Frame { traverse } => frame(app, traverse),
        Action::Leave(slot) => {
            let mut view = app.world_mut().resource_mut::<View>();
            if view.slots.contains(&slot) {
                toggle_view(&mut view.slots, slot);
            }
            for _ in 0..3 {
                frame(app, true);
            }
        }
        Action::FailThenStill(n) => {
            apply(app, case, &Action::Fail(n));
            for _ in 0..2 {
                frame(app, false);
            }
        }
        Action::LandedBeforeSelected(slot) => {
            let mut view = app.world_mut().resource_mut::<View>();
            if !view.slots.contains(&slot) {
                toggle_view(&mut view.slots, slot);
            }
            dem(app, slot, Status::Pending, &case.terrain);
            dem(app, slot, Status::Success, &case.terrain);
            frame(app, true);
            select(app, slot, 0, 0);
            frame(app, true);
            // The platform answers the construct the tile started.
            let world = app.world();
            let construct = world
                .resource::<TerrainTileQuadtree>()
                .qt
                .leaf(SLOTS[slot])
                .and_then(|n| {
                    world
                        .resource::<TileCacheManager>()
                        .rendered_tile_caches
                        .get(&n.handle())
                })
                .and_then(|cache| {
                    world
                        .get::<RenderedTile>(cache.rendered_tile_entity)
                        .unwrap()
                        .terrain_mesh_constructor
                });
            if let Some(task) = construct {
                let mut platform = app.world_mut().resource_mut::<Platform>();
                if platform.given.contains(&task) && platform.answered.insert(task) {
                    complete(app, task);
                }
            }
        }
        Action::Land(slot) => {
            select(app, slot, 0, 0);
            dem(app, slot, Status::Pending, &case.terrain);
            dem(app, slot, Status::Success, &case.terrain);
            apply(app, case, &Action::Settle);
        }
        Action::Settle => {
            for _ in 0..3 {
                while let Some(task) = answer(app, 0) {
                    complete(app, task);
                }
                for handle in meshed_slots(app) {
                    app.world_mut().write_message(MeshPreparedEvent {
                        tile_handle: handle,
                    });
                }
                frame(app, true);
            }
        }
    }
}

#[derive(Debug, PartialEq)]
struct Selected {
    entity: Entity,
    mesh: Option<Entity>,
    mesh_prepared: bool,
    rendered: bool,
    remesh_pending: bool,
    constructor: Option<Entity>,
    upsampler: Option<Entity>,
    pooled: bool,
}

#[derive(Debug, PartialEq)]
struct TileState {
    selected: Option<Selected>,
    upsampled: bool,
    upsample_source_z: Option<usize>,
    upsample_failed: bool,
    cached_vertices: Option<navara_buffer_store::Handle>,
    requester: Option<Entity>,
}

#[derive(Debug, PartialEq)]
struct Snapshot {
    tiles: BTreeMap<usize, TileState>,
    buffer_bytes: usize,
    geometry_replaced: Vec<Entity>,
    reserve_estimate: u64,
    failed_mesh_tasks: Vec<(TileHandle, Entity)>,
}

fn snapshot(app: &App) -> Snapshot {
    let world = app.world();
    let tc = world.resource::<TileCacheManager>();
    let qt = world.resource::<TerrainTileQuadtree>();
    let mut tiles = BTreeMap::new();
    for (slot, &coords) in SLOTS.iter().enumerate() {
        let Some(handle) = qt.qt.leaf(coords).map(|n| n.handle()) else {
            continue;
        };
        let tile = qt.qt.get(handle).unwrap();
        let selected = tc.rendered_tile_caches.get(&handle).map(|cache| {
            let e = cache.rendered_tile_entity;
            let rendered_tile = world.get::<RenderedTile>(e).unwrap();
            Selected {
                entity: e,
                mesh: cache.mesh_entity,
                mesh_prepared: cache.mesh_prepared,
                rendered: world.get::<Rendered>(e).is_some(),
                remesh_pending: world.get::<RemeshPending>(e).is_some(),
                constructor: rendered_tile.terrain_mesh_constructor,
                upsampler: rendered_tile.terrain_mesh_upsampler,
                pooled: tc.retained.contains_key(&handle),
            }
        });
        tiles.insert(
            slot,
            TileState {
                selected,
                upsampled: tile.upsampled,
                upsample_source_z: tile.upsample_source_z,
                upsample_failed: tile.upsample_failed,
                cached_vertices: tile.cached_mesh_handle.as_ref().map(|m| m.vertices),
                requester: tile
                    .terrain_data
                    .as_ref()
                    .and_then(|t| t.data_requester_entity_id()),
            },
        );
    }
    Snapshot {
        tiles,
        buffer_bytes: world.resource::<BufferStore>().total_bytes(),
        geometry_replaced: world
            .resource::<navara_event_store::EventStore>()
            .mesh_geometry_replaced
            .clone(),
        reserve_estimate: world
            .resource::<ReserveEstimates>()
            .estimate(ReserveKey::Terrain, 0),
        failed_mesh_tasks: tc.failed_mesh_tasks.clone(),
    }
}

/// States worth reaching, counted per case.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Reach {
    /// A tile got its first mesh from an upsample.
    BuiltByUpsample,
    /// A tile got its first mesh, or its real one, from a construct.
    BuiltByConstruct,
    /// A tile waiting for its first mesh dropped a task that failed.
    FailedTaskOfAWaitingTileDropped,
    /// A construct result landed for a tile that is not flagged
    /// `RemeshPending`: only the result brings the tile to the run.
    ConstructLandedUnflagged,
    /// A tile refers to a failed task the worker has torn down, and only
    /// the failure brings it to the next run.
    FailedTaskAwaitsItsTile,
    /// A flagged tile started a new task.
    RemeshStarted,
    /// A tile without a mesh left the view and was destroyed.
    DestroyedWithoutMesh,
    /// A tile with a mesh left the view and was pooled.
    Pooled,
    /// A frame without a traversal followed one that left a tile referring
    /// to a torn-down task.
    FailureHandledInAStillFrame,
}

fn reached(
    before: &Snapshot,
    after: &Snapshot,
    failed: &BTreeSet<Entity>,
    out: &mut BTreeSet<Reach>,
) {
    for slot in 0..SLOTS.len() {
        let before_tile = before.tiles.get(&slot);
        let before_sel = before_tile.and_then(|t| t.selected.as_ref());
        let after_tile = after.tiles.get(&slot);
        if let Some((after_tile, sel)) =
            after_tile.and_then(|t| t.selected.as_ref().map(|sel| (t, sel)))
        {
            if sel.mesh.is_some() && before_sel.is_some_and(|b| b.mesh.is_none()) {
                out.insert(if after_tile.upsampled {
                    Reach::BuiltByUpsample
                } else {
                    Reach::BuiltByConstruct
                });
            }
            if sel.mesh.is_some()
                && !after_tile.upsampled
                && before_tile.is_some_and(|b| b.upsampled)
            {
                out.insert(Reach::BuiltByConstruct);
            }
            if let Some(b) = before_sel {
                let dropped = |was: Option<Entity>, now: Option<Entity>| {
                    was.is_some_and(|t| failed.contains(&t)) && now != was
                };
                if b.mesh.is_none()
                    && !b.remesh_pending
                    && (dropped(b.upsampler, sel.upsampler)
                        || dropped(b.constructor, sel.constructor))
                {
                    out.insert(Reach::FailedTaskOfAWaitingTileDropped);
                }
                if b.remesh_pending
                    && b.constructor.is_none()
                    && b.upsampler.is_none()
                    && (sel.constructor.is_some() || sel.upsampler.is_some())
                {
                    out.insert(Reach::RemeshStarted);
                }
                if sel.pooled && !b.pooled {
                    out.insert(Reach::Pooled);
                }
            }
        } else if before_sel.is_some_and(|b| b.mesh.is_none()) {
            out.insert(Reach::DestroyedWithoutMesh);
        }
    }
}

fn reached_in(app: &mut App, out: &mut BTreeSet<Reach>) {
    let mut landed = app
        .world_mut()
        .query_filtered::<&navara_worker::construct_terrain_mesh::ConstructTerrainMeshParameters, (With<ConstructTerrainMeshResult>, Without<Deleted>)>();
    let landed: Vec<TileHandle> = landed.iter(app.world()).map(|p| p.tile_handle).collect();
    let world = app.world();
    let tc = world.resource::<TileCacheManager>();
    for handle in landed {
        if tc.rendered_tile_caches.get(&handle).is_some_and(|cache| {
            world
                .get::<RemeshPending>(cache.rendered_tile_entity)
                .is_none()
        }) {
            out.insert(Reach::ConstructLandedUnflagged);
        }
    }
    for &(handle, task) in &tc.failed_mesh_tasks {
        let waits = tc.rendered_tile_caches.get(&handle).is_some_and(|cache| {
            let e = cache.rendered_tile_entity;
            let rendered_tile = world.get::<RenderedTile>(e).unwrap();
            cache.mesh_entity.is_none()
                && world.get::<RemeshPending>(e).is_none()
                && (rendered_tile.terrain_mesh_upsampler == Some(task)
                    || rendered_tile.terrain_mesh_constructor == Some(task))
        });
        if waits && world.get_entity(task).is_err() {
            out.insert(Reach::FailedTaskAwaitsItsTile);
        }
    }
}

fn check_invariants(app: &mut App) -> Result<(), TestCaseError> {
    let tc = app.world().resource::<TileCacheManager>();
    for handle in tc.retained.keys() {
        prop_assert!(
            tc.rendered_tile_caches
                .get(handle)
                .is_some_and(|c| c.mesh_entity.is_some()),
            "poolHoldsDrawnTiles: tile {handle} is pooled without a mesh"
        );
    }
    let cached: BTreeMap<TileHandle, Entity> = tc
        .rendered_tile_caches
        .iter()
        .map(|(h, c)| (*h, c.rendered_tile_entity))
        .collect();
    let mut q = app.world_mut().query::<(Entity, &RenderedTile)>();
    for (e, rendered_tile) in q.iter(app.world()) {
        prop_assert_eq!(
            cached.get(&rendered_tile.tile_handle),
            Some(&e),
            "renderedTilesAreCached: a rendered tile its cache does not name"
        );
    }
    Ok(())
}

fn run(case: &Case, reach: &mut BTreeSet<Reach>) -> Result<(), TestCaseError> {
    let mut visits = new_app(case, false);
    let mut every = new_app(case, true);
    let mut failed = BTreeSet::new();
    let mut before = snapshot(&visits);
    for (step, action) in case.actions.iter().enumerate() {
        apply(&mut visits, case, action);
        apply(&mut every, case, action);
        if let Action::Fail(_) | Action::FailThenStill(_) = action {
            let platform = visits.world().resource::<Platform>();
            failed.extend(platform.answered.iter().copied());
        }
        let after = snapshot(&visits);
        prop_assert_eq!(
            &after,
            &snapshot(&every),
            "sameAsExaminingEveryWaitingTile: after step {} ({:?})",
            step,
            action
        );
        check_invariants(&mut visits)?;
        let mut liveness = visits.world_mut().resource_mut::<Liveness>();
        let stuck = std::mem::take(&mut liveness.stuck);
        if liveness.still_frames_after_a_failure > 0 {
            reach.insert(Reach::FailureHandledInAStillFrame);
        }
        prop_assert!(
            stuck.is_empty(),
            "failureHandledWithinAFrame: after step {} ({:?}), still waiting a frame later on torn-down tasks (tile, task): {:?}",
            step,
            action,
            stuck
        );
        reached(&before, &after, &failed, reach);
        reached_in(&mut visits, reach);
        before = after;
    }
    Ok(())
}

/// The minimum number of cases that must reach each state.
const MIN_CASES: usize = 3;
/// The case count of the PR runs; a deep run sets `PROPTEST_CASES`.
const PR_CASES: u32 = 128;
/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`.
const PR_SEED: u64 = 0x7472_616e_7366_6572;

/// Examining only the visits leaves the same world as examining every tile
/// waiting for a mesh, the pool holds only drawn tiles, and every state the
/// module doc lists is reached.
#[test]
fn transfer_visits_leave_the_same_world_as_examining_every_waiting_tile() {
    let mut config = Config {
        source_file: Some(file!()),
        ..Config::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = PR_CASES;
    }
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    let reach_counts = std::sync::Mutex::new(BTreeMap::<Reach, usize>::new());
    let cases_run = std::sync::atomic::AtomicUsize::new(0);
    let mut runner = TestRunner::new(config);
    let result = runner.run(&case(), |case| {
        cases_run.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut reach = BTreeSet::new();
        let result = run(&case, &mut reach);
        let mut counts = reach_counts.lock().unwrap();
        for r in reach {
            *counts.entry(r).or_default() += 1;
        }
        result
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    let counts = reach_counts.into_inner().unwrap();
    println!(
        "transfer visits: {} cases, reached (cases): {counts:?}",
        cases_run.into_inner()
    );
    for r in [
        Reach::BuiltByUpsample,
        Reach::BuiltByConstruct,
        Reach::FailedTaskOfAWaitingTileDropped,
        Reach::FailedTaskAwaitsItsTile,
        Reach::ConstructLandedUnflagged,
        Reach::RemeshStarted,
        Reach::DestroyedWithoutMesh,
        Reach::Pooled,
        Reach::FailureHandledInAStillFrame,
    ] {
        let n = counts.get(&r).copied().unwrap_or(0);
        assert!(
            n >= MIN_CASES,
            "{r:?} reached by {n} cases, fewer than {MIN_CASES}"
        );
    }
}
