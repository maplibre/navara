# Headless state exploration of the real systems (tier 1)

Also called an integration property test: the real plugins of one subsystem
run together in one app, and generated event sequences replace hand-written
scenarios. It stops at the process boundary; the WASM/JS side is checked on
pages (navara-page-testing).

Random sequences of outside events drive the real systems headlessly;
invariants are checked after every step and once the state settles. It finds
ordering bugs that hand-written scenarios miss (a pass that lags one frame, a
completion that lands after a delete), because nobody writes the scenario
"deliver tile 3, move the camera, fail tile 1, traverse twice".

## When it applies

Any code where both hold — not only tile traversal:

- state survives across frames or calls (selection, caches, pools, ledgers,
  handle registries, mirrors of another side's state), and
- events that change it arrive in an order the code does not control
  (fetch/decode completions and failures, cancellation, deletes, budget
  pressure, camera and config changes, several layers or views).

Examples: tile selection and swap (vector, terrain, 3D Tiles), layer and
source lifecycles with their memory pools, BufferStore handles mirrored in
JS, job dispatch with abort, drape-source hand-over, deferred feature adds.

## Pattern

1. **Real systems, mocked edges.** Build a Bevy `App` with the production
   plugins under test (Rust), or the real class (TS). Mock only what crosses
   the process boundary: the source (fetches), the frontend (construct,
   report, abort), the clock. Where the frontend's side of the contract
   lives in a crate the test cannot use, re-implement only its observable
   contract and name the function it mirrors, so a change there is found.
   A mocked edge has every side effect the real one has on shared state
   (the registries and caches it fills), not only its return value: a mock
   that skips one hides the bugs that depend on it. Run every production
   system that gates the behaviour, not only the ones under test (memory
   pressure and the load gate, frame-start resets): a model of a gate in
   the test misses the states the real one reaches.
   Run the schedule single-threaded so system order is deterministic. Two
   systems whose order a rule depends on need that order in the code
   (`.chain()`, `before` / `after`); otherwise the test's fixed order hides
   that production has none.
2. **Actions = everything the outside world can do**, as a small enum:
   camera/config changes, each kind of completion and failure, lifecycle
   operations, budget pressure, and the frame tick (`Frame`). Generation
   decides what is found far more than the harness does:
   - **Valid by construction:** a `Slot(n)` action adds a layer when slot
     `n` is empty and deletes it otherwise, instead of add/delete actions
     that are no-ops half the time.
   - **Name what fails, not an index:** `Fail(path)` makes that path fail
     now and on every later request, so the settled target is computable
     and the counterexample reads `Fail("c1a.glb")`, not `Fail(41)`.
     Completions of whatever is outstanding stay indexed (`Deliver(i)`):
     the test cannot know them in advance.
   - **A macro action for deep states:** a state needing several frames
     with deliveries in between (a tile drawn, then pooled, then its layer
     deleted) is rarely lined up by single random steps; add one that
     runs several frames answering every fetch (`Load`). Keep the single
     steps too: a bug that needs a completion in the same
     frame as a delete is found only by them.
   - **No kinder than the real edge:** whatever the real transport can do
     is an action, such as a completion delivered twice, late, or after
     its abort or delete, and a request that fails after it once
     succeeded. A restriction of the generator names the guarantee that
     makes it valid (SKILL.md, "What a passing check covers"). The mock
     knows what is outstanding only from the events it received, as the
     real frontend does: answering only what the app still marks pending
     or alive hides the answers that land after the app dropped a request
     and before its abort arrives.
   - **Not only from an empty app:** start some cases after earlier
     activity (IDs that do not start at zero, a pool already holding
     tiles, another layer loaded), since a reused app reaches states a
     fresh one does not.
3. **Two kinds of invariant.**
   - *Every step*: properties that hold in every reachable state (no handle
     both freed and referenced, ledger totals equal the sum of entries,
     nothing of a deleted layer drawn).
   - *Once settled*: drain the world (deliver everything outstanding, tick
     until nothing changes), then compare the result with an **independent
     expectation model** — a few dozen lines that compute what the rule says
     the result must be (the tiles the SSE rule selects, the resources a
     layer set must hold) without calling the implementation's helpers.
     Where the rule refers to history (the tiles drawn when a tile
     failed), the test observes the app at the event the rule names and
     passes that in; reading the app's output is not calling its helpers.
   - *Drawn* is what the frontend reported: features active and reported
     rendered, over every feature the mocked frontend built, including
     those of a tile that left the cache. The engine's activation flag
     alone cannot tell a hand-over gated on construction from one gated on
     the report, so an invariant reading it passes either.
4. **proptest** (Rust) or `fc.commands` (fast-check, TS) generates 0–32
   actions (up to ~48 when lifecycles need setup); 128 cases at tier 1,
   more in a deep run via `PROPTEST_CASES`. Drive a `TestRunner` by hand (not
   the `proptest!` macro) so the run can end with the reachability check,
   and fix the seed unless the environment sets one:
   `if env::var_os("PROPTEST_RNG_SEED").is_none() { config.rng_seed = RngSeed::Fixed(PR_SEED) }`,
   with `source_file: Some(file!())` so a failure is saved in
   `proptest-regressions/` and replayed first. A seed reproduces only under
   the same proptest version and the same generator: keep the exact pin,
   and before changing a `prop_oneof!` action's weight, or adding or
   removing an action, turn each saved seed's shrunk case into a
   deterministic test (`regressions.rs`, below) and remove the seeds, which
   would then generate other cases. Shrinking gives the minimal
   counterexample.
5. **Reachability probes.** Record which interesting states the cases
   reached (drawn, pooled, evicted, deleted while drawn, deleted while
   pooled, failed for good) and fail the exploration when one was never
   reached: an invariant over a state no case reaches passes vacuously.
   Count how many cases reach each state, not only whether one did: a
   probe reached by 1–2 of 128 cases passes the fixed PR seed and fails
   random seeds of a deep run. Print the count per state on every run,
   fail below a minimum count rather than only at zero, and fix a low one
   with generation (a macro action), not with more cases; the target is
   ≥9 of 10 random seeds meeting the minimum. When reviews keep
   finding edge cases in a state the probes do not list (a code path, an
   input kind, a budget running out), add the actions and a probe for that
   state before fixing the next finding; otherwise each review finds one
   more.
6. **Known bugs become their own tests, and the exploration masks them.**
   Each minimal counterexample becomes a deterministic test with the
   known-bug marker (test-management.md). The exploration then skips only
   that bug's exact symptom, one mask per bug (an enum, removed together
   with the marker), so it keeps searching for new ones instead of stopping
   at the first known failure. When two bugs leave the same settled state
   (a fixed one and a known one), mask by the event that led there,
   recorded per pass, not by the state. An environment switch that unmasks them
   (`NAVARA_UNMASK_KNOWN_BUGS=<Name>,…|all`) shows whether the exploration
   still finds each one. An unmasked run saves its counterexample in
   `proptest-regressions/`; delete that line before committing, or every
   masked run replays it.
7. **Each invariant states its rule** in the exploration's doc comment,
   relaxations and their reasons included; its failure message starts
   with its name, the plan's model rule's when one exists (plan-check.md).
8. **Each invariant is seen failing once:** on the unfixed code, with a
   known bug unmasked, or on a planted fault (test-management.md,
   "Checking the checks"). An invariant that nothing makes fail may be
   reading the wrong state.

### fast-check (TypeScript)

fast-check is the TypeScript counterpart of proptest, and the same rules
hold. Use it for the properties and explorations of TypeScript code
(TS-only state such as material patches, descriptor lifecycles, caches):

- **Declare it once**, pinned exactly in the root `package.json`
  `devDependencies`, which every workspace package resolves; a package does
  not declare it again.
- **Actions are plain values.** Generate `fc.array(action, { maxLength: 32 })`
  of tagged records (`{ kind: "Frame" }`, `{ kind: "Hook", target: 1, hook:
  "broken" }`) and apply them yourself in `fc.property`, so a
  counterexample prints as a list that can be pasted into a test.
  `fc.commands` with `fc.modelRun` fits a small pure model only, as
  `proptest-state-machine` does; a model replayed against the real code is
  model-based.md.
- **Fix the seed and the run count unless the environment sets them:**
  `seed: Number(process.env.FC_SEED ?? PR_SEED)`,
  `numRuns: Number(process.env.FC_NUM_RUNS ?? 128)`. A deep run sets
  `FC_NUM_RUNS` (and a random `FC_SEED`) the way `PROPTEST_CASES` does.
- **Await `fc.assert`,** also with a synchronous predicate: it returns a
  promise. Without the `await` the test itself passes, and a failure shows
  only as an unhandled rejection of the run.
- **End with the reachability check** in the same test, after `fc.assert`
  returns, from counts the property recorded per state (step 5).
- **Nothing is saved for you.** A failure prints the seed, the `path` and
  the shrunk counterexample. Turn the shrunk action list into a
  deterministic test before fixing the bug: a `describe("regressions")`
  block with one named test per bug that applies the fixed list. A
  `{ seed, path }` replay reproduces only under the same fast-check version
  and the same arbitraries, so the pin and weight rules of step 4 apply.

`proptest-state-machine` has no hook after the last case for the
reachability check; it fits a small pure model (a cache, pool or allocator
API) whose reference state can generate every valid next step.

`crates/navara_cesium3dtiles/src/lifecycle_tests/` is the reference layout:
`steps.rs` (actions, weights, apply), `explorer.rs` (app, mocked edges,
invariants, reach states), `expectation.rs` (independent model),
`scene.rs` (test data), `exploration.rs` (runner and seed) and
`known_bugs.rs` (masks and ignored tests); `mod.rs` documents the rules
checked, how to run a deep run, and how to retire a bug. Each fixed
counterexample goes into `regressions.rs` as a fixed action sequence, one
named test per bug (`crates/navara_vector_tile/src/tile/traversal_exploration_tests/`
has one). The saved failures in `proptest-regressions/` are found by the
runner's `source_file`: when the runner moves, move its regressions file
to the matching path, or the saved failures stop replaying.

Reuse a subsystem's existing test scene before writing one: for vector
tiles, the helpers of `keep_drawn_descendants_tests` in
`crates/navara_vector_tile/src/tile/system.rs` (`setup`, `MockSource`,
`traverse`).

## Deciding on a counterexample

- An every-step invariant fails only transiently and holds once settled:
  decide with the counterexample whether the rule is "holds once settled"
  (reword the rule, move the check) or the transient state is a visible bug
  (keep it, fix the code).
- The settled result differs from the expectation model: either the code is
  wrong, or the rule changed on purpose. In the latter case update the model
  and the rule in the doc comment together, with the user's approval.
- Fixing the counterexample of one rule makes the same sequence break
  another rule: the rules disagree. Check whether the old code reaches the
  second failure with a longer sequence, mask it as a known bug, and take
  the rule decision to the user.
- Several ways to fix it: apply each candidate and run the counterexample's
  named test and the exploration before choosing. A fix read off the code
  can cover only some of the paths that reach the state.
- Keep the expectation model independent: an oracle that calls the code it
  checks agrees with every bug. `check-harness` fails for an
  `expectation.rs` that reaches its crate or another workspace crate; a
  path it must share (the system's own input type) is named with its
  reason on a comment line `// oracle-independent: <root>[, <root>...]: <why>`.

## Limits

It complements hand-written tests; it does not replace them (it misses bugs
needing a precise geometry or a long setup). Cross-crate wiring and policy
(a key derived on two sides) needs an integration test or one shared
function instead. At the UI level the same properties run as Bombadil
specs on probe pages (navara-page-testing).
