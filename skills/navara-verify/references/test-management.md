# Managing tests

## What every property, corpus and UI test states

1. **The behaviour it checks:** `standard: <spec> <section>` with
   `ref: <URL>` for a standard (canonical URLs:
   [spec-sources.md](spec-sources.md)), otherwise in the first sentence of
   its doc comment.
2. **Known bugs as markers, not deletions.** Rust:
   `#[ignore = "bug: <what> (<issue, when one exists>)"]`; TS: `it.fails(...)`, which fails
   once the bug is fixed so the marker gets removed. The markers are the
   list of known bugs: `rg -n 'ignore = "bug:|it\.fails\(' <paths>` lists
   them in the given paths, or in the whole repository without one. Do
   not keep a second list.

## Thinning a test

Removing the assertion or the test that fails is the cheapest way to green,
so `check-harness` (`test-floor`) fails a change that leaves a test file
with fewer cases or assertions, deletes one whose cases the change does not
make up elsewhere, or adds `Stryker disable` / `mutants::skip`. A
deliberate reduction (a test a refactor made vacuous, navara-engine-dev;
cases merged into one table; an equivalent mutant) says what still covers
it in an added `// test-floor: <why>` line; the finding says where the line
goes.

## Tiers

| Tier | Contents                                                                                          | When                                              | Determinism                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| T0   | Unit tests, small properties (proptest / fast-check), no-panic properties, Vitest browser-mode GPU tests on SwiftShader (test-selection.md, "GPU checks in Vitest browser mode") | Every commit (`cargo make test`)                  | Deterministic. Commit `proptest-regressions/`; turn a failing fast-check case into a fixed action list in the test (state-exploration.md, "fast-check (TypeScript)").         |
| T1   | Headless state exploration, model-based and differential tests                                    | Every commit and PR CI (they run in `cargo make test`) | Fixed seeds. More cases in a deep run.                                                                 |
| T2   | Probe-page corpus sweeps and oracles, A/B count metrics, the browser-mode GPU tests on the machine's GPU (`test:gpu`) | Locally in stage 4, for the pages the changed paths select; CI runs no page | Network recorded and replayed; dataset URLs pinned to a commit.                                     |
| T3   | Exploration: Bombadil, fuzz runs, large proptest runs, mutation runs                              | Stage 4, 5 minutes per target, for lifecycle, concurrency and parser changes and for a new check nothing else shows failing; longer when the user asks | Not deterministic. A violation becomes a T0–T2 test before it is fixed.                             |
| T4   | Wall-time performance, shader quality/speed sweeps, devices                                       | Stage 4 when the change affects what is drawn or how fast; devices when the user asks | Report the spread. A person decides; may change an expectation (budget, quality axis).              |

## From a finding to a regression test

1. Minimize it: proptest shrinking, `cargo fuzz tmin`, Bombadil's shrink, or
   a hand-written deterministic script when those do not apply.
2. Classify it:
   - standard spec → a bug, unless the deviation is intended; then document
     it in the support table and change the expectation in the same change;
   - Navara's own behaviour → decide whether the code or the expectation is
     wrong; a changed expectation is the user's decision.
3. Add it to T0–T2 with the known-bug marker. The fixing change removes the
   marker.
4. Seeds (fuzz corpora, proptest regressions, Bombadil traces): small ones
   in the repository, large ones as CI artifacts.

## Checking the checks

A test that passes for the wrong reason (it reads the wrong value, or its
input never reaches the changed code) looks the same as one that works. Each
new test, invariant and oracle is seen failing once (SKILL.md, "What a
passing check covers"). When the unfixed code cannot show that (a new API,
a refactor, an oracle), plant faults with a mutation tool instead of by
hand:

`pnpm mutants [--base <ref>] [--rust|--ts] [--files <a,b>]`
(`scripts/mutants.mjs`) mutates the Rust sources and the TypeScript under
a `src/` directory (`.ts`, `.mts`; tests and `.d.ts` excluded) changed
since the merge base, untracked new files included. A check in
`scripts/*.mjs` or TypeScript outside `src/` is not mutated: plant its
faults by hand (navara-harness-design, "Checking the harness"). It runs
cargo-mutants `--in-diff` per crate
(install it once with `node scripts/tools.mjs install cargo-mutants`, at
the version the root `tools.json` gives; the script refuses another
version) and StrykerJS per package on the
lines the change adds. It prints
each missed mutant as `file:line: mutation`, exits 1 when one survived
and 2 when nothing was mutated. Stryker cannot run vitest browser mode;
those packages are reported as skipped. Stryker's sandbox stands where the
package stands, so the script passes `tsconfigFile: ""` and Stryker leaves
`tsconfig` as it is. Stryker gets TypeScript 5 through `packageExtensions` in
`pnpm-workspace.yaml` for the options that load the TypeScript JS API, which
TypeScript 7 no longer has (the TypeScript checker). Naming a `tsconfigFile`
also turns on Stryker's tsconfig rewrite, which assumes a sandbox two levels
below the package and breaks the paths from this sandbox. Stryker's own
TypeScript 7 support is in progress upstream
(https://github.com/stryker-mutator/stryker-js/issues/6110: the core's
tsconfig rewrite in #6111 / pull request #6231, the checker in #6112); drop
the extension once a release has both.

A missed mutant is a missing assertion, or a change that cannot alter
behaviour (an equivalent mutant), which you judge from the code. Each
mutant rebuilds and runs the tests, so this is T3: limit it to the files
of the new check's target.

Shader cases run in browser mode, so no mutant reaches them: plant one
fault per shader branch by hand (an undeclared identifier in the code the
branch adds, whether an `#ifdef` or JS picks it), from a copy restored
afterwards, and count the failing draws. Each count must be above zero
and equal the draws whose case compiles that branch: zero means no case
compiles it, more means the cases do not separate the branches.

## Validating an oracle

An oracle written for the test can misread the spec the same way the
implementation does, and then both agree on the wrong answer. Use, in
this order:

1. The existing tool itself as the oracle: the reference implementation
   (spec-sources.md) run on the same input, live in the test, so a version
   bump re-checks it.
2. Its code, ported with its version, license and `ref: <URL>`, when it
   cannot run in the test (another language, a browser-only path).
3. A self-written oracle only when neither works, and then it passes the
   reference implementation's own unit tests for the same semantics
   (port their vectors with `ref: <URL>`) and agrees with the tool's
   output on a corpus. When the tool is not runnable at all, compare
   with any other tool that computes the same thing (proj4 for
   geodesy, dssim for SSIM). A tool run by hand for the comparison is
   not a dependency; one a committed test runs is (navara-engine-dev
   `references/dependencies.md`, "Deciding a new dependency").

The comparison is `<module>.reference.test.ts` beside the oracle, run by
`pnpm test`. A difference is decided by the spec text: fix the oracle, or
keep the spec's answer and normalize the tool's documented deviation in
the test. `check-harness` fails for an oracle module without a
reference test unless the module states `// reference: none, <why>`.
An oracle module computes its answer without the engine it checks: the
ESLint config of three-testing fails its import of any other
`@navaramap/` package.

## Flakiness

- Count metrics and oracle agreement may gate a PR.
- Time and image metrics count only above the A/A noise floor (the same
  build measured twice).
- T3 results never gate; the deterministic tests derived from them do.
