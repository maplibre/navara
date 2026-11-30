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

#[test]
fn it_should_keep_the_traversal_rules_on_any_action_sequence() {
    let mut runner = TestRunner::new(exploration_config());
    let masked = KnownBugs::masked_unless_env();
    let cases_reaching = Cell::new([0usize; Reach::NAMES.len()]);
    // Passes, tiles that stopped being drawn, and the most in one pass.
    let walked = Cell::new((0usize, 0usize, 0usize));
    let strategy = (
        2..=4usize,
        any::<bool>(),
        0..32u8,
        prop::collection::vec(action(), 0..MAX_ACTIONS),
    );
    let result = runner.run(&strategy, |(max_zoom, budget, variant, actions)| {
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
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    let counts = cases_reaching.get();
    let mut unreached = vec![];
    let mut per_state = String::new();
    for (name, count) in Reach::NAMES.iter().zip(counts) {
        if count == 0 {
            unreached.push(*name);
        }
        per_state.push_str(&format!(" {name}={count}"));
    }
    let (passes, total, max) = walked.get();
    eprintln!(
        "cases per state:{per_state}; tiles hidden: {total} in {passes} passes, at most {max} in one"
    );
    assert!(
        unreached.is_empty(),
        "no case reached {unreached:?}; cases per state:{per_state}"
    );
}
