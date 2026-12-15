//! State exploration of the layer lifecycle as JS drives it: random
//! sequences of `addLayer`, `Layer.delete()`, `Layer.update({ source })` and
//! `Source.update()`, some in one JS task and some with 1–3 frames between,
//! run on the real `App` schedule with raster, 3D Tiles and terrain layers. Only
//! `navara_wasm`'s `Core` is mirrored, by the functions named after the
//! method they follow (`crates/navara_wasm/src/lib.rs`); nothing answers a
//! fetch.
//!
//! # What it checks
//!
//! Each failure message starts with the rule it breaks:
//!
//! - After every step, a deleted layer is invisible to JS at once: it has no
//!   stored description and no index (`getLayerIndex`), so an update in the
//!   same task finds no layer.
//! - Once settled (10 frames after the last step), the settled layers match
//!   what JS holds ([`expectation::Layers`]): per layer id ever added, one
//!   layer entity (tagged `LiveLayer` and of its kind) when JS holds the
//!   layer and none otherwise, a stored description naming its source and an
//!   index only then, and a link from that source alone.
//! - Once settled, no reload is left pending.
//! - Once settled, a globe with no terrain layer held is on the default
//!   tiling scheme (`sync_terrain_layer_changes`): the terrain sources use
//!   another one.
//!
//! Not checked: what a layer draws, and its index while its reset tears it
//! down (the store drops the description until the re-add).
//!
//! # Generation
//!
//! Each `addLayer` takes a new id, as `Core::add_layer` does
//! (`generate_id`): the same id is never added twice. A re-point names the
//! other source of the layer's kind; `Core::update_layer` keeps the stored
//! layer type. JS keeps a slot's layer after deleting it, so a delete or a
//! re-point may name a deleted layer. Half the cases start after a layer was
//! drawn and deleted, so layer ids and order indices do not start at zero.
//! A macro step draws a terrain and leaves its reset pending
//! ([`Step::ResetDrawnTerrain`]), a state single steps rarely line up.
//!
//! The exploration fails when fewer than [`MIN_CASES_PER_STATE`] of its
//! cases reach one of the [`REACH`] states, and prints the count per state.
//!
//! Deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_ecs layer_lifecycle_tests`.

mod expectation;

use std::collections::HashSet;
use std::io::Write;

use navara_layer::{
    Cesium3dTilesLayer, LayerDescription, TerrainDataType, TerrainLayer, TilesLayer,
};
use navara_layer_event::{LayerReloadQueue, LiveLayer};
use navara_material::Appearance;
use navara_source::{QuantizedMeshSource, RasterTileSource, Source, Tiles3dSource};
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use expectation::Layers;

const PR_SEED: u64 = 1;
const PR_CASES: u32 = 128;
const MAX_STEPS: usize = 32;
const SETTLE_FRAMES: usize = 10;
/// Of every [`PR_CASES`] cases, how many must reach each [`REACH`] state;
/// at least one whatever the number of cases.
const MIN_CASES_PER_STATE: usize = 3;

/// The JS `Layer` objects a case holds at once.
const SLOTS: usize = 2;
/// Two sources per [`Kind`]; a re-point moves a layer to the other source
/// of its pair.
const SOURCES: [&str; 6] = ["r0", "r1", "t0", "t1", "q0", "q1"];

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Raster,
    Tiles3d,
    Terrain,
}

fn kind(source: usize) -> Kind {
    [Kind::Raster, Kind::Tiles3d, Kind::Terrain][source / 2]
}

/// The interesting states a case may reach, by the step that reaches them.
const REACH: [&str; 7] = [
    "re-point in the task of the delete",
    "re-point of a layer deleted in an earlier task",
    "re-point of a live layer",
    "delete with a reset pending",
    "reset in the task of the add",
    "reset of two layers at once",
    "delete of the last terrain, on its scheme, with its reset pending",
];
const RE_POINT_IN_DELETE_TASK: usize = 0;
const RE_POINT_DELETED: usize = 1;
const RE_POINT_LIVE: usize = 2;
const DELETE_DURING_RESET: usize = 3;
const RESET_IN_ADD_TASK: usize = 4;
const RESET_TWO: usize = 5;
const LAST_TERRAIN_DELETE_DURING_RESET: usize = 6;

/// Known bugs, each masked by its exact symptom and reproduced by an
/// ignored test; `NAVARA_UNMASK_KNOWN_BUGS=<Name>,…|all` unmasks them.
#[derive(Clone, Copy, Debug, PartialEq)]
enum KnownBug {
    /// While a layer's reset is pending, the store holds the description
    /// from before it (a re-point's reset leaves the store as it was) or
    /// none (the reset tears the layer down), so a re-point or a source
    /// update of that layer reads a stale source and the layer settles on
    /// another source than JS named last; an appearance update is lost the
    /// same way (not generated here). Masked by not comparing the source
    /// of a layer such a step acted on
    /// (`it_should_keep_the_source_of_a_re_point_during_a_reset`).
    StaleDescriptionDuringReset,
    /// When a terrain layer spawns in the frame that deletes the last
    /// terrain (one added and deleted in that task), the globe keeps the
    /// deleted terrain's tiling scheme: `sync_terrain_layer_changes` skips
    /// the fallback whenever a terrain was added in the frame. Masked by not
    /// checking the scheme when the last task that left no terrain held
    /// started with one held, on its scheme, and added a terrain
    /// (`it_should_fall_back_to_the_default_scheme_when_a_terrain_comes_and_goes_with_the_last`).
    TerrainAddedWithTheLastDelete,
}

impl KnownBug {
    const ALL: [KnownBug; 2] = [
        KnownBug::StaleDescriptionDuringReset,
        KnownBug::TerrainAddedWithTheLastDelete,
    ];

    fn masked_unless_env() -> Vec<KnownBug> {
        let unmasked = std::env::var("NAVARA_UNMASK_KNOWN_BUGS").unwrap_or_default();
        Self::ALL
            .into_iter()
            .filter(|bug| {
                !unmasked
                    .split(',')
                    .any(|name| name == "all" || name == format!("{bug:?}"))
            })
            .collect()
    }
}

#[derive(Clone, Copy, Debug)]
enum Step {
    /// `addLayer` on `source`; `slot` then holds the new layer.
    Add {
        slot: usize,
        source: usize,
    },
    /// `Layer.delete()` on the slot's layer, deleted already or not.
    Delete(usize),
    /// `Layer.update({ source })` on the slot's layer, naming the other
    /// source of its kind.
    RePoint(usize),
    /// `Source.update()` with a new URL.
    UpdateSource(usize),
    Frames(usize),
    /// A macro for a deep state: a terrain on `q0` added to the slot, drawn
    /// (3 frames, so the globe is on its scheme), then `q0` updated, which
    /// leaves the terrain's reset pending.
    ResetDrawnTerrain(usize),
}

fn generate_step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => (0..SLOTS, 0..SOURCES.len()).prop_map(|(slot, source)| Step::Add { slot, source }),
        3 => (0..SLOTS).prop_map(Step::Delete),
        3 => (0..SLOTS).prop_map(Step::RePoint),
        2 => (0..SOURCES.len()).prop_map(Step::UpdateSource),
        3 => (1..=3usize).prop_map(Step::Frames),
        1 => (0..SLOTS).prop_map(Step::ResetDrawnTerrain),
    ]
}

fn source(index: usize, version: u32) -> Source {
    let source_id = SOURCES[index].to_owned();
    match kind(index) {
        Kind::Raster => Source::RasterTile(RasterTileSource {
            url: format!("https://example.com/{source_id}/v{version}/{{z}}/{{x}}/{{y}}.png"),
            source_id,
            tms: false,
            min_zoom: 0,
            max_zoom: 10,
            overscaled_max_zoom: 10,
        }),
        Kind::Tiles3d => Source::Tiles3d(Tiles3dSource {
            url: format!("https://example.com/{source_id}/v{version}/tileset.json"),
            source_id,
            crs: None,
            feature_id_labels: None,
        }),
        Kind::Terrain => Source::QuantizedMesh(QuantizedMeshSource {
            url: format!("https://example.com/{source_id}/v{version}/{{z}}/{{x}}/{{y}}.terrain"),
            source_id,
            tiling_scheme: navara_core::TilingScheme::Geographic { tms: true },
            request_vertex_normals: false,
            request_water_mask: false,
            token: None,
            min_zoom: 0,
            max_zoom: 10,
            overscaled_max_zoom: 10,
        }),
    }
}

fn layer(layer_id: &str, source: usize) -> LayerDescription {
    let source_id = Some(SOURCES[source].to_owned());
    match kind(source) {
        Kind::Raster => LayerDescription::Tiles(Box::new(TilesLayer {
            layer_id: layer_id.to_owned(),
            source_id,
            appearance: Some(Appearance::TerrainTile(Default::default())),
            elevation_heatmap_config: None,
            hillshade_config: None,
        })),
        Kind::Tiles3d => LayerDescription::Cesium3dTiles(Cesium3dTilesLayer {
            layer_id: layer_id.to_owned(),
            source_id,
            appearances: vec![],
            crs: None,
        }),
        Kind::Terrain => LayerDescription::Terrain(Box::new(TerrainLayer {
            layer_id: layer_id.to_owned(),
            source_id,
            terrain_type: TerrainDataType::QuantizedMesh,
            appearance: None,
        })),
    }
}

/// `Core::add_layer` with a source reference.
fn add_layer(app: &mut crate::App, layer_id: &str, source: usize) {
    app.add_layer(layer_id, layer(layer_id, source));
    app.link_layer_source(layer_id, SOURCES[source]);
}

/// `Core::update_layer` with a payload naming `source`.
fn update_layer(app: &mut crate::App, layer_id: &str, source: usize) {
    if app.get_layer_type(layer_id).is_none() {
        return;
    }
    let old_source = app
        .get_layer_description(layer_id)
        .and_then(|d| d.source_id().map(str::to_owned));
    let desc = layer(layer_id, source);
    if old_source.as_deref() != Some(SOURCES[source]) {
        app.unlink_layer_source(layer_id);
        app.link_layer_source(layer_id, SOURCES[source]);
        app.reset_layer(layer_id, desc);
        return;
    }
    app.update_layer(layer_id, desc);
}

/// `Core::update_source`; returns the layers it reset.
fn update_source(app: &mut crate::App, source_index: usize, version: u32) -> Vec<String> {
    let source_id = SOURCES[source_index];
    app.update_source(source_id, source(source_index, version));
    let mut reset = vec![];
    for layer_id in app.layers_for_source(source_id) {
        let Some(desc) = app.get_layer_description(&layer_id) else {
            continue;
        };
        app.reset_layer(&layer_id, desc);
        reset.push(layer_id);
    }
    reset
}

struct Explorer {
    app: crate::App,
    model: Layers,
    /// Per slot, the layer id JS holds and the source it last named for it.
    slots: [Option<(String, usize)>; SLOTS],
    /// Every layer id added, and its kind.
    added: Vec<(String, Kind)>,
    versions: [u32; SOURCES.len()],
    /// Layers added and deleted since the last frame: the current JS task.
    added_in_task: HashSet<String>,
    deleted_in_task: HashSet<String>,
    reach: [bool; REACH.len()],
    masked: Vec<KnownBug>,
    /// Layers whose source is not compared, by
    /// [`KnownBug::StaleDescriptionDuringReset`].
    source_unchecked: HashSet<String>,
    /// Whether JS held a terrain layer when the current task started, and
    /// whether the task added one.
    terrain_in_task: (bool, bool),
    /// The scheme is not checked, by [`KnownBug::TerrainAddedWithTheLastDelete`].
    scheme_unchecked: bool,
}

impl Explorer {
    fn new(masked: Vec<KnownBug>) -> Self {
        let mut app = crate::App::new();
        for (index, source_id) in SOURCES.iter().enumerate() {
            app.add_source(source_id, source(index, 0));
        }
        Self {
            app,
            model: Layers::default(),
            slots: Default::default(),
            added: vec![],
            versions: [0; SOURCES.len()],
            added_in_task: HashSet::new(),
            deleted_in_task: HashSet::new(),
            reach: [false; REACH.len()],
            masked,
            source_unchecked: HashSet::new(),
            terrain_in_task: (false, false),
            scheme_unchecked: false,
        }
    }

    fn apply(&mut self, step: Step) -> Result<(), String> {
        match step {
            Step::Add { slot, source } => {
                let layer_id = format!("layer{}", self.added.len());
                add_layer(&mut self.app, &layer_id, source);
                self.model.add(&layer_id, SOURCES[source]);
                self.added.push((layer_id.clone(), kind(source)));
                self.terrain_in_task.1 |= kind(source) == Kind::Terrain;
                self.added_in_task.insert(layer_id.clone());
                self.slots[slot] = Some((layer_id, source));
            }
            Step::Delete(slot) => {
                if let Some((layer_id, source)) = &self.slots[slot] {
                    let pending = &self.app.app.world().resource::<LayerReloadQueue>().pending;
                    if pending.iter().any(|r| &r.layer_id == layer_id) {
                        self.reach[DELETE_DURING_RESET] = true;
                        let other_terrain_held = self.added.iter().any(|(id, k)| {
                            id != layer_id
                                && *k == Kind::Terrain
                                && self.model.source_of(id).is_some()
                        });
                        let scheme = &self.app.app.world().resource::<navara_globe::Globe>();
                        let on_terrain_scheme =
                            scheme.tiling_scheme != navara_globe::Globe::default().tiling_scheme;
                        if kind(*source) == Kind::Terrain
                            && !other_terrain_held
                            && on_terrain_scheme
                        {
                            self.reach[LAST_TERRAIN_DELETE_DURING_RESET] = true;
                        }
                    }
                    self.app.delete_layer(layer_id);
                    self.model.delete(layer_id);
                    self.deleted_in_task.insert(layer_id.clone());
                }
            }
            Step::RePoint(slot) => {
                if let Some((layer_id, source)) = self.slots[slot].clone() {
                    let reached = if self.deleted_in_task.contains(&layer_id) {
                        RE_POINT_IN_DELETE_TASK
                    } else if self.model.source_of(&layer_id).is_none() {
                        RE_POINT_DELETED
                    } else {
                        RE_POINT_LIVE
                    };
                    self.reach[reached] = true;
                    if reached == RE_POINT_LIVE {
                        self.mask_stale_description(&layer_id);
                    }
                    let source = source ^ 1;
                    update_layer(&mut self.app, &layer_id, source);
                    self.model.re_point(&layer_id, SOURCES[source]);
                    self.slots[slot] = Some((layer_id, source));
                }
            }
            Step::UpdateSource(index) => {
                for layer_id in self.app.layers_for_source(SOURCES[index]) {
                    self.mask_stale_description(&layer_id);
                }
                self.versions[index] += 1;
                let reset = update_source(&mut self.app, index, self.versions[index]);
                if reset.iter().any(|id| self.added_in_task.contains(id)) {
                    self.reach[RESET_IN_ADD_TASK] = true;
                }
                if reset.len() >= 2 {
                    self.reach[RESET_TWO] = true;
                }
            }
            Step::Frames(n) => self.frames(n),
            Step::ResetDrawnTerrain(slot) => {
                let q0 = SOURCES.iter().position(|s| *s == "q0").unwrap();
                for step in [
                    Step::Add { slot, source: q0 },
                    Step::Frames(3),
                    Step::UpdateSource(q0),
                ] {
                    self.apply(step)?;
                }
            }
        }
        self.check_deleted_invisible()
    }

    /// Stops comparing the source of `layer_id` when its pending reset
    /// holds another source than the store ([`KnownBug::StaleDescriptionDuringReset`]).
    fn mask_stale_description(&mut self, layer_id: &str) {
        if !self.masked.contains(&KnownBug::StaleDescriptionDuringReset) {
            return;
        }
        let stored = self
            .app
            .get_layer_description(layer_id)
            .and_then(|d| d.source_id().map(str::to_owned));
        let pending = &self.app.app.world().resource::<LayerReloadQueue>().pending;
        if pending
            .iter()
            .any(|r| r.layer_id == layer_id && r.desc.source_id() != stored.as_deref())
        {
            self.source_unchecked.insert(layer_id.to_owned());
        }
    }

    fn frames(&mut self, n: usize) {
        let terrain_held = self.terrain_held();
        if self.terrain_in_task.0 && !terrain_held {
            let globe = self.app.app.world().resource::<navara_globe::Globe>();
            let on_terrain_scheme =
                globe.tiling_scheme != navara_globe::Globe::default().tiling_scheme;
            self.scheme_unchecked = on_terrain_scheme
                && self.terrain_in_task.1
                && self
                    .masked
                    .contains(&KnownBug::TerrainAddedWithTheLastDelete);
        }
        self.terrain_in_task = (terrain_held, false);
        for _ in 0..n {
            self.app.update(0.);
        }
        self.added_in_task.clear();
        self.deleted_in_task.clear();
    }

    /// Whether JS holds a terrain layer.
    fn terrain_held(&self) -> bool {
        self.added
            .iter()
            .any(|(id, k)| *k == Kind::Terrain && self.model.source_of(id).is_some())
    }

    fn check_deleted_invisible(&self) -> Result<(), String> {
        for (layer_id, _) in &self.added {
            if self.model.source_of(layer_id).is_none()
                && (self.app.get_layer_description(layer_id).is_some()
                    || self.app.get_layer_index(layer_id).is_some())
            {
                return Err(format!(
                    "a deleted layer is invisible to JS at once: {layer_id} has a description or an index"
                ));
            }
        }
        Ok(())
    }

    /// Per layer id: its entities (tagged `LiveLayer`, of its kind), its
    /// stored source, whether it has an index, and the sources linking it.
    fn observe(&mut self, layer_id: &str, kind: Kind) -> Observed {
        let world = self.app.app.world_mut();
        let tagged = world
            .query::<&LiveLayer>()
            .iter(world)
            .filter(|l| l.0 == layer_id)
            .count();
        let of_kind = match kind {
            Kind::Raster => world
                .query::<&TilesLayer>()
                .iter(world)
                .filter(|l| l.layer_id == layer_id)
                .count(),
            Kind::Tiles3d => world
                .query::<&Cesium3dTilesLayer>()
                .iter(world)
                .filter(|l| l.layer_id == layer_id)
                .count(),
            Kind::Terrain => world
                .query::<&TerrainLayer>()
                .iter(world)
                .filter(|l| l.layer_id == layer_id)
                .count(),
        };
        Observed {
            entities: (tagged, of_kind),
            stored_source: self
                .app
                .get_layer_description(layer_id)
                .map(|d| d.source_id().map(str::to_owned)),
            index: self.app.get_layer_index(layer_id).is_some(),
            linked_from: SOURCES
                .iter()
                .filter(|s| self.app.layers_for_source(s).iter().any(|l| l == layer_id))
                .map(|s| s.to_string())
                .collect(),
        }
    }

    fn settle_and_check(&mut self) -> Result<(), String> {
        self.frames(SETTLE_FRAMES);
        let mut wrong = vec![];
        for (layer_id, kind) in self.added.clone() {
            let source = self.model.source_of(&layer_id).map(str::to_owned);
            let held = usize::from(source.is_some());
            let expected = Observed {
                entities: (held, held),
                stored_source: source.clone().map(Some),
                index: source.is_some(),
                linked_from: source.into_iter().collect(),
            };
            let mut observed = self.observe(&layer_id, kind);
            if self.source_unchecked.contains(&layer_id) {
                observed.stored_source.clone_from(&expected.stored_source);
                observed.linked_from.clone_from(&expected.linked_from);
            }
            if observed != expected {
                wrong.push(format!(
                    "{layer_id}: expected {expected:?}, got {observed:?}"
                ));
            }
        }
        if !wrong.is_empty() {
            return Err(format!(
                "the settled layers match what JS holds: {}",
                wrong.join("; ")
            ));
        }
        let pending = &self.app.app.world().resource::<LayerReloadQueue>().pending;
        if !pending.is_empty() {
            return Err(format!("no reload is left pending: {pending:?}"));
        }
        let terrain_held = self.terrain_held();
        let scheme = &self
            .app
            .app
            .world()
            .resource::<navara_globe::Globe>()
            .tiling_scheme;
        let default = navara_globe::Globe::default().tiling_scheme;
        if !terrain_held && !self.scheme_unchecked && *scheme != default {
            return Err(format!(
                "a globe with no terrain falls back to the default scheme: {scheme:?}"
            ));
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq)]
struct Observed {
    entities: (usize, usize),
    stored_source: Option<Option<String>>,
    index: bool,
    linked_from: Vec<String>,
}

/// A layer drawn and deleted before a case's steps.
const WARM_START: [Step; 4] = [
    Step::Add { slot: 0, source: 0 },
    Step::Frames(3),
    Step::Delete(0),
    Step::Frames(3),
];

/// Runs `steps`, after [`WARM_START`] when `warm`, then settles and checks;
/// returns the [`REACH`] states the steps reached.
fn run_case(
    masked: Vec<KnownBug>,
    warm: bool,
    steps: &[Step],
) -> Result<[bool; REACH.len()], String> {
    let mut explorer = Explorer::new(masked);
    let start: &[Step] = if warm { &WARM_START } else { &[] };
    for step in start {
        explorer.apply(*step)?;
    }
    explorer.reach = [false; REACH.len()];
    let mut trace = vec![];
    for step in steps {
        trace.push(format!("{step:?}"));
        explorer
            .apply(*step)
            .map_err(|e| format!("{e}; warm: {warm}, steps: {}", trace.join(" ")))?;
    }
    explorer.settle_and_check().map_err(|e| {
        format!(
            "after settling: {e}; warm: {warm}, steps: {}",
            trace.join(" ")
        )
    })?;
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
    let strategy = (
        any::<bool>(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    runner
        .run(&strategy, |(warm, steps)| {
            let reach = run_case(KnownBug::masked_unless_env(), warm, &steps)
                .map_err(TestCaseError::fail)?;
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

/// Layers added, deleted, re-pointed and reset through their source in any
/// order end as JS holds them, and a deleted one is gone at once.
#[test]
fn it_should_keep_the_layers_js_holds_on_any_call_sequence() {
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

/// A layer re-pointed from `t1` to `t0` and back in one JS task ends on
/// `t1`, the source JS named last.
#[test]
#[ignore = "bug: a re-point, source update or appearance update of a layer whose reset is pending reads the stale description and is lost (KnownBug::StaleDescriptionDuringReset)"]
fn it_should_keep_the_source_of_a_re_point_during_a_reset() {
    use Step::*;
    let back = [Add { slot: 0, source: 3 }, RePoint(0), RePoint(0)];
    let then_update = [Add { slot: 0, source: 3 }, RePoint(0), UpdateSource(2)];
    let wrong: Vec<_> = [&back[..], &then_update[..]]
        .into_iter()
        .filter_map(|steps| run_case(vec![], false, steps).err())
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// A drawn terrain deleted in the task that adds and deletes another
/// terrain leaves the globe on the default tiling scheme.
#[test]
#[ignore = "bug: a terrain added in the frame that deletes the last terrain keeps the deleted terrain's tiling scheme (KnownBug::TerrainAddedWithTheLastDelete)"]
fn it_should_fall_back_to_the_default_scheme_when_a_terrain_comes_and_goes_with_the_last() {
    use Step::*;
    let steps = [
        Add { slot: 0, source: 4 },
        Frames(3),
        Delete(0),
        Add { slot: 1, source: 4 },
        Delete(1),
    ];
    run_case(vec![], false, &steps).unwrap();
}
