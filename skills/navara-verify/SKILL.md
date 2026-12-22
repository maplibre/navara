---
name: navara-verify
description: >
  Staged spec, plan, test and verification workflow for changes to Navara
  itself. Use when planning a feature or fix, choosing which tests to write
  or run, verifying a change before a PR, checking a diff's tests and spec
  tags against the stages, judging what a passing test or model proves, or
  handling a failing, unrelated or ignored test. Not for coding rules
  (navara-engine-dev), reviewing your own finished change
  (navara-code-review) or making a page measurable (navara-page-testing).
---

# Verifying changes to Navara

Problems get cheaper the earlier they are caught: a contradiction in the
specification costs a sentence at plan time and a redesign after the code
exists. So the checks are staged — cheap reasoning first, heavy runs last —
and each stage narrows what the next one has to run.

## Two kinds of specification

| | Standard spec | Navara's own behaviour |
| --- | --- | --- |
| What | Formats and algorithms defined outside Navara (3D Tiles, glTF, CZML, MapLibre Style Spec, WGS84 geodesy, …) | Navara's design (traversal, resource release, `idle`, evaluation, quality presets, budgets, …) |
| Status | **Followed.** Navara cannot change it | **A hypothesis** the implementation is built on; verified and improved |
| Specification and oracle | Spec text, official sample corpora, reference implementations | Its tests and models: unit and property tests, state explorations and their expectation models, model-based tests |
| A failing test means | A bug, unless the support table documents the deviation | A bug **or** a wrong expectation: decide which, with the user when the expectation changes |
| Deviations live in | The support tables (`docs/src/content/docs/**`; how to write them: the supported-maplibre-status skill) | The test itself: a relaxed expectation says why and when to restore it |

A test reads as its spec: its name or the first sentence of its doc
comment states the behaviour it checks. A criterion, test or finding on a
standard is tagged `standard: <spec> <section>` plus `ref: <URL>`, naming
the spec that requires the behaviour, not the one the input comes from:
rejecting a size the reference implementation does not accept, so the
engine does not crash, is Navara's own behaviour. Knowledge no test can
cover (GPU, driver, platform) is a navara-engine-dev coding rule.

## What a passing check covers

A check proves only what its rule, its model and its inputs say. Formally
verified systems still fail in the gaps between those and the running
code (ref: https://formalverification.fail/). Before calling a criterion
verified, go through the gaps:

| Gap | How it fails | Check |
| --- | --- | --- |
| The rule vs. the intent | The rule also holds in a bad state: it reads the wrong variable, is true of every state, or checks a total where each step of a sequence matters | See it fail on a state it must reject: the unfixed code, a rejected design alternative, a hand-built bad state, or a planted fault (test-management.md, "Checking the checks") |
| Assumptions | A guard, a generator restriction, a mocked edge or a fixed start state rules out inputs the real system gets (a completion delivered twice or after an abort, IDs that do not start at zero) | Name the real guarantee behind each one. Run once without it and look at what it hid |
| Model vs. code | The model makes atomic or ordered what the code interleaves (systems with no explicit order, an `await` between two steps); a dev build or f64 CPU math behaves unlike the release build or f32 shader math | Point each atomic step and order to the code that enforces it, and check on the build that ships |
| Boundaries | Each part passes alone, and the bug is in the glue (WASM bindings, the TS wrapper, event conversion) or in two subsystems together | Say what the check runs for real and what it mocks. A rule that spans parts runs them together, in one app or on a page |
| The checker | Nothing was checked (zero tests, a state no case reached, a tool that prints the same output on pass and fail), the oracle shares code with what it checks, or a self-written oracle repeats the implementation's misreading of the spec | Count what ran, keep reachability probes, take the verdict from the exit code, keep oracles independent, and compare a self-written oracle with an existing tool (test-management.md, "Validating an oracle") |

The report gives each claim its scope: what ran for real and what was
mocked, the domain sizes and seeds, the assumptions, and the
configurations it ran on (desktop or a device, release or dev WASM, depth
mode, `quality` level).

## Tools before prose

`scripts/check-harness.mjs` (`pnpm check:harness`, part of `cargo make
lint`) checks the test conventions of this skill: property, exploration
and known-bug tests read as their spec, skips carry a reason, expectation
models do not reach their crate and each oracle module has a reference test,
proptest regressions are tracked, a change does not thin or delete tests
or hide a mutant without a stated reason (test-management.md, "Thinning a
test"); it also lists the existing tests and models a change alters. The lint
step itself keeps TS oracles and models from importing the code they
check (ESLint) and a Rust `#[ignore]` without a reason out (Clippy). Their
failures are fixed, not argued with. A convention you find yourself
checking by reading goes into the script (navara-harness-design, "Prose or tool").

## Stages

Copy the stages into the todo list (an agent without a todo tool keeps the stage list in its plan and updates it in each report). Keep a stage that does not apply and mark
it `n/a: <reason>`; do not drop it silently.

### 1. Request → plan — gate: user approval

1. Restate the request as testable success criteria, each naming the
   behaviour and the test (kind and tier) that will check it. A criterion
   that changes what an existing test or model expects is marked as a spec
   change for the user's approval.
2. Look up what already constrains it: the support table rows and the
   sources ([references/spec-sources.md](references/spec-sources.md)) of
   the standard specs involved, and the existing tests and models of the
   systems the change touches. A spec missing from spec-sources gets a row
   in this change. For a standard spec, look up the reference
   implementation's unit tests for the feature: the cases ported from them
   are conformance tests
   ([references/test-selection.md](references/test-selection.md)), each set
   a criterion row with the cases left out and why. The plan names what it
   read.
3. List assumptions and what is out of scope.
4. List the **open decisions**: each design choice the user owns (public API
   shape, what a test should expect, trade-offs between criteria), with the
   options and your recommendation, and what a caller of the public API
   sees under each option. Recommend an API shape by
   navara-engine-dev [references/api-design.md](../navara-engine-dev/references/api-design.md). Often this is the most important part of
   the plan. One row per option, every cell filled:

   | Decision | Option | What a caller sees | Public API changes? → api-design.md section | Differs from the standard? → support table row | Recommended |
   | --- | --- | --- | --- | --- | --- |

   An option that rejects or limits what a standard accepts adds the
   support table row change to the criteria; "no" in either column is an
   answer, not a blank.
5. List stages 2–6 with what each will run, or `n/a: <reason>`.

   The criteria go in a table whose columns are filled for every row, kept
   behaviour and docs rows included; an empty cell is a gap the user sees:

   | # | Criterion | `standard: … ref:`, or "own" | Test kind (test-selection.md) | Tier | Spec change: the existing test or model whose expectation it changes, or "none" |
   | --- | --- | --- | --- | --- | --- |

   Every change the plan proposes outside the code (a spec-sources row,
   a support table row, a docs page) is a criterion row too, so dropping
   it later shows up as a deviation.

   Under it, `Read:` lists the spec-sources rows, support table rows,
   tests and models, the reference implementation's unit tests for the
   feature (files at a pinned commit, or `reference tests: none, <why>`)
   and, when an option changes the public API, api-design.md sections the
   plan relied on.
6. **Present the plan and end the turn**, written in the language the user
   writes in. Do not start stage 2 until the user approves it in a later
   message. A delegated agent whose brief says the
   user approved the scope records that and continues to stage 2.

### 2. Implementation plan with a contradiction check

1. Check each design decision against the cited spec clauses, the support
   table, the touched tests and models, and the plan's criteria. Name every
   conflict and how the plan resolves it. Place each piece of logic: Rust
   by default, TypeScript only under an exception navara-engine-dev names
   ("Logic goes in Rust"), stated in the plan. For each pass over engine
   objects the design adds, state what it iterates and how often it runs
   (navara-engine-dev, "Design for how many objects a path touches").
2. If the design keeps state across frames, receives asynchronous completions
   in any order, owns resources across systems (pools, caches, handles,
   workers), or coordinates several actors (layers, views, workers), check
   its rules against every ordering of events:
   - the subsystem already has an exploration test → add the new events as
     actions and the new rules as invariants, and watch them fail on the
     current code;
   - the code exists but has no exploration test → plan one as the tier-1
     test ([references/state-exploration.md](references/state-exploration.md)),
     starting from the rules this change touches;
   - no code yet, or design alternatives to compare → a throwaway model
     run as a fast-check property, with the rules checked after every
     step → [references/plan-check.md](references/plan-check.md);
   - the rules are a small state machine whose outcome depends on the
     order of events (a hand-over, a lifecycle) → a model in the code's
     language, replayed with it against the real systems →
     [references/model-based.md](references/model-based.md). The model
     covers the ordering of events over a small state; the exploration
     covers geometry, budget and failures together, so a subsystem can
     have both.

   A counterexample from the rules themselves is a spec-level problem:
   change the design, or propose the expectation change. A pass is read against
   "What a passing check covers": every guard the model gained is a
   guarantee the plan now asks of the implementation.
3. Write the test plan: for each criterion, the test kind from
   [references/test-selection.md](references/test-selection.md) and its tier.
4. **If the check changes what a test or model expects beyond what stage 1
   approved, or resolves a contradiction by a choice the user has not seen,
   present it and end the turn.** Otherwise continue.

### 3. Implement with tier-0 tests

- Write the test before the code when the criterion admits one: a property
  when an oracle independent of the implementation exists, examples when
  only known answers do (test-selection.md, "Property first"). For a fix,
  watch it fail on the unfixed code first: a test never seen failing
  proves nothing. Keep the failing assertion line for the report.
- Bring in only the tests that cover the criteria. A test file from another
  branch or worktree is ported in part; the rest is out of scope.
- A narrower test than the approved plan (a smaller input range, a tier
  dropped, a planned test replaced by another kind) is a deviation: report
  it with the reason.
- A new API has no old behaviour to fail on: before the change its test
  fails only because the export is missing. Record that, and let the
  evidence rest on an oracle independent of the implementation
  (test-selection.md). A test for a review finding fails on the commit
  before that finding's fix.
- Run the edit loop, then the change loop, of
  [references/iteration.md](references/iteration.md): focused tests, then
  the affected set at a fixed seed. Heavy runs wait for stage 4.
- Once the change loop passes, start the review (stage 5) before stage 4.

### 4. Final verification — narrowest and cheapest first

Tier numbers name the kind of test (test-management.md, "Tiers"), not the
run order: tier 4 runs before tier 3, which is time-boxed exploration.

1. All tier-0: the final loop (iteration.md), which runs AGENTS.md's four
   commands and the CI steps the diff can affect. The support table rows
   of what the diff changed state what the code now does.
2. Tier 1 for systems with frame-spanning state: the headless state
   exploration ([references/state-exploration.md](references/state-exploration.md)),
   model-based and differential tests.
3. Tier 2, integration on the pages
   [references/verify-pages.md](references/verify-pages.md) selects: first
   in the user's Chrome through the probe (navara-page-testing, "In the
   user's Chrome"), then on a probe page the CLI's dataset sweep and
   oracles, and for GPU work the A/B count metrics. Without the extension,
   drive the page with Playwright (reading `window.__navaraProbe` when the
   page has one) or check by hand, and say which in the report.
   The Vitest browser-mode GPU tests run here too when the diff touches
   what they cover ([test-selection.md](references/test-selection.md),
   "GPU checks in Vitest browser mode").
4. Tier 4 when the change affects what is drawn or how fast: A/B images,
   GPU time, the shader quality sweep (navara-shader-quality). Runs on a
   device only when the user asks.
5. Tier 3 last, time-boxed to 5 minutes per target unless the user sets
   another limit: UI property tests (Bombadil) and fuzzing when the change
   is to a lifecycle, concurrency or a parser, and a mutation run
   (`pnpm mutants`) for a new check that nothing else shows failing
   (references/test-management.md, "Checking the checks"). A regression
   test seen failing on the unfixed code covers the bug it reproduces, not
   the branches the fix adds (a new guard, an error path): each of those
   needs a test seen failing when it is removed, by `pnpm mutants --files`
   (Rust, and TypeScript under `src/`) or by hand (anything else, such as
   `scripts/*.mjs`). Turn any violation into a deterministic test
   before acting on it. Longer runs are the deep loop, on request.

When a tier fails, fix it and rerun as iteration.md "Rerunning after a
fix" says.

### 5. Independent review

Once stage 3 passes, start a review from a fresh context in the
background and run stage 4 while it reviews; act on every finding
(navara-code-review, "When"). Fixes go back through the edit and change
loops, and the final loop reruns as navara-code-review "When" says; a
finding that
needs a decision goes to the user.

### 6. Report

The plan's criteria table, extended and filled for every row:

| # | Tag | Test kind | Command | Ran at (commit, tree) | Tests ran | Failing before the fix (assertion) | Branches the fix adds, each seen failing when removed (mutant or by hand) | Result | Scope of the claim |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

"Ran at" names the code the row's evidence came from: the line `node
scripts/ran-at.mjs [--dir <worktree>]` prints for the checkout it ran in,
`<HEAD> clean` or `<HEAD> diff <id>`, with `<id>` naming the working tree's
content, untracked files included. Computed by hand, the id differs with
the reader's git configuration, and `git add -N` writes the index other
agents in a shared checkout use; the script does neither. Rows with
different ids ran on different code: a row from before the last edit is rerun or keeps the
reason it still holds (iteration.md, "Rerunning after a fix"). A path in
`git status --short` that is not part of the change voids the row: another
agent's or session's edit was in the tree, so rerun it in a worktree that
holds only the change.

A run that executed zero tests is a failure, not a pass. The scope says
what the evidence covers ("What a passing check covers"): one sampled
point is not "the same mesh". Give the number per package and per crate
that has test files (`cargo test` prints one `test result:` line per
test binary), not "all passed" or one workspace total: a package without any
(`No test files found`) is not part of the count. When the test calls an
API the fix adds, say how it was seen failing (the old path it drives, or
"missing export" plus the independent oracle). Then a `Deviations from
the plan` list, compared item by item with the approved plan, "none" when
empty.
Include the output of the known-bug marker search over the touched paths,
also when it is empty. List skipped tiers with the reason, unrelated
failures with where they are marked, and each review finding with what
was done about it.

## Reviewing a change

For a diff in progress or a PR, check it against the stages it should have
passed. Before running anything of a diff someone else wrote (who counts:
navara-code-review step 0), run the preflight of navara-code-review ("Before running or reading the change"):
the tests run the change's code.

1. Changed paths → pages ([verify-pages.md](references/verify-pages.md)):
   were they checked, and did a pick check hit a feature?
2. Every `standard:` tag names a spec section, and every test states its
   behaviour in its name or doc comment; the test asserts what it states.
3. The diff's characteristics → the test kinds
   [test-selection.md](references/test-selection.md) requires. A missing
   kind is a finding.
4. The support table rows of the touched code agree with the diff (a part
   of a standard left unsupported is a row), and behaviour the design
   relies on has a test. Each entry of check-harness's list of existing
   tests changed is a spec change for the user (an Ask row), unless the
   change says why it is not (a refactor that keeps the expectation).
5. Each new check was seen failing, and each claim states its scope ("What
   a passing check covers"). A mock, guard or generator restriction with no
   named guarantee behind it is a finding.

## Failures you did not cause

- **Unrelated to the change:** do not fix it in this change. Mark it as a
  known bug where it fails, with the marker of
  [test-management.md](references/test-management.md) ("Known bugs as
  markers, not deletions"), and list it in the report. When the base itself fails CI, so
  that every branch is red, the fix is its own PR instead (with the user's
  approval), and the branch is updated once it lands.
- **A generated property fails for an unrelated reason:** shrink the
  counterexample into a deterministic test with the known-bug marker, and
  keep the generator from producing that shape (a comment names the
  marker). Marking the whole property loses its coverage of every other
  shape. A fixed-seed differential test that turns red when the reference
  implementation's version changes is such a failure.
- **Previously ignored and related:** before stage 4, list the markers in the
  touched code (the search in test-management.md, "Known bugs as markers,
  not deletions", over the touched paths). If one
  exercises the same function, system or data path the change already
  modifies, and the change fixes it or can with the same edit, fix it and
  remove the marker. Otherwise leave it.
- **A test or model fails because its expectation is wrong:** do not loosen
  it on your own. Propose the change with the counterexample or
  measurement behind it; once approved, change the test, the model and the
  code together. A relaxed expectation says in the test why and when to
  restore it.

Details (test metadata, tiers, from discovery to regression test, flakiness):
[references/test-management.md](references/test-management.md).

## Rationalizations

| Thought                                                      | Rule                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| "The design is simple; a model is overkill."                 | Stage 2's criteria decide, not the size of the diff. Extending the exploration test or a 100-line model property takes minutes. |
| "Run everything again to be safe."                           | Rerun what the edits since the last pass can affect; the same seed on the same code gives no new information. |
| "The standard-spec test is too strict; relax the expectation." | Change the code, or document the deviation in the support table in the same change.        |
| "Tests passed." (none ran, or the wrong package ran)         | Report the count. Zero is a failure.                                                        |
| "The model / exploration passes, so the design is verified." | It holds under its assumptions and for what it ran. Name them in the report.               |
| "It is flaky; rerun until green."                            | Measure the A/A noise floor; only differences above it count.                             |
| "I'll fix this unrelated failure while I'm here."            | Mark it and report it; it is not this change's scope.                                     |
| "Heavy checks can be skipped; the unit tests pass."          | Tier choice follows the code's characteristics; record `n/a: <reason>` if one truly does not apply. |

## References

- [iteration.md](references/iteration.md) — the edit / change / final / deep loops, rerun rules and seeds; read before stage 3.
- [test-selection.md](references/test-selection.md) — code characteristic → test kind; read when writing the test plan.
- [plan-check.md](references/plan-check.md) — a model property at plan time; read when stage 2's criteria hold.
- [model-based.md](references/model-based.md) — a model replayed against the real systems; read when stage 2 chooses it.
- [state-exploration.md](references/state-exploration.md) — headless exploration of real systems; read when writing tier 1.
- [test-management.md](references/test-management.md) — test metadata, tiers, regression flow, flakiness.
- [verify-pages.md](references/verify-pages.md) — choosing the pages to check (`pnpm pages:for`), pick checks, probe pages.
- [spec-sources.md](references/spec-sources.md) — where each standard's text, corpus and reference implementation live; grows with the specs changes touch.
- [examples/tiles3d_lifecycle.test.mjs](references/examples/tiles3d_lifecycle.test.mjs) — a plan-time model comparing three designs.
