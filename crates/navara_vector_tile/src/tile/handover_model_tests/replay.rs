//! The runner: random action sequences applied to the model alone, or to the
//! model and the real systems together, with the seed and the reachability
//! check.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};
use serde_json::json;

use super::expectation::{ACTION_KINDS, Action, MAX_LEVEL, Model, OBSERVATIONS};
use super::scene::{TILES, Tiles};

/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`.
const PR_SEED: u64 = 7;
/// Cases of a replay of the PR run; `PROPTEST_CASES` sets another count.
/// The model alone runs [`MODEL_CASES_FACTOR`] times as many, since it
/// builds no app.
const PR_CASES: u32 = 300;
const MODEL_CASES_FACTOR: u32 = 20;
/// The length of a case varies from 0 to this, so shrinking can drop steps;
/// a quarter to a half of the cases reach each observation.
const MAX_STEPS: usize = 60;
/// Of every [`PR_CASES`] cases, how many must reach each required
/// observation. A state reached by only a few cases of the PR seed is missed
/// by some random seeds of a deep run.
const MIN_CASES_PER_OBSERVATION: usize = 3;

type Reached = [bool; OBSERVATIONS.len()];

/// A scope of the model, so one behaviour cannot mask a divergence in
/// another: the coarsest level its views select, and per observation
/// whether its cases must reach it.
#[derive(Clone, Copy, Debug)]
pub(super) struct Instance {
    name: &'static str,
    pub(super) min_level: usize,
    required: Reached,
}

pub(super) const ALL_LEVELS: Instance = Instance {
    name: "allLevels",
    min_level: 0,
    required: [true, true, true],
};

/// The root is never selected, so `rootHeldUnbuilt` is unreachable.
pub(super) const BELOW_ROOT: Instance = Instance {
    name: "belowRoot",
    min_level: 1,
    required: [false, true, true],
};

/// One step of a case: a kind of action, then one action of that kind, each
/// taken modulo what the model enables, so every generated sequence is
/// valid and shrinks to a valid one.
fn resolve(model: &Model, (kind, index): (u8, u8)) -> Action {
    let enabled = model.enabled();
    let kinds: Vec<&Vec<Action>> = enabled.iter().filter(|k| !k.is_empty()).collect();
    let actions = kinds[kind as usize % kinds.len()];
    actions[index as usize % actions.len()]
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

/// Runs one case from `first_level`, taking each action from `next` until it
/// returns `None`. After every step the model keeps its rule, and with
/// `replay` the real systems draw what the model draws: after every step,
/// not only after a pass, since a tile drawn before the pass that may draw
/// it is a divergence too. Returns the observations the case reached, or
/// the error with the actions taken.
pub(super) fn run(
    instance: Instance,
    first_level: usize,
    replay: bool,
    trace: bool,
    mut next: impl FnMut(&Model) -> Option<Action>,
) -> Result<Reached, String> {
    static NEXT_CASE: AtomicUsize = AtomicUsize::new(0);
    let trace = trace.then(trace_file).flatten();
    let case = NEXT_CASE.fetch_add(1, Ordering::Relaxed);
    let mut lines = String::new();
    let mut model = Model::new(instance.min_level, first_level);
    let mut tiles = replay.then(|| {
        let mut tiles = Tiles::new();
        tiles.set_level(first_level);
        tiles
    });
    let mut reached = model.observe();
    let mut taken = vec![];
    let result = loop {
        let Some(action) = next(&model) else {
            break Ok(reached);
        };
        taken.push(action);
        let from = model.snapshot();
        model.step(action);
        let broken = model.check().err();
        if trace.is_some() {
            let (step, args) = match action {
                Action::SetView(l) => ("setView", Some(l)),
                Action::Deliver(t) => ("deliver", Some(t)),
                Action::Construct(t) => ("construct", Some(t)),
                Action::Report(t) => ("report", Some(t)),
                Action::Pass => ("pass", None),
            };
            let mut line =
                json!({ "case": case, "from": from, "step": step, "to": model.snapshot() });
            if let Some(args) = args {
                line["args"] = json!(args.to_string());
            }
            if let Some(e) = &broken {
                line["broken"] = json!([e.split_once(':').map_or(e.as_str(), |(rule, _)| rule)]);
            }
            lines.push_str(&format!("{line}\n"));
        }
        if let Some(e) = broken {
            break Err(e);
        }
        if let Some(tiles) = &mut tiles {
            if let Err(e) = apply(tiles, action) {
                break Err(e);
            }
            match tiles.drawn() {
                Ok(drawn) => {
                    let expected: BTreeSet<i64> = model.drawn.iter().map(|t| *t as i64).collect();
                    if drawn != expected {
                        break Err(format!(
                            "drawn: the model {}, the implementation {}",
                            show(&expected),
                            show(&drawn)
                        ));
                    }
                }
                Err(e) => break Err(e),
            }
        }
        for (r, now) in reached.iter_mut().zip(model.observe()) {
            *r |= now;
        }
    };
    if let Some(file) = trace {
        file.lock().unwrap().write_all(lines.as_bytes()).unwrap();
    }
    result.map_err(|e| {
        format!(
            "{e}\n  {}, first level {first_level}, actions: {taken:?}",
            instance.name
        )
    })
}

/// An action on the real systems. One whose precondition the implementation
/// does not meet (a delivery of a tile it never requested) is a divergence.
fn apply(tiles: &mut Tiles, action: Action) -> Result<(), String> {
    match action {
        Action::SetView(l) => {
            tiles.set_level(l);
            Ok(())
        }
        Action::Deliver(t) => tiles.deliver(TILES[t]),
        Action::Construct(t) => tiles.construct(TILES[t]),
        Action::Report(t) => tiles.report(TILES[t]),
        Action::Pass => tiles.pass(),
    }
}

fn show(drawn: &BTreeSet<i64>) -> String {
    let tiles: Vec<String> = drawn
        .iter()
        .map(|id| match TILES.get(*id as usize) {
            Some(c) => format!("{id} {c:?}"),
            None => format!("{id} (outside the model)"),
        })
        .collect();
    format!("{{{}}}", tiles.join(", "))
}

/// The cases of a run: `set` (from `PROPTEST_CASES`) or [`PR_CASES`],
/// times [`MODEL_CASES_FACTOR`] for the model alone.
fn cases(replay: bool, set: Option<u32>) -> u32 {
    let cases = set.unwrap_or(PR_CASES);
    if replay {
        cases
    } else {
        cases.saturating_mul(MODEL_CASES_FACTOR)
    }
}

/// The cases of a run of `cases` that must reach each required observation:
/// [`MIN_CASES_PER_OBSERVATION`] of every [`PR_CASES`], at least 1.
fn min_cases(cases: u32) -> usize {
    (MIN_CASES_PER_OBSERVATION * cases as usize / PR_CASES as usize).max(1)
}

/// A fixed seed unless `PROPTEST_RNG_SEED` says otherwise, and [`cases`];
/// failing seeds go to `proptest-regressions/` and are replayed first.
fn config(replay: bool) -> ProptestConfig {
    let mut config = ProptestConfig {
        source_file: Some(file!()),
        ..ProptestConfig::default()
    };
    let set = std::env::var_os("PROPTEST_CASES").map(|_| config.cases);
    config.cases = cases(replay, set);
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    config
}

/// Runs `config.cases` cases of `instance`: fails on the first case that
/// breaks the rule or diverges (shrunk), or when too few cases reach a
/// required observation. Returns the count per observation, as printed.
fn explore(instance: Instance, replay: bool, config: ProptestConfig) -> Result<String, String> {
    let min_cases = min_cases(config.cases);
    let cases = config.cases;
    let mut runner = TestRunner::new(config);
    let counts = Cell::new([0usize; OBSERVATIONS.len()]);
    let strategy = (
        instance.min_level..=MAX_LEVEL,
        prop::collection::vec((0..ACTION_KINDS as u8, any::<u8>()), 0..=MAX_STEPS),
    );
    runner
        .run(&strategy, |(first_level, choices)| {
            let mut choices = choices.into_iter();
            let reached = run(instance, first_level, replay, !replay, |model| {
                choices.next().map(|c| resolve(model, c))
            })
            .map_err(TestCaseError::fail)?;
            let mut now = counts.get();
            for (count, r) in now.iter_mut().zip(reached) {
                *count += usize::from(r);
            }
            counts.set(now);
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    let per_observation = check_reached(instance, &counts.get(), min_cases)?;
    eprintln!(
        "{}{}: {cases} cases; cases per observation:{per_observation}",
        instance.name,
        if replay { " replay" } else { " model" }
    );
    Ok(per_observation)
}

/// The count per observation, as printed; an error when a required one is
/// reached by fewer than `min_cases` cases.
fn check_reached(
    instance: Instance,
    counts: &[usize; OBSERVATIONS.len()],
    min_cases: usize,
) -> Result<String, String> {
    let mut unreached = vec![];
    let mut per_observation = String::new();
    for ((name, count), required) in OBSERVATIONS.iter().zip(counts).zip(instance.required) {
        if required && *count < min_cases {
            unreached.push(*name);
        }
        per_observation.push_str(&format!(" {name}={count}"));
    }
    if !unreached.is_empty() {
        return Err(format!(
            "too few cases of {} reached {unreached:?} (at least {min_cases}); cases per observation:{per_observation}",
            instance.name
        ));
    }
    Ok(per_observation)
}

#[test]
fn the_model_keeps_its_rule_on_any_action_sequence() {
    for instance in [ALL_LEVELS, BELOW_ROOT] {
        if let Err(e) = explore(instance, false, config(false)) {
            panic!("{e}");
        }
    }
}

#[test]
fn handover_matches_the_model() {
    if let Err(e) = explore(ALL_LEVELS, true, config(true)) {
        panic!("{e}");
    }
}

/// Without selecting the root, so the root's hand-over cannot mask a
/// divergence elsewhere.
#[test]
fn handover_below_the_root_matches_the_model() {
    if let Err(e) = explore(BELOW_ROOT, true, config(true)) {
        panic!("{e}");
    }
}

#[test]
fn it_should_fail_when_a_required_observation_falls_below_its_minimum() {
    for instance in [ALL_LEVELS, BELOW_ROOT] {
        let at_minimum = instance.required.map(|r| if r { 3 } else { 0 });
        check_reached(instance, &at_minimum, 3).unwrap();
        for (i, name) in OBSERVATIONS.iter().enumerate() {
            if !instance.required[i] {
                continue;
            }
            let mut counts = at_minimum;
            counts[i] -= 1;
            let e = check_reached(instance, &counts, 3).unwrap_err();
            assert!(e.contains(&format!("reached [{name:?}]")), "{e}");
        }
    }
}

#[test]
fn the_model_alone_runs_the_factor_times_the_cases_with_the_same_minimum_per_pr_cases() {
    assert_eq!((cases(true, None), cases(false, None)), (300, 6000));
    assert_eq!(
        (cases(true, Some(3000)), cases(false, Some(3000))),
        (3000, 60_000)
    );
    assert_eq!(
        (min_cases(300), min_cases(6000), min_cases(60_000)),
        (3, 60, 600)
    );
    assert_eq!(min_cases(2), 1);
}

/// Two cases reach too few observations, and the run fails, not only the
/// count above.
#[test]
fn it_should_fail_a_run_whose_cases_reach_too_few_observations() {
    let config = ProptestConfig {
        cases: 2,
        rng_seed: RngSeed::Fixed(PR_SEED),
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    let e = explore(ALL_LEVELS, false, config).unwrap_err();
    assert!(e.starts_with("too few cases"), "{e}");
}
