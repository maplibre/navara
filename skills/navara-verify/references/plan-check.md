# Plan-time contradiction check with Quint

A Quint model of the plan's design finds contradictions between the rules
before any code exists: a deleted layer whose tiles stay pooled, an async
completion that resurrects a freed resource, two actors that both believe
they own a handle. Code-level tests cannot find these until the code is
written; a model finds them in seconds.

Use it when stage 2's criteria hold (state across frames, asynchronous
completions, resource ownership across systems, several actors) and there
is no code to explore yet or the plan compares design alternatives. When
the subsystem already has an exploration test, extend that test instead
(SKILL.md stage 2). Skip it for
pure functions, parsers and shader math — their tests are cheaper
(test-selection.md). A resource created and destroyed inside one existing
lifecycle (a texture made with its mesh and disposed with it) is not
"ownership across systems": mark the model `n/a` with that reason. It applies
once the resource outlives its creator or is shared (a cache, a pool, a
handle another system frees).

## Tooling

```sh
pnpm exec quint typecheck model.qnt
pnpm exec quint run model.qnt --main=<module> \
  --invariant=<name> --max-steps=20 --max-samples=20000 --seed=7 \
  --mbt --out-itf=cex.itf.json --backend=typescript
```

`pnpm exec` runs the `@informalsystems/quint` the root `package.json` pins,
installed by `pnpm install`, from any directory of the repository.
`typecheck`, `run`, `test` and the REPL need only Node. `run` always takes
`--backend=typescript`: its default backend downloads a native evaluator
from GitHub releases at run time, without a checksum and outside the
lockfile (navara-engine-dev `references/dependencies.md`). Where its output
is parsed (a script, a `grep` for `[violation]`), run it with
`FORCE_COLOR=0`: with `FORCE_COLOR` set in the environment, Quint colours
the `[ok]` / `[violation]` lines. `quint verify` (bounded model checking
with Apalache, or TLC) needs Java 21; use it only when a random simulation
is not convincing enough. ref: https://quint.sh/docs/quint

`run` is random simulation, not a proof: it prints the shortest violating
trace it found and a `--seed` to reproduce it. `--mbt` records the action
taken and the nondeterministic picks of each step, which makes the trace
readable. Take the verdict from the exit code (1 on a violation, 0 when
none was found) or the `[ok]` / `[violation]` line: a passing run also
prints an example trace, so the end of the output looks the same either way.

`--seed` without `--max-samples` runs a single sample (the default is 1
with a seed, 10000 without). The printed seed replays that one violating
trace; a run meant to pass or to make a probe fail, such as a rerun after
fixing the design, keeps `--max-samples`, or it passes on one sample.

## Writing the model

1. **One state variable per piece of ownership state** the design talks
   about: which layers exist, each resource's state (`Absent | Loading |
   Visible | Hidden | Retained`), who holds a handle.
2. **One action per event the outside world can cause**, including the
   asynchronous ones: request, completion (arriving at any time, also after
   a delete), failure, cancel, delete, budget pressure, traversal hiding a
   tile. Guards (`all { precondition, ... }`) state when the event can happen.
3. **Tiny domains:** 2 actors × 2–4 items find almost every ordering bug.
4. **Design alternatives as `const` flags** and one instance module per
   alternative, so one file compares them:
   `module current { import lifecycle(FREE_ON_DELETE = false).* }`.
5. **Invariants named after the rules** they encode
   (`deleteReleasesResources`), each with a comment stating its rule.
   States that are allowed to be transient (`Hidden` until the
   cleanup runs, `Loading` until the completion arrives) are excluded
   explicitly, with a comment saying why.
6. **Per-frame systems as one atomic `tick` action** (traversal, then
   cleanup, as the schedule orders them), with the asynchronous events
   interleaved between ticks. A rule that only holds after a frame checks a
   flag the tick sets (`lastWasTick implies …`). The tick is atomic only
   when the code runs those systems in one schedule in an explicit order;
   a step the code splits around an `await` or a JS callback is two
   actions with events between them.
7. **History variables for "never happened" rules:** a rule like "a hidden
   tile is lost only by budget eviction" needs a variable that records each
   loss and its cause; the current state alone cannot express it.
8. **A reachability probe per interesting state:** an invariant that must
   fail (`retainedCount == 0`). If it holds, the model never reaches that
   state and every other invariant passes vacuously. This includes the
   state that triggers each rejected alternative: an alternative that passes
   is only acquitted once the probe for its trigger state fails at the same
   `--max-samples` / `--max-steps`. Rare states (a pool over its cap) can
   need 200,000 samples and 40 steps.

[examples/tiles3d_lifecycle.qnt](examples/tiles3d_lifecycle.qnt) follows this
recipe and compares three designs of 3D Tiles layer deletion. `hideOnDelete`
(hide the tiles and let the cleanup decide) fails within milliseconds: the
cleanup moves the deleted layer's tile `Hidden → Retained`. `noAbortCheck`
fails on a decode that completes after the delete and shows the tile.
`freeOnDelete` passes 100,000 traces of 30 steps in about a minute, and its
`poolNeverUsed` probe fails as it must.

## Reading a counterexample

- **A real problem:** the design breaks a rule. Change the design and rerun
  until the alternative passes `--max-samples=100000 --max-steps=30`.
- **A model artifact:** the trace uses something the implementation rules
  out (e.g. reusing a deleted layer's id, when ids are unique). Encode that
  guarantee as a guard, and name the guarantee in the plan: the
  implementation now relies on it, so it gets a test or an assertion in
  the code. A guard nothing in the code enforces hides the trace the real
  system can take.
- **A wrong rule:** the rule is too strict (it fails in a state the design
  legitimately passes through). Propose the reworded rule, e.g. "holds once
  settled".
- **Before accepting a pass,** rerun once with each guard removed. The
  violations that appear are the inputs its guarantee must exclude; check
  that the code excludes them.

## Putting the result in the plan

State the model file (keep it with the plan or the PR description), the
invariants checked, the guards with the guarantee behind each, each
counterexample in one line with its resolution, and the command that
passed. The invariants become the properties of the tier-1 state
exploration (state-exploration.md), under the same names.

A plan-time model is not kept as it is: once code exists, it drifts from
it. The headless exploration of the real systems takes over; it compiles
against the real types, so a refactor that breaks it fails to build instead
of drifting, and it runs in `cargo test` without another toolchain. A model
whose rules held can instead become a replay test once the code exists,
when the rules are a small state machine over the order of events
([model-replay.md](model-replay.md)).
