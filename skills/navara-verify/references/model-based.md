# Model-based tests: a model replayed against the real systems

A model states a few rules over a small state, in the language of the code
it checks. Random action sequences run on the model and on the real
systems together, and the test compares their state after every step. On a
state of a few items, random sequences reach orderings that an exploration
over real geometry lines up only with a dedicated macro action (the root
selected and loaded but not built while finer tiles are drawn). It is a
model-based T1 test (test-management.md, "Tiers") and runs in `cargo test`
or the package's `vitest`.

## When it applies

The rules a change touches are a small state machine whose outcome depends
on the order of events (a hand-over, a lifecycle), and the code exists. The
model covers the ordering of events over a small state; the state
exploration (state-exploration.md) covers geometry, budget and failures
together, which the model leaves out. A subsystem can have both. A
plan-time model (plan-check.md) whose rules held is a starting point: keep
the chosen design, drop the alternatives.

The worked examples:

- Rust, `crates/navara_vector_tile/src/tile/handover_model_tests/`:
  `expectation.rs` (the model), `replay.rs` (the runner, the seed and the
  reachability check), `scene.rs` (the driver) and `mod.rs` (the rules and
  the tests of the driver).
- TypeScript, `web/navara_three_flood_mesh/src/`: `testing/urlLoad.model.ts`
  (the model) and `TimeSeriesFloodMeshDesc.replay.test.ts` (the runner and
  the driver).

## The model

- **Written from the rules, not the code's branches.** The model states its
  rule (a drawn area stays drawn until the tiles replacing it are
  constructed and reported rendered) as a check that runs after every step;
  a model read off the branches agrees with their bugs. A property runs the
  model alone over many more cases than the replay, since it builds no
  app, and fails when a step breaks a rule; the replay checks the rules on
  every step too, so a replay that matches the model keeps them.
- **Independent of the implementation.** It lives in `expectation.rs` (Rust)
  or `<name>.model.ts` (TypeScript, beside the test helpers the package's
  build leaves out), and `cargo make lint` fails one that imports the
  code it checks: `check-harness` (`oracle-independent`) an
  `expectation.rs` that reaches its crate, ESLint a `*.model.ts` that
  imports anything but `fast-check` and other models (an
  `eslint-disable` comment needs its reason after `--`).
- **Each rule seen failing:** a test builds a state each rule must reject,
  or the model keeps a rejected design as a flag whose property must fail
  (`dropMissingColorBy` in the url-load model).
- **One instance per scope**, so one behaviour cannot mask a divergence in
  another: `allLevels`, and `belowRoot`, where the root is never selected.
- **Observations are the reachability probes,** counted per case: the
  runner fails when fewer cases than the minimum reach one the instance
  requires. Keep the list where the compiler or a test forces a decision on
  a new probe (a fixed-size array per instance in the hand-over runner).
- **Equality forces the open choices into the model.** Where the rules
  allow several outcomes, the model takes the implementation's choice; its
  comment names each such function (`joins_drawn_siblings`). A change to
  that behaviour then changes the model too.

## Generating the actions

Generate only valid sequences, so shrinking keeps them valid:

- **Pick among the enabled actions** when most actions are disabled in most
  states (a delivery needs a request, a report needs a build): each step is
  a choice `[kind, index]` taken modulo the kinds the model enables, then
  modulo that kind's actions (`resolve` in `replay.rs`). List the kind that
  changes the least first (`Pass`): shrinking moves choices toward it, so a
  shrunk counterexample keeps few other actions.
- **Skip a disabled action** when few are disabled in most states (the
  url-load updates are always enabled): generate plain action records and
  apply the enabled ones, as `fc.commands` does.

Then tune the length and the weights until every required observation is
reached by at least 3 of the PR run's cases, and by that many on at least 9
of 10 random seeds. The run follows state-exploration.md step 4: a fixed
seed unless `PROPTEST_RNG_SEED` / `FC_SEED` is set, more cases through
`PROPTEST_CASES` / `FC_NUM_RUNS`, failures saved in `proptest-regressions/`
(Rust) and a shrunk TypeScript case turned into a test before it is fixed.
A failure prints the instance and the actions taken, which a deterministic
regression test replays.

`NAVARA_EXPLORATION_TRACE=<file.jsonl>` makes the model property write each
step as navara-change-explainer's `statechart.mjs` reads it (`{"case",
"from", "step", "args", "to", "broken"}`).

## The driver

Realizing the model's abstract choice in the implementation is the hard
part. The hand-over model selects a level cut; `scene.rs` realizes it with
one fixed camera that sees exactly the model's tiles and a level → max SSE
table (`level_max_sse`), and a test checks that each level selects its cut
(`the_view_holds_the_model_tiles_and_each_level_selects_its_cut`). Without
that test, a driver that selects another cut makes every divergence
meaningless.

- An action whose precondition the implementation does not meet (a
  delivery of a tile it never requested) is a divergence, not a skipped
  step.
- Compare after every step, not only after a pass: a tile drawn before the
  pass that may draw it is a divergence too.
- The oracle reads what the frontend reported (state-exploration.md, "Two
  kinds of invariant"), over every feature the driver built, including
  those of a tile that left the cache
  (`the_drawn_tiles_include_a_tile_no_longer_cached`).
- The model's assumptions bind the driver, and the test's doc comment
  states them: requests never fail or get cancelled, the source has data
  for every tile, nothing is evicted.

## Seen failing

Run the replay on the commit before the fix it guards and see it fail, then
pass on the fix (SKILL.md, stage 3). Without such a commit, plant faults in
the code it checks by hand and list each with whether it was caught in the
test's doc comment; a fault the model cannot see is listed too. A replay
that fails on a known bug carries the known-bug marker (test-management.md,
"Known bugs as markers, not deletions"); the fixing change removes it.

## Limits

The replay finds nothing the model leaves out. The hand-over model omits
camera motion and geometry (frustum, horizon, mixed cuts), budget and
eviction, failed and absent tiles, clamp-to-ground layers and request
cancellation; bugs there stay with the exploration
(`traversal_exploration_tests`).
