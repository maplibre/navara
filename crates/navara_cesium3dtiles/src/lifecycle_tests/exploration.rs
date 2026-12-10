//! The randomized exploration: random step sequences from a fixed seed,
//! every-frame and settled invariants, and the reachability check.

use std::fs::File;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use proptest::prelude::*;
use proptest::sample::select;
use proptest::test_runner::{RngSeed, TestRunner};
use serde_json::{Value, json};

use super::expectation::Outside;
use super::explorer::{BUDGETS, Explorer, Reach};
use super::known_bugs::KnownBugs;
use super::scene::{Scene, Volume, tileset};
use super::steps::{Step, apply_step, generate_step};

/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`. Under it
/// the exploration finds each known bug when that bug alone is unmasked.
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
}

impl Empties {
    fn strategy(self) -> BoxedStrategy<Option<&'static str>> {
        if let Self::None = self {
            return Just(None).boxed();
        }
        let spec = tileset(Scene::spheres(false));
        let names: Vec<_> = spec
            .names()
            .into_iter()
            .filter(|name| spec.find(name).is_some_and(|tile| !tile.nested))
            .collect();
        select(names).prop_map(Some).boxed()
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

/// Runs the exploration under `config` on the test tilesets `empty`
/// draws: fails on the first case that breaks an invariant, or when too
/// few cases reach a [`Reach`] state (`compared_past_empty` only where
/// `empty` draws tiles without content).
fn explore(
    config: ProptestConfig,
    masked: KnownBugs,
    empty: Empties,
) -> Result<(), String> {
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let cases_reaching = std::cell::Cell::new([0usize; Reach::NAMES.len()]);
    let steps = any::<bool>().prop_flat_map(|with_failures| {
        prop::collection::vec(generate_step(with_failures), 1..MAX_STEPS)
    });
    // Changing what a case draws changes every case at the PR seed: run the
    // unmask checks of mod.rs ("Faults seen caught") again after it.
    let volume = prop_oneof![Just(Volume::Sphere), Just(Volume::Box)];
    let strategy = (
        any::<bool>(),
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
            };
            let reach =
                run_case(scene, budget, masked, start, &steps).map_err(TestCaseError::fail)?;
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
    let skipped: &[&str] = match empty {
        Empties::None => &["compared_past_empty"],
        Empties::One => &[],
    };
    let per_state = check_reached(&cases_reaching.get(), min_cases, skipped)?;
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
    if let Err(e) = explore(exploration_config(), KnownBugs::masked_unless_env(), Empties::None) {
        panic!("{e}");
    }
}

/// The same on a tileset with a tile without content, as implicit tiling
/// makes many of: it selects by its error and lets its parent refine.
#[test]
fn it_should_keep_the_lifecycle_invariants_with_a_tile_without_content() {
    if let Err(e) = explore(exploration_config(), KnownBugs::masked_unless_env(), Empties::One) {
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
    let e = explore(config, KnownBugs::masked_unless_env(), Empties::None).unwrap_err();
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
