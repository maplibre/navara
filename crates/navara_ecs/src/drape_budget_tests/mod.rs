//! State exploration of the drapes of terrain tiles the last rendered frame
//! did not draw: the engine keeps them out of the budget's usage
//! (`UndrawnGpuCost`) and frees them, oldest first, while
//! `usage + undrawn` exceeds the budget (`free_undrawn_drapes`).
//!
//! Two apps take the same steps: one with the frontend that keeps an undrawn
//! drape until the engine frees it, one with a frontend that frees every
//! undrawn drape right after the render, as the frontend did before. Both run
//! the real `App` schedule, so every pipeline's `clear_caches` and
//! `enforce_memory_budget`, `sync_retained_bytes`, the load and prefetch
//! gates, the SSE pressure and the free system run as in production, over the
//! globe without a terrain layer (flat meshes, built in the engine).
//!
//! Mocked edge: the frontend ([`frontend`]), which draws a subset of the
//! shown meshes per rendered frame (the frustum culling, chosen by the step),
//! holds an atlas per handle shared by the meshes holding it, settles mesh
//! inits at once or only at [`Step::Settle`] (a removed mesh waiting for its
//! init keeps the atlas while a new mesh takes the handle), and reports after
//! each render. A frame renders when either app's update carried events or
//! the step asks for it, in both apps.
//!
//! # Rules
//!
//! Each failure message starts with the rule it breaks, named as in the
//! plan-time model (`drape_budget.qnt`):
//!
//! - `decisionsMatchToday`, after every frame: the two apps have the same
//!   usage, resident usage (`hard_usage`), eviction count, SSE multiplier,
//!   load and prefetch gates, live and pooled tiles and shown meshes.
//! - `undrawnWithinBudget`, after every update: without a budget no undrawn
//!   drape is left; with one, `undrawn <= max(0, budget - usage)`.
//! - `ledgerMirrorsFrontend`, after every render: per live tile, the engine's
//!   drape term is what the registered mesh holds, counted in `TileCost`
//!   when the frame drew it and in `UndrawnGpuCost` otherwise; the ledger's
//!   undrawn term is the sum of every `UndrawnGpuCost`.
//! - `noEvictOfDrawn`: the engine never frees the drape of a mesh the latest
//!   render drew.
//! - `sharedAtlasRetryBounded`: a drape the frontend cannot free (another
//!   mesh holds the atlas) is freed again at most [`MAX_RETRIES`] times in a
//!   row.
//! - `freesOldestFirst`, after every update: the handles freed are those
//!   [`expectation::freed`] computes from what the frontend reported, the
//!   tiles shown before and after the update, the tiles' distances and the
//!   usage.
//!
//! The exploration fails when fewer than [`MIN_CASES_PER_STATE`] of its
//! cases reach one of the [`REACH`] states, and prints the count per state.
//!
//! Deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_ecs drape_budget_tests`.
//!
//! Not reached here: an in-place re-mesh (the flat globe builds no DEM
//! meshes); `transfer_mesh_keeps_an_undrawn_drape_out_of_the_swapped_cost`
//! covers it. Nor a system that writes usage in `PostUpdate`: the scene has
//! no MVT layer (so no attribute tables to sync), no DEM, hillshade or 3D
//! Tiles fetch, and raster fragments take no reservation, so
//! `undrawnWithinBudget` holds here wherever the free runs in `PostUpdate`;
//! `app.rs`'s `undrawn_drapes_are_freed_after_every_postupdate_writer_of_usage`
//! pins that order.
//!
//! # Faults seen caught
//!
//! Each planted by hand and run at the PR seed; where an earlier rule would
//! see the fault first, the rules before the one named were switched off.
//!
//! | Fault | Caught by |
//! | --- | --- |
//! | `TerrainCosts` keeps an undrawn drape in `TileCost` | `ledgerMirrorsFrontend` |
//! | `free_undrawn_drapes` frees nothing under a budget | `undrawnWithinBudget` |
//! | `free_undrawn_drapes` leaves the freed tile's drape term | `ledgerMirrorsFrontend` |
//! | Newest undrawn first | `freesOldestFirst` |
//! | Nearer first among tiles undrawn as long | `freesOldestFirst` |
//! | A mesh the update showed again keeps its place in the oldest-first order | `freesOldestFirst` |
//! | `delete_terrain_mesh` leaves `UndrawnGpuCost` on the `Deleted` mesh | `undrawnWithinBudget` |
//! | `report_terrain_drapes` takes every tile as undrawn | `ledgerMirrorsFrontend`; `freesOldestFirst`; `noEvictOfDrawn` |
//! | `MemoryLedger::usage` counts the undrawn bytes | `decisionsMatchToday` |
//! | The frontend never tears a removed mesh down (mock) | `sharedAtlasRetryBounded` |

mod expectation;
mod frontend;

use std::collections::BTreeSet;
use std::io::Write;

use navara_component::{Deleted, OrderByDistance};
use navara_event_store::EventStore;
use navara_memory::{MemoryLedger, SsePressure, TileCost, UndrawnGpuCost};
use navara_mesh::Mesh;
use navara_tile::tile::tile_cache_manager::TileCacheManager;
use navara_tile_component::{TerrainTileGpuCost, TileHandle};
use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngSeed, TestCaseError, TestRunner};

use frontend::{ATLAS, FrameOutcome, Frontend};

const PR_SEED: u64 = 20_261_217;
const PR_CASES: u32 = 64;
const MAX_STEPS: usize = 24;
/// Of every [`PR_CASES`] cases, how many must reach each [`REACH`] state.
const MIN_CASES_PER_STATE: usize = 3;
/// Removed meshes wait for their init at most this many frames.
const MAX_PENDING_FRAMES: u32 = 4;
const MAX_RETRIES: u32 = MAX_PENDING_FRAMES + 2;

/// Camera poses over the globe: lng, lat, height, heading, pitch.
const POSES: [[f64; 5]; 4] = [
    [138.6, 35.4, 40_000., 0., -35.],
    [139.4, 35.6, 40_000., 120., -35.],
    [138.9, 35.2, 12_000., 240., -25.],
    [138.6, 35.4, 300_000., 60., -60.],
];

const REACH: [&str; 10] = [
    "undrawn kept across an update",
    "undrawn freed under a budget",
    "undrawn freed without a budget",
    "drawn again with a kept drape",
    "freed while another mesh held the atlas",
    "pooled with an undrawn drape",
    "destroyed with an undrawn drape",
    "load gate closed",
    "tiles evicted",
    "frees with a tile the update showed again",
];
const KEPT: usize = 0;
const FREED_BUDGET: usize = 1;
const FREED_NO_BUDGET: usize = 2;
const REDRAWN: usize = 3;
const SHARED: usize = 4;
const POOLED: usize = 5;
const DESTROYED: usize = 6;
const GATE: usize = 7;
const EVICTED: usize = 8;
const SHOWN_AGAIN: usize = 9;

#[derive(Clone, Copy, Debug)]
enum Step {
    /// The camera moves to the pose, and a frame runs.
    Look(usize),
    /// A frame; meshes whose handle hashes below `cull` (of 4) are culled.
    Frame { cull: u8 },
    /// A frame that renders only when an update carried events.
    Idle,
    /// No budget, an unbounded one, or the current usage plus `k` atlases.
    Budget(Option<u8>),
    /// Draped layers per tile.
    Layers(u8),
    /// Mesh inits from now on settle at once or only at [`Step::Settle`].
    SlowInit(bool),
    /// The pending mesh inits settle.
    Settle,
    /// A macro for deep states: six frames at the current pose.
    Load { cull: u8 },
    /// An ellipsoid terrain layer is added, or deleted: either resets every
    /// terrain tile, whose meshes are built again in the same update.
    ToggleTerrain,
    /// A macro for a deep state: with mesh inits pending, the terrain tiles
    /// are reset twice, so a mesh waiting for its init still holds the
    /// handle's atlas (allocated by the meshes before it) when the engine
    /// frees the drape of the mesh that replaced it.
    ResetWhilePending,
}

fn generate_step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => (0..POSES.len()).prop_map(Step::Look),
        4 => (0..4u8).prop_map(|cull| Step::Frame { cull }),
        1 => Just(Step::Idle),
        2 => prop_oneof![Just(None), (0..8u8).prop_map(Some)].prop_map(Step::Budget),
        1 => (0..3u8).prop_map(Step::Layers),
        1 => any::<bool>().prop_map(Step::SlowInit),
        1 => Just(Step::Settle),
        2 => (0..4u8).prop_map(|cull| Step::Load { cull }),
        1 => Just(Step::ToggleTerrain),
        1 => Just(Step::ResetWhilePending),
    ]
}

fn culled(cull: u8) -> impl Fn(TileHandle) -> bool {
    move |handle| (handle.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 61) % 4 < u64::from(cull)
}

struct Side {
    app: crate::App,
    frontend: Frontend,
}

struct Explorer {
    sides: [Side; 2],
    terrain: bool,
    time: f64,
    budget: Option<u64>,
    pending_frames: u32,
    reach: [bool; REACH.len()],
}

fn ledger(app: &crate::App) -> &MemoryLedger {
    app.app.world().resource::<MemoryLedger>()
}

fn usage(app: &crate::App) -> u64 {
    let world = app.app.world();
    let cpu = world
        .resource::<navara_buffer_store::BufferStore>()
        .total_bytes() as u64;
    world.resource::<MemoryLedger>().usage(cpu)
}

/// The live terrain meshes: handle → mesh entity.
fn live_meshes(app: &crate::App) -> Vec<(TileHandle, bevy_ecs::entity::Entity)> {
    let tc = app.app.world().resource::<TileCacheManager>();
    let mut live: Vec<_> = tc
        .rendered_tile_caches
        .iter()
        .filter_map(|(handle, cache)| Some((*handle, cache.mesh_entity?)))
        .collect();
    live.sort();
    live
}

impl Explorer {
    fn new() -> Self {
        let side = |free_at_once| {
            let mut app = crate::App::new();
            app.resize(1280., 720., 1.);
            // A raster layer, so the globe has tiles to draw: its textures
            // are never answered, and a tile draws flat without them.
            app.add_source(
                "r",
                navara_source::Source::RasterTile(navara_source::RasterTileSource {
                    source_id: "r".into(),
                    url: "https://example.com/{z}/{x}/{y}.png".into(),
                    tms: false,
                    min_zoom: 0,
                    max_zoom: 18,
                    overscaled_max_zoom: 18,
                }),
            );
            app.add_layer(
                "base",
                navara_layer::LayerDescription::Tiles(Box::new(navara_layer::TilesLayer {
                    layer_id: "base".into(),
                    source_id: Some("r".into()),
                    appearance: Some(navara_material::Appearance::TerrainTile(Default::default())),
                    elevation_heatmap_config: None,
                    hillshade_config: None,
                })),
            );
            app.link_layer_source("base", "r");
            app.update(0.);
            Side {
                app,
                frontend: Frontend::new(free_at_once),
            }
        };
        let mut explorer = Self {
            sides: [side(false), side(true)],
            terrain: false,
            time: 0.,
            budget: None,
            pending_frames: 0,
            reach: [false; REACH.len()],
        };
        explorer.look(0);
        explorer
    }

    fn look(&mut self, pose: usize) {
        let [lng, lat, height, heading, pitch] = POSES[pose];
        for side in &mut self.sides {
            side.app.change_camera(
                Some(vec![lng, lat, height]),
                Some(pitch),
                Some(heading),
                Some(0.),
                None,
            );
        }
    }

    fn apply(&mut self, step: Step) -> Result<(), String> {
        match step {
            Step::Look(pose) => {
                self.look(pose);
                self.frame(Some(0))
            }
            Step::Frame { cull } => self.frame(Some(cull)),
            Step::Idle => self.frame(None),
            Step::Budget(k) => {
                let budget = k.map(|k| match k {
                    7 => u64::MAX / 4,
                    k => usage(&self.sides[0].app) + u64::from(k) * ATLAS,
                });
                self.budget = budget;
                for side in &mut self.sides {
                    side.app.set_cache_bytes(budget.map(|b| b as f64));
                }
                Ok(())
            }
            Step::Layers(n) => {
                for side in &mut self.sides {
                    side.frontend.layers = u64::from(n);
                }
                Ok(())
            }
            Step::SlowInit(slow) => {
                for side in &mut self.sides {
                    side.frontend.slow_init = slow;
                }
                Ok(())
            }
            Step::Settle => {
                self.settle();
                Ok(())
            }
            Step::Load { cull } => {
                for _ in 0..6 {
                    self.frame(Some(cull))?;
                }
                Ok(())
            }
            Step::ToggleTerrain => {
                self.toggle_terrain();
                self.frame(Some(0))
            }
            Step::ResetWhilePending => {
                self.frame(Some(0))?;
                for side in &mut self.sides {
                    side.frontend.slow_init = true;
                }
                self.toggle_terrain();
                self.frame(Some(0))?;
                self.toggle_terrain();
                self.frame(Some(0))?;
                self.frame(Some(0))
            }
        }
    }

    fn toggle_terrain(&mut self) {
        self.terrain = !self.terrain;
        for side in &mut self.sides {
            if self.terrain {
                side.app.add_layer(
                    "terrain",
                    navara_layer::LayerDescription::Terrain(Box::new(navara_layer::TerrainLayer {
                        layer_id: "terrain".into(),
                        source_id: None,
                        terrain_type: navara_layer::TerrainDataType::Ellipsoid,
                        appearance: None,
                    })),
                );
            } else {
                side.app.delete_layer("terrain");
            }
        }
    }

    fn settle(&mut self) {
        for side in &mut self.sides {
            let Side { app, frontend } = side;
            frontend.settle(app);
        }
        self.pending_frames = 0;
    }

    /// One frame in both apps: the update, the frontend's handlers, and the
    /// render when an update carried events or `cull` asks for one.
    fn frame(&mut self, cull: Option<u8>) -> Result<(), String> {
        if self.sides.iter().any(|s| s.frontend.slow_init) {
            self.pending_frames += 1;
            if self.pending_frames > MAX_PENDING_FRAMES {
                self.settle();
            }
        }
        self.time += 16.;
        // What the design app's frontend reported undrawn, and whether each
        // mesh was shown before this update.
        let undrawn_before: Vec<_> = {
            let side = &self.sides[0];
            let world = side.app.app.world();
            side.frontend
                .reported_undrawn()
                .into_iter()
                .map(|(handle, since, bytes)| {
                    let shown = side
                        .frontend
                        .registered(handle)
                        .and_then(|e| world.get::<Mesh>(e))
                        .is_some_and(|m| m.active);
                    (handle, since, bytes, shown)
                })
                .collect()
        };
        let mut any_events = false;
        for side in &mut self.sides {
            side.app.update(self.time);
            any_events |= side.app.read_events().is_some();
        }
        self.check_update(&undrawn_before)?;

        let mut outcomes = [FrameOutcome::default(), FrameOutcome::default()];
        for (side, out) in self.sides.iter_mut().zip(&mut outcomes) {
            let Side { app, frontend } = side;
            frontend.handle_events(app, out);
        }
        if any_events || cull.is_some() {
            let cull = culled(cull.unwrap_or(0));
            for (side, out) in self.sides.iter_mut().zip(&mut outcomes) {
                let Side { app, frontend } = side;
                frontend.render(app, &cull, out);
            }
        }
        self.check_frame(&outcomes)?;
        self.check_decisions()
    }

    fn check_update(
        &mut self,
        undrawn_before: &[(TileHandle, usize, u64, bool)],
    ) -> Result<(), String> {
        for (name, side) in ["kept", "free-at-once"].iter().zip(&self.sides) {
            let app = &side.app;
            let undrawn = ledger(app).undrawn_gpu_bytes;
            let usage = usage(app);
            let fits = match self.budget {
                None => undrawn == 0,
                Some(budget) => undrawn <= budget.saturating_sub(usage),
            };
            if !fits {
                return Err(format!(
                    "undrawnWithinBudget ({name}): undrawn {undrawn} with usage {usage} and budget {:?}",
                    self.budget
                ));
            }
        }

        // The design app only: what it freed, against the rule.
        let app = &self.sides[0].app;
        let world = app.app.world();
        let freed = world.resource::<EventStore>().terrain_drape_evicted.clone();
        let tc = world.resource::<TileCacheManager>();
        let candidates: Vec<expectation::Undrawn> = undrawn_before
            .iter()
            .filter_map(|&(handle, since, bytes, shown_before)| {
                let cache = tc.rendered_tile_caches.get(&handle)?;
                let mesh = cache.mesh_entity?;
                if world.get::<Deleted>(mesh).is_some()
                    || Some(mesh) != self.sides[0].frontend.registered(handle)
                {
                    return None;
                }
                let distance = world
                    .get::<OrderByDistance>(cache.rendered_tile_entity)
                    .map_or(0., |o| o.distance);
                let shown = world.get::<Mesh>(mesh).is_some_and(|m| m.active);
                Some(expectation::Undrawn {
                    handle,
                    shown_again: shown && !shown_before,
                    since,
                    distance,
                    bytes,
                })
            })
            .collect();
        let destroyed = undrawn_before.len() > candidates.len();
        let shown_again = candidates.iter().any(|c| c.shown_again);
        let expected = expectation::freed(candidates, usage(app), self.budget);
        if freed != expected {
            return Err(format!(
                "freesOldestFirst: freed {freed:?}, the rule frees {expected:?} (usage {}, budget {:?})",
                usage(app),
                self.budget
            ));
        }
        self.reach[DESTROYED] |= destroyed;
        self.reach[SHOWN_AGAIN] |= shown_again && !freed.is_empty();
        if !freed.is_empty() {
            self.reach[if self.budget.is_some() {
                FREED_BUDGET
            } else {
                FREED_NO_BUDGET
            }] = true;
        }
        let undrawn = ledger(app).undrawn_gpu_bytes;
        self.reach[KEPT] |= self.budget.is_some() && undrawn > 0;
        self.reach[GATE] |= world.resource::<SsePressure>().load_gate_closed;
        self.reach[EVICTED] |= ledger(app).evicted_count > 0;
        let pooled_undrawn = tc.retained.keys().any(|handle| {
            tc.rendered_tile_caches
                .get(handle)
                .and_then(|c| c.mesh_entity)
                .is_some_and(|e| world.get::<UndrawnGpuCost>(e).is_some())
        });
        self.reach[POOLED] |= pooled_undrawn;
        Ok(())
    }

    fn check_frame(&mut self, outcomes: &[FrameOutcome; 2]) -> Result<(), String> {
        for ((name, side), out) in ["kept", "free-at-once"]
            .iter()
            .zip(&mut self.sides)
            .zip(outcomes)
        {
            if !out.evicted_drawn.is_empty() {
                return Err(format!(
                    "noEvictOfDrawn ({name}): freed {:?}, drawn by the latest render",
                    out.evicted_drawn
                ));
            }
            if let Some((handle, n)) = out.held_after_evict.iter().find(|(_, n)| *n > MAX_RETRIES) {
                return Err(format!(
                    "sharedAtlasRetryBounded ({name}): {handle} freed {n} times in a row"
                ));
            }
            if out.rendered {
                mirrors(&mut side.app, &side.frontend)
                    .map_err(|e| format!("ledgerMirrorsFrontend ({name}): {e}"))?;
            }
        }
        self.reach[REDRAWN] |= outcomes[0].redrawn_retained;
        self.reach[SHARED] |= !outcomes[0].held_after_evict.is_empty();
        Ok(())
    }

    fn check_decisions(&self) -> Result<(), String> {
        let decisions = |app: &crate::App| {
            let world = app.app.world();
            let ledger = ledger(app);
            let cpu = world
                .resource::<navara_buffer_store::BufferStore>()
                .total_bytes() as u64;
            let pressure = world.resource::<SsePressure>();
            let tc = world.resource::<TileCacheManager>();
            let pooled: BTreeSet<TileHandle> = tc.retained.keys().copied().collect();
            let shown: BTreeSet<TileHandle> = live_meshes(app)
                .into_iter()
                .filter(|(_, e)| world.get::<Mesh>(*e).is_some_and(|m| m.active))
                .map(|(h, _)| h)
                .collect();
            format!(
                "usage {} hard {} evicted {} sse {} gate {} prefetch {} live {:?} pooled {:?} shown {:?}",
                ledger.usage(cpu),
                ledger.hard_usage(cpu),
                ledger.evicted_count,
                ledger.sse_multiplier,
                pressure.load_gate_closed,
                pressure.prefetch_gate_closed,
                live_meshes(app).iter().map(|(h, _)| *h).collect::<Vec<_>>(),
                pooled,
                shown,
            )
        };
        let (kept, at_once) = (decisions(&self.sides[0].app), decisions(&self.sides[1].app));
        if kept != at_once {
            return Err(format!(
                "decisionsMatchToday: kept {kept}\n free-at-once {at_once}"
            ));
        }
        Ok(())
    }
}

/// `ledgerMirrorsFrontend` on one app after its render.
fn mirrors(app: &mut crate::App, frontend: &Frontend) -> Result<(), String> {
    let world = app.app.world();
    for (handle, mesh) in live_meshes(app) {
        if world.get::<Deleted>(mesh).is_some() {
            continue;
        }
        let Some((bytes, drawn)) = frontend.held(handle) else {
            return Err(format!("{handle}: a live tile without a registered mesh"));
        };
        let gpu = world
            .get::<TerrainTileGpuCost>(mesh)
            .copied()
            .unwrap_or_default();
        let tile = world.get::<TileCost>(mesh).map_or(0, |c| c.gpu_est);
        let undrawn = world.get::<UndrawnGpuCost>(mesh).map(|c| c.bytes);
        let want_undrawn = (bytes > 0 && !drawn).then_some(bytes);
        if gpu.drape != bytes
            || undrawn != want_undrawn
            || tile != gpu.geometry + if drawn { bytes } else { 0 }
        {
            return Err(format!(
                "{handle}: the frontend holds {bytes} (drawn {drawn}), the engine drape {} undrawn {undrawn:?} tile cost {tile} geometry {}",
                gpu.drape, gpu.geometry
            ));
        }
    }
    let world = app.app.world_mut();
    let world_undrawn: u64 = world
        .query::<&UndrawnGpuCost>()
        .iter(world)
        .map(|cost| cost.bytes)
        .sum();
    let ledger_undrawn = ledger(app).undrawn_gpu_bytes;
    if world_undrawn != ledger_undrawn {
        return Err(format!(
            "the ledger's undrawn term {ledger_undrawn} is not the sum {world_undrawn}"
        ));
    }
    Ok(())
}

fn run_case(steps: &[Step]) -> Result<[bool; REACH.len()], String> {
    let mut explorer = Explorer::new();
    let mut trace = vec![];
    for step in steps {
        trace.push(format!("{step:?}"));
        explorer
            .apply(*step)
            .map_err(|e| format!("{e}\nsteps: {}", trace.join(" ")))?;
    }
    Ok(explorer.reach)
}

/// A fixed seed and [`PR_CASES`] cases unless `PROPTEST_RNG_SEED` and
/// `PROPTEST_CASES` say otherwise; failing seeds go to
/// `proptest-regressions/` and are replayed first.
fn exploration_config() -> ProptestConfig {
    let mut config = ProptestConfig {
        source_file: Some(file!()),
        ..ProptestConfig::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = PR_CASES;
    }
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    config
}

fn explore(config: ProptestConfig) -> Result<(), String> {
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let cases_reaching = std::cell::Cell::new([0usize; REACH.len()]);
    let strategy = prop::collection::vec(generate_step(), 1..MAX_STEPS);
    runner
        .run(&strategy, |steps| {
            let reach = run_case(&steps).map_err(TestCaseError::fail)?;
            let mut counts = cases_reaching.get();
            for (count, reached) in counts.iter_mut().zip(reach) {
                *count += usize::from(reached);
            }
            cases_reaching.set(counts);
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    let per_state = check_reached(&cases_reaching.get(), min_cases)?;
    // Written past the test harness's capture so that every run shows it.
    writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
    Ok(())
}

/// The count per [`REACH`] state, as printed; an error when fewer than
/// `min_cases` cases reached a state.
fn check_reached(counts: &[usize], min_cases: usize) -> Result<String, String> {
    let rare: Vec<_> = REACH
        .iter()
        .zip(counts)
        .filter(|(_, count)| **count < min_cases)
        .map(|(name, _)| *name)
        .collect();
    let per_state: String = REACH
        .iter()
        .zip(counts)
        .map(|(name, count)| format!(" {name}={count}"))
        .collect();
    if !rare.is_empty() {
        return Err(format!(
            "fewer than {min_cases} cases reached {rare:?}; cases per state:{per_state}"
        ));
    }
    Ok(per_state)
}

/// Undrawn drapes, kept or freed at once, leave every budget decision as
/// it is; the engine's record follows the frontend's, and the frees follow
/// the rule.
#[test]
fn it_should_keep_undrawn_drapes_within_the_budget_on_any_frame_sequence() {
    if let Err(e) = explore(exploration_config()) {
        panic!("{e}");
    }
}

/// One count below the minimum fails the reachability check, naming the
/// state.
#[test]
fn it_should_fail_when_a_reach_state_falls_below_its_minimum() {
    let at_minimum = [MIN_CASES_PER_STATE; REACH.len()];
    check_reached(&at_minimum, MIN_CASES_PER_STATE).unwrap();
    for (i, name) in REACH.iter().enumerate() {
        let mut counts = at_minimum;
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE).unwrap_err();
        assert!(e.contains(&format!("reached [{name:?}]")), "{e}");
    }
}
