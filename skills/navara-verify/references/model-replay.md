# Replaying a Quint model against the real systems

A Quint model states a few rules over a small state; its random traces
cover the orderings of events, and a Rust test replays each trace against
the real systems, comparing their state with the model's after every step.
On a state of a few items, uniformly random traces reach orderings that an
exploration over real geometry lines up only with a dedicated macro action
(the root selected and loaded but not built while finer tiles are drawn).
It is a model-based T1 test (test-management.md, "Tiers") and runs in
`cargo test`.

## When it applies

The rules a change touches are a small state machine whose outcome depends
on the order of events (a hand-over, a lifecycle), and the code exists. The
model covers the ordering of events over a small state; the state
exploration (state-exploration.md) covers geometry, budget and failures
together, which the model leaves out. A subsystem can have both. A
plan-time model (plan-check.md) whose rules held is a starting point: keep
the chosen design, drop the alternatives.

The worked example is `crates/navara_vector_tile/src/tile/handover_model_tests/`:
`handover.qnt` (the model), `handover.<instance>.jsonl` (the committed
traces), `scene.rs` (the driver), `trace.rs` (reading the trace files and
the staleness checks) and `mod.rs` (the replay and the deep-run command).

## The model

- **Written from the rules, not the code's branches.** `handover.qnt`
  states its rule (a drawn area stays drawn until the tiles replacing it
  are constructed and reported rendered) as an invariant; a model read off
  the branches agrees with their bugs. `scripts/quint-traces.mjs`
  exits 1 when a trace breaks the invariant, so every committed trace keeps
  the rules, and a replay that matches the model keeps them too.
- **One instance per scope**, so one behaviour cannot mask a divergence in
  another: `allLevels`, and `belowRoot`, where the root is never selected.
- **`observation`s are the reachability probes.** The replay test holds,
  per instance, every observation and whether its traces must reach it
  (`OBSERVATIONS` in `mod.rs`). An observation the table does not list, or
  a required one no trace reaches, fails the test, so a new probe forces a
  decision.
- **Equality forces the open choices into the model.** Where the rules
  allow several outcomes, the model takes the implementation's choice; the
  model's header comment names each such definition (`joinsDrawnSiblings`).
  A change to that behaviour then changes the model too.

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
- The model's assumptions bind the driver, and `mod.rs` states them:
  requests never fail or get cancelled, the source has data for every
  tile, nothing is evicted.

## Committed traces

`scripts/quint-traces.mjs` runs the Quint the root `package.json` pins, on
its typescript backend, once per instance, and writes one JSONL file per
instance beside the model, or none when a run fails. The model's header
comment gives the command that regenerates them; the test needs neither
Node nor Quint. The first line of each file holds the model's SHA-256 (CRLF
read as LF), the Quint version, the backend, the settings and the
observation counts. The test fails:

- naming the regeneration command, on a stale file (the hash, the Quint
  version checked against the `package.json` pin, the backend or the
  settings differ) and on a truncated or missing one;
- on a file of an instance the table does not list, and on an unlisted or
  unreached observation.

A deep run generates traces from a new seed into another directory and
replays them through `NAVARA_HANDOVER_TRACES_DIR`; `mod.rs` gives the
commands. A failure names how many traces diverge and the shortest one:
its line in the file, the actions up to the step, and what differs.

## Seen failing

Run the replay on the commit before the fix it guards and see it fail, then
pass on the fix (SKILL.md, stage 3). A replay that fails on a known bug
carries the known-bug marker (test-management.md, "Known bugs as markers,
not deletions"); the fixing change removes it.

## Limits

The replay finds nothing the model leaves out. The hand-over model omits
camera motion and geometry (frustum, horizon, mixed cuts), budget and
eviction, failed and absent tiles, clamp-to-ground layers and request
cancellation; bugs there stay with the exploration
(`traversal_exploration_tests`).

quint-connect also drives Rust from a Quint model, but fixes the seed at
compile time, neither saves nor shrinks failures, and runs whatever `quint`
is on `PATH`, so the replay is written here. ref: https://crates.io/crates/quint-connect
