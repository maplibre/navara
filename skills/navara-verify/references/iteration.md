# Running the loops efficiently

Running a check again on the same inputs with the same seed gives no new
information. Each loop below runs only what the edits since its last pass
can have changed, and new search (random seeds, long runs) happens once per
deep run the user asks for instead of on every edit.

## The loops

| Loop | When | What runs | Cost (warm, 16 GB M-series Mac, measured 2026-11; the order of magnitude is what holds) |
| --- | --- | --- | --- |
| Edit | every edit | the focused test (`cargo test -p <crate> <filter>`, `pnpm --filter <pkg> exec vitest run <file>`) and, for a TS edit, the package's `pnpm type-check`; for frame-spanning state, the subsystem's exploration test at `PROPTEST_CASES=32` | 13 s after editing a low-level crate, under 1 s unchanged |
| Change | end of stage 3 | the affected set: `cargo test --workspace --all-targets --all-features` (compiles the dependents), `pnpm --filter "...{./web/**}[<base>]" test`; exploration tests at the PR case count and fixed seed | Rust 17–23 s to rebuild + 10 s to run; web ≤ 40 s |
| Final | once in stage 4, and alongside each review fix round as navara-code-review "When" says | AGENTS.md's four commands one after another, in the order `format`, `lint` (both write files), `build-example`, `test` (it reads the packages `build-example` builds), never two at once ("Reading the result": each runs `pnpm i`); the CI steps those miss when the diff can affect them (`.github/workflows/ci.yml`: `cargo test --doc` for doc comments with examples, `pnpm build:iife` and `pnpm build:integration` for a package's entry points or build config); tier 2 / 4 for the pages the paths select, and tier 3 time-boxed (SKILL.md stage 4) | `build-example` 90–105 s (the release WASM build; 48 s of it is the web part), `lint` 26 s, `test` ~8 min (~4 min of it the browser tests on SwiftShader) |
| Deep | only when the user asks, locally | random seeds with many cases, fuzz and UI property tests beyond the stage-4 time box, full mutation runs and sweeps | tens of minutes to hours |

## Choosing what to run

- **Only `web/` changed:** use the pnpm commands (AGENTS.md), in the same
  order: `pnpm run format`, `pnpm run lint`, `pnpm run check` (the
  repository checks `cargo make lint` runs besides the linters), `pnpm run
  build:example`, `pnpm run test`. `pnpm build:example` skips the 40–60 s
  WASM release build. A Rust change can break web, so the reverse does not
  hold.
- **Type-check TS edits in the edit loop:** vitest does not type-check, and
  lint does not cover example pages, so a type error otherwise shows only
  in the final loop's `build:example`.
- **Run a whole web package through its `pnpm test`**, not `pnpm exec
  vitest run`: the script carries flags such as `--passWithNoTests`, and
  without them an empty suite file fails the run.
- **`<base>` in the pnpm filter** is the commit the work started from:
  `HEAD` for uncommitted work, the branch point (`$(git merge-base
  upstream/main HEAD)`) on a branch. `origin` is the user's fork and the
  local `main` may lag `upstream/main`; a stale base selects nearly every
  package.
  The filter reads `git diff --name-only`, which lists no untracked
  file: a package whose only change is a new file (`git ls-files --others
  --exclude-standard`) is skipped, so name it in a filter of its own
  (`--filter "...{./web/<pkg>}"`). `git add -N` would list it but writes
  the index that other agents in a shared checkout use. `...` adds the dependents; `{./web/**}` keeps
  root-level files (docs, skills) from selecting everything. `...` also
  follows devDependencies, so a package that others depend on only for
  their examples selects nearly every package; then the change loop runs
  the changed packages only and leaves the rest to the final loop.
- **Keep one Rust invocation form per loop** (the table's `-p` in the edit
  loop, `--workspace --all-features` in the change loop). Cargo unifies
  features per invocation, so the two forms build separate copies of the
  shared dependencies. The first switch costs ~40 s (about 50 crates); both
  copies stay cached after that, so the cost is one compile of each edit
  per form. Mixing forms inside a loop recompiles on every switch.
- **Skip a change loop the final loop repeats.** `cargo make test` runs the
  change loop's Rust command; for a change inside `crates/` with no edit
  between the two, run the final loop once instead of both.

## A fresh worktree

It has no WASM output, no web `dist/` and a cold target dir. Prepare it in
this order before the first change loop:

1. **The WASM** (`web/wasm/**`, ignored by git). For a change that touches
   no Rust, copy it from a checkout at the same base commit (`rsync -a
   <checkout>/web/wasm/ <worktree>/web/wasm/`), but only when that WASM was
   built after the checkout got its current Rust sources: its mtime is
   newer than the checkout's last HEAD move (`git reflog -1 --date=iso`)
   and the last change to `crates/`, `Cargo.toml`, `Cargo.lock`,
   `rust-toolchain.toml` and `.cargo/config.toml`. A commit date says
   nothing about when the checkout got the commit. Those sources must also
   be the commit's, with no uncommitted edit in that checkout: `git -C
   <checkout> status --porcelain -- crates Cargo.toml Cargo.lock
   rust-toolchain.toml .cargo/config.toml` prints nothing. Otherwise build it with
   `cargo make build-all` (release; `build-dev-all` is faster to build but
   many times slower to run, which misleads page checks and measurements).
2. `pnpm install --frozen-lockfile`.
3. `pnpm run build`. Without it `Failed to resolve import
   "@navaramap/<pkg>"` fails the test files, which then report `(0 test)`
   and read like a pass.

Its first release build takes about twice the times in the table. Each
worktree keeps its own `CARGO_TARGET_DIR`: worktrees on other commits
building into one target dir leave stale artifacts (below).

## Reading the result

- **The first run of new test binaries is slow** on macOS (~44 s for the
  workspace against ~10 s for the next run): the system scans each new
  executable once. Do not read that as a slow test.
- **A compile error that names an item the source has** (a function, a
  re-export) means stale build artifacts. `cargo clean -p` every workspace
  member (not the registry dependencies) and rebuild.
- **A Rust edit made while a WASM build runs** needs another build: the
  running one may package the old source. Check the regenerated `.d.ts`
  for the changed signature before trusting the binary.
- **A failure that appears only when commands run concurrently** (a mock
  that is suddenly not a function, a TS diagnostic from `build:example`
  that exits 0) is checked before it is called a regression: rerun the
  file alone, then the command alone, and for a TS diagnostic the
  package's `tsc --noEmit`. Report both results. Each `cargo make` web
  task first runs `pnpm i` (`install-deps-web` in `makes/web.toml`), so
  concurrent tasks install over each other's `node_modules`, which is
  why the final loop runs its commands one at a time; several agents on
  one machine add CPU contention.
- **Write each loop's log to a path with the branch name in it:** parallel
  agents may share one scratch directory, and a shared file name mixes
  their output.

## Rerunning after a fix

1. Rerun the test that failed, alone.
2. Then the loop or tier it failed in, and every tier below it, for the
   affected set.
3. A heavy tier (2–4) that already passed reruns only when the edits since
   then touch paths it selects (verify-pages.md, test-selection.md). The
   report records the code each tier passed on in its "Ran at" column
   (navara-verify SKILL.md, stage 6).

## Seeds and case counts

- **Edit and change loops, PR CI:** fixed seed, small case count. A random
  seed here turns an old, unrelated bug into a red build on someone else's
  change, and the property test starts being ignored as flaky.
- **Deep run (on request):** a new seed every run, printed with the
  result (`PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024`). A violation
  becomes a deterministic test with the known-bug marker
  (test-management.md) and is reported; it is fixed in this change only
  under "Failures you did not cause" in SKILL.md.
- Reachability probes must hold at the deep-run settings too. A probe that
  only some seeds reach needs biased generation, not a higher case count in
  PR CI.

## Agent effort

- Run the final loop once, plus alongside each review fix round as
  navara-code-review "When" says. Fixes found there go back through the edit and
  change loops, not through another full final run per fix.
- Delegate only independent heavy tiers (tier 2 pages and tier 4
  measurements can run in parallel); the edit and change loops stay inline.
- Measure before deciding a tier is too slow to run; most of the time
  goes to one-time costs (first build, first binary launch, feature
  rebuilds), not to the tests.
