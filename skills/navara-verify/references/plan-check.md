# Plan-time contradiction check with a model property

A model of the plan's design, run as a property over random action
sequences, finds contradictions between the rules before any code exists:
a deleted layer whose tiles stay pooled, an async completion that
resurrects a freed resource, two actors that both believe they own a
handle. Code-level tests cannot find these until the code is written; a
model finds them in seconds.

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

## Running it

Write the model as a `node:test` file with fast-check, under `target/plan-models/`
(git ignores `target/`, and the root `fast-check` resolves from there), and
run it from the repository root:

```sh
node --test target/plan-models/<name>.test.mjs
```

[examples/tiles3d_lifecycle.test.mjs](examples/tiles3d_lifecycle.test.mjs) is
the template: copy it and replace the state, the actions, the rule and the
probes. Its `explore` awaits `fc.assert` with a fixed `seed` and a plugin that
takes the result, shrunk counterexample included, instead of throwing, so a
test can assert that a rejected design fails and print the actions that break
it. A run is random sampling, not a proof: `FC_SEED` and `FC_NUM_RUNS` set
another seed and more cases.

## Writing the model

1. **One state field per piece of ownership state** the design talks
   about: which layers exist, each resource's state (`Absent | Loading |
   Visible | Hidden | Retained`), who holds a handle.
2. **One action per event the outside world can cause**, including the
   asynchronous ones: request, completion (arriving at any time, also after
   a delete), failure, cancel, delete, budget pressure, traversal hiding a
   tile. A `step(design, state, action)` returns the next state, or
   `undefined` when the action is not enabled (its precondition).
3. **Generate only enabled actions.** Each generated step is a choice
   `[kind, index]` taken modulo the kinds the state enables, then modulo
   that kind's actions (`pick` in the example): every sequence is valid,
   shrinking keeps it valid, and a state that needs a chain of specific
   actions is reached. Uniform actions with the disabled ones skipped rarely
   build such a chain.
4. **Tiny domains:** 2 actors × 2–4 items find almost every ordering bug.
5. **Design alternatives as flags** of one model, one property per
   alternative, so one file compares them.
6. **Rules named after what they state** (`deleteReleasesResources`), each
   with a comment stating its rule. States that are allowed to be transient
   (`Hidden` until the cleanup runs, `Loading` until the completion arrives)
   are excluded explicitly, with a comment saying why.
7. **Per-frame systems as one atomic `tick` action** (traversal, then
   cleanup, as the schedule orders them), with the asynchronous events
   interleaved between ticks. A rule that only holds after a frame checks a
   flag the tick sets. The tick is atomic only when the code runs those
   systems in one schedule in an explicit order; a step the code splits
   around an `await` or a JS callback is two actions with events between
   them.
8. **History fields for "never happened" rules:** a rule like "a hidden
   tile is lost only by budget eviction" needs a field that records each
   loss and its cause; the current state alone cannot express it.
9. **A reachability probe per interesting state, counted per case:** the
   property counts the cases that reach each, and the test fails below a
   minimum. Without it, a rule over a state no case reaches passes
   vacuously. This includes the state that triggers each rejected
   alternative: an alternative that keeps the rules is acquitted only once
   its cases reach that state at the same run count. Raise a low count with
   generation (step 3, weights), not with more cases.

In the example, `hideOnDelete` (hide the tiles and let the cleanup decide)
fails at once: the cleanup moves the deleted layer's tile `Hidden →
Retained`. `noAbortCheck` fails on a decode that completes after the delete
and shows the tile. `freeOnDelete` keeps the rule over 10,000 cases of up to
30 steps, and its cases reach the pool and both trigger states.

## Reading a counterexample

- **A real problem:** the design breaks a rule. Change the design and rerun
  until the alternative passes with its probes reached.
- **A model artifact:** the sequence uses something the implementation
  rules out (e.g. reusing a deleted layer's id, when ids are unique).
  Encode that guarantee as a precondition, and name the guarantee in the
  plan: the implementation now relies on it, so it gets a test or an
  assertion in the code. A precondition nothing in the code enforces hides
  the sequence the real system can take.
- **A wrong rule:** the rule is too strict (it fails in a state the design
  legitimately passes through). Propose the reworded rule, e.g. "holds once
  settled".
- **Before accepting a pass,** rerun once with each precondition removed.
  The violations that appear are the inputs its guarantee must exclude;
  check that the code excludes them.

## Putting the result in the plan

State the model file (keep it with the plan or the PR description), the
rules checked, the preconditions with the guarantee behind each, each
counterexample in one line with its resolution, the run count and the
cases per probe. The rules become the properties of the tier-1 state
exploration (state-exploration.md), under the same names.

A plan-time model is not kept as it is: once code exists, it drifts from
it. The headless exploration of the real systems takes over; it compiles
against the real types, so a refactor that breaks it fails to build instead
of drifting. A model whose rules held can instead become a model-based
test once the code exists, when the rules are a small state machine over
the order of events ([model-based.md](model-based.md)): it moves into the
language of the code it checks, keeping the chosen design and dropping the
alternatives.
