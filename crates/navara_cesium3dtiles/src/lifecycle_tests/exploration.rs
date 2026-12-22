//! The randomized exploration: random step sequences from a fixed seed,
//! every-frame and settled invariants, and the reachability check.

use std::collections::BTreeSet;
use std::fs::File;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use proptest::prelude::*;
use proptest::sample::select;
use proptest::test_runner::{RngSeed, TestRunner};
use serde_json::{Value, json};

use super::expectation::{INITIAL_SPOT, Outside};
use super::explorer::{BUDGETS, Explorer, Reach};
use super::known_bugs::KnownBugs;
use super::scene::{LARGER_ERRORS, SMALLER_ERRORS, Scene, TWO_CONTENTS, Volume, tileset};
use super::steps::{Step, apply_step, generate_last_b3dm_steps, generate_step};

/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`. Under it
/// the explorations find each known bug when that bug alone is unmasked,
/// but two (mod.rs, "Not caught at the PR seed").
const PR_SEED: u64 = 4;
const PR_CASES: u32 = 128;
const MAX_STEPS: usize = 48;
/// Of every [`PR_CASES`] cases, how many must reach each [`Reach`] state;
/// at least one whatever the number of cases.
/// A state reached by only a few cases of the PR seed is missed by some
/// random seeds of a deep run.
pub(super) const MIN_CASES_PER_STATE: usize = 3;

thread_local! {
    /// Set while [`explore`] runs its cases: only they are traced, not the
    /// known-bug reproductions, which break a rule by design.
    static EXPLORING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// The JSONL file `NAVARA_EXPLORATION_TRACE` names, truncated once per test
/// process; `None` when the variable is unset.
fn trace_file() -> Option<&'static Mutex<File>> {
    static FILE: OnceLock<Option<Mutex<File>>> = OnceLock::new();
    FILE.get_or_init(|| {
        let path = std::env::var_os("NAVARA_EXPLORATION_TRACE")?;
        Some(Mutex::new(
            File::create(path).expect("NAVARA_EXPLORATION_TRACE"),
        ))
    })
    .as_ref()
}

/// The steps of one case as JSONL lines `{"case","from","step","args","to"}`
/// over [`Explorer::snapshot`], with `"broken"` naming the rule a failing
/// step breaks. Written to the trace file when dropped.
struct CaseTrace {
    case: usize,
    lines: String,
    before: Value,
}

impl CaseTrace {
    fn start(explorer: &Explorer) -> Option<Self> {
        static NEXT_CASE: AtomicUsize = AtomicUsize::new(0);
        if !EXPLORING.get() {
            return None;
        }
        trace_file()?;
        Some(Self {
            case: NEXT_CASE.fetch_add(1, Ordering::Relaxed),
            lines: String::new(),
            before: explorer.snapshot(),
        })
    }

    fn step(&mut self, explorer: &Explorer, step: &str, error: Option<&String>) {
        let after = explorer.snapshot();
        let (name, args) = match step.split_once('(') {
            Some((name, args)) => (name, Some(args.trim_end_matches(')'))),
            None => (step, None),
        };
        let mut line = json!({
            "case": self.case,
            "from": std::mem::replace(&mut self.before, after.clone()),
            "step": name,
            "to": after,
        });
        if let Some(args) = args {
            line["args"] = json!(args);
        }
        if let Some(e) = error {
            line["broken"] = json!([e.split_once(':').map_or(e.as_str(), |(rule, _)| rule)]);
        }
        self.lines.push_str(&line.to_string());
        self.lines.push('\n');
    }
}

impl Drop for CaseTrace {
    fn drop(&mut self) {
        let mut file = trace_file().unwrap().lock().unwrap();
        file.write_all(self.lines.as_bytes()).unwrap();
    }
}

/// What happened in the app before a case's steps: a reused app reaches
/// states a fresh one does not (entity ids and handles that do not start at
/// zero, a pool already holding tiles, another layer drawn).
#[derive(Clone, Copy, Debug)]
pub(super) enum Start {
    Cold,
    /// A layer was drawn and deleted.
    AfterDeletedLayer,
    /// A layer is drawn in slot 1.
    BesideDrawnLayer,
    /// A layer in slot 1 drew close up and zoomed out, which pools its
    /// finer tiles under a budget.
    BesideZoomedOutLayer,
}

impl Start {
    fn steps(self) -> &'static [Step] {
        use Step::*;
        match self {
            Start::Cold => &[],
            Start::AfterDeletedLayer => &[AddLayer(1), Load, DeleteLayer(1), Load],
            Start::BesideDrawnLayer => &[AddLayer(1), Load],
            Start::BesideZoomedOutLayer => &[AddLayer(1), Look(2), Load, Look(1), Load],
        }
    }
}

fn generate_start() -> impl Strategy<Value = Start> {
    prop_oneof![
        Just(Start::Cold),
        Just(Start::AfterDeletedLayer),
        Just(Start::BesideDrawnLayer),
        Just(Start::BesideZoomedOutLayer),
    ]
}

/// Which tile of a case's tileset has no content.
#[derive(Clone, Copy)]
enum Empties {
    /// None: the cases of the PR seed stay those [`Just`] draws nothing for.
    None,
    /// One of the tiles but the nested tileset's, whose content is what
    /// makes it nested.
    One,
    /// Levels of the implicit tree without content between `c1` and a
    /// child subtree, so that the tiles without content above a placeholder
    /// are gone through after the placeholder was.
    ImplicitLevels,
}

impl Empties {
    fn strategy(self) -> BoxedStrategy<&'static [&'static str]> {
        match self {
            Self::None => return Just(&[][..]).boxed(),
            Self::ImplicitLevels => {
                const LEVELS: &[&[&str]] = &[
                    &["i000"],
                    &["i000", "i100"],
                    &["i000", "i101"],
                    &["i000", "i100", "i101"],
                ];
                return select(LEVELS).boxed();
            }
            Self::One => {}
        }
        let spec = tileset(Scene::spheres(false));
        let names: Vec<_> = spec
            .names()
            .into_iter()
            .filter(|name| spec.find(name).is_some_and(|tile| !tile.nested))
            .collect();
        // One slice per name, made once per exploration.
        let singles: &'static [[&'static str; 1]] =
            Vec::leak(names.iter().map(|name| [*name]).collect());
        select((0..singles.len()).collect::<Vec<_>>())
            .prop_map(move |i| &singles[i][..])
            .boxed()
    }
}

/// Runs `start`'s and then `steps` under `BUDGETS[budget]`, then settles and
/// checks the drawn tiles against the expectation.
pub(super) fn run_case(
    scene: Scene,
    budget: usize,
    masked: KnownBugs,
    start: Start,
    steps: &[Step],
) -> Result<Reach, String> {
    let mut explorer = Explorer::new(scene, budget, masked);
    let mut outside = Outside::new(scene);
    let mut case_trace = CaseTrace::start(&explorer);
    let mut trace = vec![];
    if !start.steps().is_empty() {
        trace.push(format!("{start:?}:"));
    }
    let prelude = start.steps().len();
    for (i, step) in start.steps().iter().chain(steps).enumerate() {
        if i == prelude {
            explorer.begin_steps();
        }
        let resolved = apply_step(&mut explorer, &mut outside, *step);
        trace.push(format!("{:?}", resolved.as_ref().unwrap_or(step)));
        if let Some(t) = &mut case_trace {
            t.step(&explorer, trace.last().unwrap(), resolved.as_ref().err());
        }
        if let Err(e) = resolved {
            return Err(format!("{e}; steps: {}", trace.join(" ")));
        }
    }
    let mut reach = explorer.reach();
    let settled = explorer.settle_and_check(&mut outside);
    if let Some(t) = &mut case_trace {
        t.step(&explorer, "Settle", settled.as_ref().err());
    }
    settled.map_err(|e| format!("after settling: {e}; steps: {}", trace.join(" ")))?;
    reach.add_settled(explorer.reach());
    Ok(reach)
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

/// Runs the exploration under `config` on the test tilesets `empty` draws,
/// `c1` an implicit tree where `implicit`, and b3dm contents with the tiles
/// of [`TWO_CONTENTS`] holding two where `b3dm`, and tile metadata in the
/// subtrees, its errors `tile_metadata` times the computed ones: fails on the first case
/// that breaks an invariant, or when too few cases reach a [`Reach`] state
/// (the states of tiles without content, implicit tiling and b3dm contents
/// only in the explorations that have them).
fn explore(
    config: ProptestConfig,
    masked: KnownBugs,
    empty: Empties,
    implicit: bool,
    b3dm: bool,
    tile_metadata: Option<f64>,
) -> Result<(), String> {
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let cases_reaching = std::cell::Cell::new([0usize; Reach::NAMES.len()]);
    let two_contents = if b3dm { TWO_CONTENTS } else { &[] };
    let spec = tileset(Scene {
        implicit,
        b3dm,
        two_contents,
        ..Scene::spheres(false)
    });
    let (names, b3dm_names) = (spec.names(), spec.b3dm_names());
    let steps = any::<bool>().prop_flat_map(move |with_failures| {
        let steps = prop::collection::vec(
            generate_step(with_failures, names.clone(), b3dm_names.clone()),
            1..MAX_STEPS,
        );
        if !with_failures || b3dm_names.is_empty() {
            return steps.boxed();
        }
        (steps, generate_last_b3dm_steps())
            .prop_map(|(mut steps, last)| {
                steps.extend(last);
                steps
            })
            .boxed()
    });
    // Changing what a case draws changes every case at the PR seed: run the
    // unmask checks of mod.rs ("Faults seen caught") again after it.
    let volume = prop_oneof![Just(Volume::Sphere), Just(Volume::Box)];
    // The states of contents without a model are compared under an ADD
    // root: under a REPLACE one, the root waits for a child that never
    // renders (`UnrenderedChildParent`, `FailedChildParent`).
    let add_under_replace = if b3dm {
        prop_oneof![1 => Just(true), 3 => Just(false)].boxed()
    } else {
        any::<bool>().boxed()
    };
    let strategy = (
        add_under_replace,
        0..BUDGETS.len(),
        generate_start(),
        steps,
        volume,
        empty.strategy(),
    );
    EXPLORING.set(true);
    let result = runner.run(
        &strategy,
        |(add_under_replace, budget, start, steps, volume, empty)| {
            let scene = Scene {
                add_under_replace,
                volume,
                empty,
                implicit,
                tile_metadata,
                unsupported: None,
                b3dm,
                two_contents,
            };
            let reach =
                run_case(scene, budget, masked, start, &steps).map_err(TestCaseError::fail)?;
            if b3dm && matches!(steps.last(), Some(Step::WaitWithoutModel(_))) {
                eprintln!("TMPDBG aur={add_under_replace} vol={volume:?} b={budget} start={start:?} past={} tail={:?} prev={:?}", reach.flags()[22], &steps[steps.len()-3..], &steps[steps.len().saturating_sub(6)..steps.len()-3]);
            }
            let mut counts = cases_reaching.get();
            for (count, reached) in counts.iter_mut().zip(reach.flags()) {
                *count += usize::from(reached);
            }
            cases_reaching.set(counts);
            Ok(())
        },
    );
    EXPLORING.set(false);
    result.map_err(|e| e.to_string())?;
    let mut skipped = vec![];
    if matches!(empty, Empties::None) && !implicit {
        skipped.push("compared_past_empty");
    }
    if !implicit {
        skipped.extend(["child_subtree_loaded", "compared_implicit"]);
    }
    if !b3dm {
        skipped.extend([
            "drawn_beside_no_model",
            "compared_without_model",
            "compared_kept_under_two_contents",
            "compared_past_no_model",
            "compared_past_partly_failed",
        ]);
    }
    let per_state = check_reached(&cases_reaching.get(), min_cases, &skipped)?;
    // Written past the test harness's capture so that every run shows it.
    writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
    Ok(())
}

/// The count per [`Reach`] state, as printed; an error when fewer than
/// `min_cases` cases reached a state not `skipped`.
fn check_reached(counts: &[usize], min_cases: usize, skipped: &[&str]) -> Result<String, String> {
    let mut rare = vec![];
    let mut per_state = String::new();
    for (name, count) in Reach::NAMES.iter().zip(counts) {
        if skipped.contains(name) {
            continue;
        }
        if *count < min_cases {
            rare.push(*name);
        }
        per_state.push_str(&format!(" {name}={count}"));
    }
    if !rare.is_empty() {
        return Err(format!(
            "fewer than {min_cases} cases reached {rare:?}; cases per state:{per_state}"
        ));
    }
    Ok(per_state)
}

#[test]
fn it_should_keep_the_lifecycle_invariants_on_any_step_sequence() {
    if let Err(e) = explore(
        exploration_config(),
        KnownBugs::masked_unless_env(),
        Empties::None,
        false,
        false,
        None,
    ) {
        panic!("{e}");
    }
}

/// The same on a tileset with a tile without content, as implicit tiling
/// makes many of: it selects by its error and lets its parent refine.
#[test]
fn it_should_keep_the_lifecycle_invariants_with_a_tile_without_content() {
    if let Err(e) = explore(
        exploration_config(),
        KnownBugs::masked_unless_env(),
        Empties::One,
        false,
        false,
        None,
    ) {
        panic!("{e}");
    }
}

/// The same with `c1` the root of an implicit tree: its subtrees load,
/// fail and are released like nested tilesets, and its tiles select by
/// the volumes and errors implicit tiling derives.
#[test]
fn it_should_keep_the_lifecycle_invariants_on_an_implicit_tileset() {
    if let Err(e) = explore(
        exploration_config(),
        KnownBugs::masked_unless_env(),
        Empties::None,
        true,
        false,
        None,
    ) {
        panic!("{e}");
    }
}

/// The same with tile metadata in the subtrees: the tiles select by the
/// boxes and errors it gives, and a placeholder is gone through whatever
/// the ones computed for it are.
#[test]
fn it_should_keep_the_lifecycle_invariants_on_an_implicit_tileset_with_tile_metadata() {
    if let Err(e) = explore(
        exploration_config(),
        KnownBugs::masked_unless_env(),
        Empties::None,
        true,
        false,
        Some(LARGER_ERRORS),
    ) {
        panic!("{e}");
    }
}

/// The same with levels of that implicit tree without content above its
/// child subtrees, as PLATEAU's trees have.
#[test]
fn it_should_keep_the_lifecycle_invariants_on_an_implicit_tileset_with_levels_without_content() {
    if let Err(e) = explore(
        exploration_config(),
        KnownBugs::masked_unless_env(),
        Empties::ImplicitLevels,
        true,
        false,
        None,
    ) {
        panic!("{e}");
    }
}

/// The same on a tileset of b3dm contents whose root, `c1` and `c1a` have
/// two, as 3D Tiles 1.1 `contents` lists them, and whose contents may be
/// answered with bytes that build no model: a tile is drawn once all its
/// contents are, draws nothing once one failed, and one whose contents
/// built no model draws the others, or nothing when none built one.
#[test]
fn it_should_keep_the_lifecycle_invariants_with_two_contents_and_contents_without_a_model() {
    if let Err(e) = explore(
        exploration_config(),
        KnownBugs::masked_unless_env(),
        Empties::None,
        false,
        true,
        None,
    ) {
        panic!("{e}");
    }
}

#[test]
fn it_should_fail_when_a_reach_state_falls_below_its_minimum() {
    let at_minimum = [MIN_CASES_PER_STATE; Reach::NAMES.len()];
    check_reached(&at_minimum, MIN_CASES_PER_STATE, &[]).unwrap();
    for (i, name) in Reach::NAMES.iter().enumerate() {
        let mut counts = at_minimum;
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE, &[]).unwrap_err();
        assert!(e.contains(&format!("reached [{name:?}]")), "{e}");
    }
}

/// Two cases reach too few states, and the run fails, not only the
/// count above.
#[test]
fn it_should_fail_an_exploration_whose_cases_reach_too_few_states() {
    let config = ProptestConfig {
        cases: 2,
        rng_seed: RngSeed::Fixed(PR_SEED),
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    let e = explore(
        config,
        KnownBugs::masked_unless_env(),
        Empties::None,
        false,
        false,
        None,
    )
    .unwrap_err();
    assert!(e.starts_with("fewer than 1 cases reached"), "{e}");
}

/// `c2a` and `c2b` are drawn at the close-up and pooled while the camera
/// looks elsewhere; once `c2`, which failed, is selected, they are still
/// loaded and so drawn in its stead.
#[test]
fn it_should_draw_the_pooled_tiles_under_a_failed_selected_tile() {
    use Step::*;
    let steps = [
        Fail("c2"),
        AddLayer(0),
        Look(3),
        Load,
        Look(2),
        Load,
        Look(1),
    ];
    run_case(
        Scene::spheres(false),
        1,
        KnownBugs::masked_unless_env(),
        Start::Cold,
        &steps,
    )
    .unwrap();
}

/// A deleted layer's pooled tiles (`KnownBug::PoolOnDelete`) put the second
/// layer under memory pressure while `c1` fails, so which tiles it drew then
/// is not what the expectation computes: the failed selection is not
/// compared. Once that bug is fixed, the case may no longer reach pressure.
#[test]
fn it_should_not_compare_a_failed_selection_after_memory_pressure() {
    use Step::*;
    let steps = [
        SetBudget(2),
        ZoomOutOverFailure(0),
        ToggleLayer(0),
        ZoomOutOverFailure(1),
        ZoomOutOverFailure(0),
    ];
    let masked = KnownBugs::masked_unless_env();
    run_case(Scene::spheres(false), 0, masked, Start::Cold, &steps).unwrap();
}

/// `c2` fails while `c2a` and `c2b` are fetched and built but their models
/// are not reported rendered; once `c2` is selected they do not count as
/// loaded tiles that stand in for it, so `c2` keeps nothing.
#[test]
fn it_should_keep_no_tile_whose_model_is_not_rendered_under_a_failed_selected_tile() {
    use Step::*;
    let mut explorer = Explorer::new(Scene::spheres(false), 1, KnownBugs::masked_unless_env());
    let mut outside = Outside::new(Scene::spheres(false));
    for step in [Fail("c2"), AddLayer(0), Look(3)] {
        apply_step(&mut explorer, &mut outside, step).unwrap();
    }
    for _ in 0..8 {
        for step in [Frame, DeliverAll] {
            apply_step(&mut explorer, &mut outside, step).unwrap();
        }
    }
    apply_step(&mut explorer, &mut outside, Look(1)).unwrap();
    assert!(!explorer.unreported().is_empty());
    let target = outside.settled_target("layer0");
    assert_eq!(target.selected_failed, ["c2"]);
    assert!(target.kept.is_empty(), "{:?}", target.kept);
    explorer.settle_and_check(&mut outside).unwrap();
}

/// A tile whose content Navara does not read is skipped and the tiles
/// under it are drawn, as the support table says: where `c1` is drawn,
/// `c1a` and `c1b` are once `c1` is a cmpt.
#[test]
fn it_should_draw_the_tiles_under_a_tile_with_unsupported_content() {
    let full = super::explorer::drawn_at(Scene::spheres(false), INITIAL_SPOT);
    assert!(full.contains("c1") && !full.contains("c1a"), "{full:?}");
    let skipped = Scene {
        unsupported: Some("c1"),
        ..Scene::spheres(false)
    };
    let mut expected = full;
    expected.remove("c1");
    expected.extend(["c1a", "c1b"]);
    assert_eq!(super::explorer::drawn_at(skipped, INITIAL_SPOT), expected);
}

/// A REPLACE tile stays drawn until the contents under a child placeholder
/// whose subtree's root has none are loaded: at `c1`'s close-up, `i100`
/// waits for the tiles under the empty `i211`, as in CesiumJS, whose empty
/// traversal goes through the placeholder to the nearest contents:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L247-L289>
#[test]
fn it_should_keep_a_replace_tile_drawn_until_the_contents_past_an_empty_subtree_root_load() {
    let scene = Scene {
        implicit: true,
        ..Scene::spheres(false)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(2);
    explorer.keep_up_holding(20, &["/content/3/"]).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("i100"), "{drawn:?}");
    explorer.keep_up(20).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(
        drawn.contains("i322") && !drawn.contains("i100"),
        "{drawn:?}"
    );
}

/// The same through two levels without content below the placeholder:
/// with `i000` and `i100` empty, the REPLACE root `r` stays drawn until
/// the tiles under the empty `i211` load.
#[test]
fn it_should_keep_a_replace_tile_drawn_past_two_levels_without_content() {
    let scene = Scene {
        implicit: true,
        empty: &["i000", "i100"],
        ..Scene::spheres(true)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(2);
    explorer.keep_up_holding(30, &["/content/3/"]).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("r"), "{drawn:?}");
    explorer.keep_up(20).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("i322") && !drawn.contains("r"), "{drawn:?}");
}

/// A REPLACE tile stays drawn while the tiles under a child whose content
/// is skipped load: with `c1` a cmpt, `r` waits for `c1a` and `c1b`.
#[test]
fn it_should_keep_a_replace_tile_drawn_while_the_tiles_under_a_skipped_child_load() {
    let scene = Scene {
        unsupported: Some("c1"),
        ..Scene::spheres(true)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(INITIAL_SPOT);
    explorer
        .keep_up_holding(30, &["c1a.glb", "c1b.glb"])
        .unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("r"), "{drawn:?}");
}

/// A REPLACE tile refines past a placeholder whose subtree root has no
/// content once the contents under that root are drawn, whether in view
/// or not: looking down at the quadrant of the empty `i202` that has no
/// tile, `i101` gives way, as CesiumJS's empty traversal ignores
/// visibility.
#[test]
fn it_should_refine_past_an_empty_subtree_root_whose_contents_are_out_of_view() {
    let scene = Scene {
        implicit: true,
        empty: &["i202"],
        ..Scene::spheres(false)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    let i202 = explorer.spec.find("i202").unwrap();
    let [h0, h1, h2] = i202.half_axes();
    // The quadrant (3, 1, 4): east along x, south along y of i202.
    let target = i202.center() + h0 * 0.5 - h1 * 0.5;
    let position = target + h2.normalize() * (h2.length() + 1000.);
    explorer.look_from(position, target, h0.normalize(), 2.);
    explorer.keep_up(40).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(!drawn.contains("i101"), "{drawn:?}");
}

/// A REPLACE tile stays drawn where the root tile of a child subtree is out
/// of view, though the volume computed for its placeholder is in view:
/// looking down at the part of `s202` that the box of `i202` in the metadata
/// leaves out, `i101` is drawn. As in CesiumJS, which takes the visibility
/// of a placeholder from the root tile under it:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetTraversal.js#L200-L225>
#[test]
fn it_should_keep_a_replace_tile_drawn_where_only_the_placeholder_under_it_is_in_view() {
    let scene = Scene {
        implicit: true,
        tile_metadata: Some(LARGER_ERRORS),
        ..Scene::spheres(false)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    let i101 = explorer.spec.find("i101").unwrap();
    // `i202` lies between 0.5 and 1.5 of these half axes away along both.
    let [h0, h1, h2] = i101.half_axes();
    let target = i101.center() - h0 * 0.2 - h1 * 0.2;
    let position = target + h2.normalize() * (h2.length() + 1000.);
    explorer.look_from(position, target, h0.normalize(), 2.);
    explorer.keep_up(40).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("i101"), "{drawn:?}");
}

/// A tile above a child subtree takes over from the tiles in the subtree by
/// its own error, whatever the one computed for the placeholder between
/// them, also where the subtree's root tile failed: zooming out to where
/// `i101` meets its error and `s202` does not, `i101` is drawn again.
#[test]
fn it_should_hand_a_failed_subtree_root_over_to_the_tile_above_its_placeholder() {
    let scene = Scene {
        implicit: true,
        tile_metadata: Some(SMALLER_ERRORS),
        ..Scene::spheres(false)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.fail("i202");
    let i304 = explorer.spec.find("i304").unwrap();
    let (target, height) = (i304.center(), i304.half_axes()[2].length());
    let mut look_from = |distance| {
        let position = target + navara_math::Vec3::X * (height + distance);
        explorer.look_from(position, target, navara_math::Vec3::Z, 60.);
        explorer.keep_up(60).unwrap();
        explorer.drawn_by_slot(0)
    };
    let near = look_from(1000.);
    assert!(near.contains("i304"), "{near:?}");
    let far = look_from(15_000.);
    assert!(far.contains("i101") && !far.contains("i304"), "{far:?}");
}

/// The root tile of a subtree selects by the geometric error its metadata
/// gives, though that is larger than the one computed for its placeholder:
/// from 150 km, `i202` meets its error under `i101`, which does not, so it
/// is drawn and the tiles under it are not loaded.
#[test]
fn it_should_select_a_subtree_root_by_an_error_larger_than_its_placeholders() {
    let scene = Scene {
        implicit: true,
        tile_metadata: Some(LARGER_ERRORS),
        ..Scene::spheres(false)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    let target = explorer.spec.find("i202").unwrap().center();
    let position = target + navara_math::Vec3::X * 150_000.;
    explorer.look_from(position, target, navara_math::Vec3::Z, 60.);
    explorer.keep_up(40).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("i202"), "{drawn:?}");
    let (_, loaded) = &explorer.loaded_by_layer()[0];
    assert!(!loaded.contains("i304"), "{loaded:?}");
}

/// A REPLACE tile stays drawn while the subtree of a child placeholder has
/// not loaded, as while a nested tileset has not: at `c1`'s close-up, `r`
/// waits for `c1`'s root subtree.
#[test]
fn it_should_keep_a_replace_tile_drawn_while_a_child_subtree_loads() {
    let scene = Scene {
        implicit: true,
        ..Scene::spheres(true)
    };
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(2);
    explorer
        .keep_up_holding(30, &["c1/subtrees/0.0.0"])
        .unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("r"), "{drawn:?}");
}

/// A placeholder whose subtree root has no content and is out of view
/// holds back nothing, as nothing fetches the tiles under it: drawn at
/// `c1`'s close-up, the tiles under the empty `i000` are left at `c2`'s,
/// where `r` gives way to `c2`'s children.
#[test]
fn it_should_refine_past_an_empty_subtree_root_out_of_view() {
    let scene = Scene {
        implicit: true,
        empty: &["i000"],
        ..Scene::spheres(true)
    };
    // The retention pool keeps the tiles under `i000`; masked, so that
    // `PooledOutsideTree` does not show first.
    let mut explorer = Explorer::new(scene, 1, KnownBugs::masked_unless_env());
    explorer.add_layer(0);
    explorer.look(2);
    explorer.keep_up(40).unwrap();
    explorer.look(3);
    explorer.keep_up(40).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(!drawn.contains("r"), "{drawn:?}");
}

/// A placeholder whose nested tileset was released holds back its REPLACE
/// parent until the tileset loads again, even where the tiles under it
/// are kept in the retention pool: back at `c3`'s close-up with `c3.json`
/// held, `r` is drawn.
#[test]
fn it_should_keep_a_replace_tile_drawn_while_a_released_nested_tileset_loads_again() {
    // Masked, so that `PooledOutsideTree` does not show first.
    let mut explorer = Explorer::new(Scene::spheres(true), 1, KnownBugs::masked_unless_env());
    explorer.add_layer(0);
    explorer.look(4);
    explorer.keep_up(40).unwrap();
    explorer.look(1);
    explorer.keep_up(40).unwrap();
    explorer.idle().unwrap();
    explorer.keep_up(5).unwrap();
    explorer.look(6);
    explorer.keep_up(10).unwrap();
    explorer.look(4);
    explorer.keep_up_holding(30, &["c3.json"]).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    assert!(drawn.contains("r"), "{drawn:?}");
}

/// An ADD tile whose content is skipped selects by its error like a tile
/// without content: zoomed out, where the ADD root `r` meets it, nothing
/// under it is drawn once `r` is a cmpt.
#[test]
fn it_should_select_an_add_tile_with_unsupported_content_by_its_error() {
    let full = super::explorer::drawn_at(Scene::spheres(false), 0);
    assert_eq!(full, ["r"].into(), "{full:?}");
    let skipped = Scene {
        unsupported: Some("r"),
        ..Scene::spheres(false)
    };
    assert_eq!(super::explorer::drawn_at(skipped, 0), Default::default());
}

/// A REPLACE tile waiting for its children is drawn alone, and the children
/// already loaded are built hidden: at `c1`'s close-up with `c1b.glb` held,
/// `c1a` is loaded and `c1` is drawn in its place, as CesiumJS loads the
/// children of a tile that waits for them without selecting them:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L206-L231>
#[test]
fn it_should_build_the_loaded_children_of_a_waiting_replace_tile_hidden() {
    let mut explorer = Explorer::new(Scene::spheres(false), 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(2);
    explorer.keep_up_holding(20, &["c1b.glb"]).unwrap();
    let drawn = explorer.drawn_by_slot(0);
    let (_, loaded) = &explorer.loaded_by_layer()[0];
    assert!(loaded.contains("c1a"), "{loaded:?}");
    assert!(drawn.contains("c1") && !drawn.contains("c1a"), "{drawn:?}");
}

/// The tiles drawn over `c1`'s area, among `c1` and its children.
fn drawn_over_c1(explorer: &Explorer) -> BTreeSet<&'static str> {
    let mut drawn = explorer.drawn_by_slot(0);
    drawn.retain(|name| ["c1", "c1a", "c1b"].contains(name));
    drawn
}

/// A REPLACE tile hands over to its children in one frame once they are
/// all rendered: from `c1` drawn alone, frame by frame after `c1b.glb`
/// arrives, `c1`'s area shows `c1` or both its children, never neither,
/// one child or `c1` with a child.
#[test]
fn it_should_hand_a_replace_tile_over_to_its_children_in_one_frame() {
    let mut explorer = Explorer::new(Scene::spheres(false), 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(2);
    explorer.keep_up_holding(20, &["c1b.glb"]).unwrap();
    assert_eq!(drawn_over_c1(&explorer), ["c1"].into());
    let children = BTreeSet::from(["c1a", "c1b"]);
    for _ in 0..10 {
        explorer.keep_up(1).unwrap();
        let drawn = drawn_over_c1(&explorer);
        assert!(drawn == ["c1"].into() || drawn == children, "{drawn:?}");
    }
    assert_eq!(drawn_over_c1(&explorer), children);
}

/// Zoomed out, a REPLACE tile not loaded yet is built hidden and takes
/// over from its children in one frame once rendered: with `c1.glb` held
/// at `c1`'s close-up, the children are drawn without it; zoomed out, they
/// stay drawn after `c1.glb` arrives until `c1`'s model is rendered, and
/// `c1`'s area never shows both or neither.
#[test]
fn it_should_hand_children_over_to_their_replace_tile_in_one_frame() {
    let mut explorer = Explorer::new(Scene::spheres(false), 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(2);
    explorer.keep_up_holding(20, &["c1.glb"]).unwrap();
    let children = BTreeSet::from(["c1a", "c1b"]);
    assert_eq!(drawn_over_c1(&explorer), children);
    explorer.look(INITIAL_SPOT);
    explorer.keep_up_holding(5, &["c1.glb"]).unwrap();
    // `c1.glb` arrives; the frontend has not rendered its model yet.
    for _ in 0..5 {
        explorer.frame().unwrap();
        for (e, url) in explorer.outstanding() {
            explorer.respond(e, &url);
        }
    }
    assert_eq!(drawn_over_c1(&explorer), children);
    for _ in 0..10 {
        explorer.keep_up(1).unwrap();
        let drawn = drawn_over_c1(&explorer);
        assert!(drawn == children || drawn == ["c1"].into(), "{drawn:?}");
    }
    assert_eq!(drawn_over_c1(&explorer), ["c1"].into());
}

/// A REPLACE tile hands over to a nested tileset whose root refined to its
/// children before its own content arrived: with the camera over `n`, the
/// nested root, and `n.glb` held, `r` stops waiting for `n` once `n0` and
/// `n1` are drawn in `n`'s place. CesiumJS would wait for `n.glb`: it
/// loads a REPLACE tile that refines, and its empty traversal waits for
/// the first content under `c3` to load. Navara does not fetch the content
/// of a tile that refines past its error. `r` runs the empty traversal on
/// `c3`, which has no renderable content:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L140-L141>
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L206-L231>
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L247-L289>
#[test]
fn it_should_refine_past_a_nested_root_drawn_by_its_children() {
    let mut explorer = Explorer::new(Scene::spheres(true), 0, KnownBugs::NONE);
    explorer.look(4);
    explorer.add_layer(0);
    explorer.keep_up_holding(20, &["n.glb"]).unwrap();
    assert_eq!(explorer.drawn_by_slot(0), ["n0", "n1"].into());
    explorer.keep_up(20).unwrap();
    assert_eq!(explorer.drawn_by_slot(0), ["n0", "n1"].into());
}
