//! The runner, its seed and the reachability check.

use std::cell::Cell;

use bevy_ecs::prelude::*;
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use super::explorer::{Explorer, Reach, Variant};
use super::known_bugs::KnownBugs;
use super::steps::{Action, action};

/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`.
const PR_SEED: u64 = 1;
const PR_CASES: u32 = 128;
const MAX_ACTIONS: usize = 32;
/// Of every [`PR_CASES`] cases, how many must reach each state of
/// [`MIN_CASES_STATES`]; the other states must be reached by one case.
/// A state reached by only a few cases of the PR seed is missed by some
/// random seeds of a deep run.
const MIN_CASES_PER_STATE: usize = 3;
/// The [`Reach`] states held to [`MIN_CASES_PER_STATE`].
const MIN_CASES_STATES: [&str; 1] = ["kept_hidden"];

/// Runs `actions` from a cold start, then settles and checks the drawn tiles
/// against the selection.
pub(super) fn run(
    max_zoom: usize,
    budget: bool,
    masked: KnownBugs,
    actions: &[Action],
) -> Result<Reach, String> {
    run_variant(max_zoom, budget, Variant::default(), masked, actions)
}

pub(super) fn run_variant(
    max_zoom: usize,
    budget: bool,
    variant: Variant,
    masked: KnownBugs,
    actions: &[Action],
) -> Result<Reach, String> {
    let mut explorer = Explorer::with_variant(max_zoom, budget, variant, masked);
    let mut trace = vec![];
    for action in actions {
        let r = explorer.apply(action);
        match r {
            Ok(resolved) => trace.push(resolved),
            Err(e) => {
                trace.push(format!("{action:?}"));
                return Err(format!("{e}; {variant:?}; actions: {}", trace.join(" ")));
            }
        }
    }
    explorer.check_settled().map_err(|e| {
        format!(
            "after settling: {e}; {variant:?}; actions: {}",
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

/// Runs the exploration under `config`: fails on the first case that breaks
/// a rule, or when too few cases reach a [`Reach`] state.
fn explore(config: ProptestConfig, masked: KnownBugs) -> Result<(), String> {
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let cases_reaching = Cell::new([0usize; Reach::NAMES.len()]);
    // Passes, tiles that stopped being drawn, and the most in one pass.
    let walked = Cell::new((0usize, 0usize, 0usize));
    let strategy = (
        2..=4usize,
        any::<bool>(),
        0..64u8,
        prop::collection::vec(action(), 0..MAX_ACTIONS),
    );
    runner
        .run(&strategy, |(max_zoom, budget, variant, actions)| {
            let variant = Variant::from_bits(variant);
            let reach = run_variant(max_zoom, budget, variant, masked, &actions)
                .map_err(TestCaseError::fail)?;
            let mut counts = cases_reaching.get();
            for (count, reached) in counts.iter_mut().zip(reach.flags()) {
                *count += usize::from(reached);
            }
            cases_reaching.set(counts);
            let (passes, total, max) = walked.get();
            walked.set((
                passes + reach.passes,
                total + reach.hidden,
                max.max(reach.hidden_max),
            ));
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    let per_state = check_reached(&cases_reaching.get(), min_cases)?;
    let (passes, total, max) = walked.get();
    eprintln!(
        "cases per state:{per_state}; tiles hidden: {total} in {passes} passes, at most {max} in one"
    );
    Ok(())
}

/// The count per [`Reach`] state, as printed; an error when fewer cases
/// than its minimum reached a state: `min_cases` for [`MIN_CASES_STATES`],
/// else one.
fn check_reached(counts: &[usize], min_cases: usize) -> Result<String, String> {
    let mut unreached = vec![];
    let mut per_state = String::new();
    for (name, count) in Reach::NAMES.iter().zip(counts) {
        if *count < min_cases_of(name, min_cases) {
            unreached.push(*name);
        }
        per_state.push_str(&format!(" {name}={count}"));
    }
    if !unreached.is_empty() {
        return Err(format!(
            "too few cases reached {unreached:?} (at least {min_cases} for {MIN_CASES_STATES:?}, \
             else one); cases per state:{per_state}"
        ));
    }
    Ok(per_state)
}

fn min_cases_of(state: &str, min_cases: usize) -> usize {
    if MIN_CASES_STATES.contains(&state) {
        min_cases
    } else {
        1
    }
}

#[test]
fn it_should_keep_the_traversal_rules_on_any_action_sequence() {
    if let Err(e) = explore(exploration_config(), KnownBugs::masked_unless_env()) {
        panic!("{e}");
    }
}

#[test]
fn it_should_fail_when_a_reach_state_falls_below_its_minimum() {
    let mut at_minimum = [0; Reach::NAMES.len()];
    for (count, name) in at_minimum.iter_mut().zip(Reach::NAMES) {
        *count = min_cases_of(name, MIN_CASES_PER_STATE);
    }
    check_reached(&at_minimum, MIN_CASES_PER_STATE).unwrap();
    for (i, name) in Reach::NAMES.iter().enumerate() {
        let mut counts = at_minimum;
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE).unwrap_err();
        assert!(e.contains(&format!("reached [{name:?}]")), "{e}");
    }
}

/// Two cases reach too few states, and the run fails, not only the count
/// above.
#[test]
fn it_should_fail_an_exploration_whose_cases_reach_too_few_states() {
    let config = ProptestConfig {
        cases: 2,
        rng_seed: RngSeed::Fixed(PR_SEED),
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    let e = explore(config, KnownBugs::masked_unless_env()).unwrap_err();
    assert!(e.starts_with("too few cases reached"), "{e}");
}
