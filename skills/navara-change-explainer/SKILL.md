---
name: navara-change-explainer
description: >
  Explain a change to a person as one page they can read in a few minutes and
  judge: diagrams of how it works, the public API and how to call it, the
  approaches compared, references, and points to evaluate. Use when asked to
  explain a branch, a PR or an API design to a human, to make a change easy to
  understand or review, or to draw how a feature works.
---

# Change explainer

The reader is a person who has to understand a change and decide about it:
the author before a PR, a reviewer, a maintainer. They never saw the session.
The page does the explaining; the chat reply only links to it.

Publish the page as a private Artifact (a plain HTML page; start from
[references/template.html](references/template.html)), written in the
reader's language. Keep republishing the same file as the change moves, so
the link stays the same.

## Gather before writing

- The diff, staged and unstaged: `git status`, `git diff main --stat`,
  `git diff --cached`. Read the public exports (`web/*/src/index.ts`) and the
  docs pages the diff touches: they state the contract the reader evaluates.
- The internals from `guide/`, the design history from the plan files and
  design notes of the work (rejected approaches, prior art, measurements).
- Check every statement against the code and keep its `file:line`. A
  mismatch between docs, types and code is a finding, not something to smooth
  over in the text.

## Page outline

In this order, leaving out a section the change has nothing for:

1. **Header**: what changed and its core idea, in two or three sentences.
2. **Overview**: a `flowchart` of the data or control flow across the layers
   the change touches (app → public API → internals → GPU or events).
3. **One operation end to end**: a `sequenceDiagram` of a typical call, with
   the frame or event in which each step happens.
4. **States**: a `stateDiagram-v2` for each thing with a lifecycle (one
   feature's value, an aggregate event, a playback). See
   [Statecharts](#statecharts).
5. **Rules**: the decisions the reader must know to predict behavior, as a
   decision `flowchart` or short cards.
6. **Public API**: a table of what is added or changed (name, package, role),
   then the key types.
7. **Usage**: one minimal snippet per use case, taken from docs or examples
   that run.
8. **Approaches considered**: a table of option, what it was, why it was not
   taken. Include approaches implemented and then replaced.
9. **References**: the prior art, each with what was taken from it.
10. **Evaluation points**: one card per point with a tag: *Fix* (a fact that
    is wrong), *Decide* (a trade-off for the reader), *Good* (a strength the
    decision rests on). When a point is resolved later, retag it *Fixed* or
    *Separate PR* and say what changed.

## Diagrams

Write Mermaid in `<pre class="mermaid">` blocks: Artifacts render them
without a library.

- **Keyword IDs break parsing.** Keywords match case-insensitively, so
  `participant Loop` is read as `loop`. Avoid `loop`, `end`, `alt`, `opt`,
  `par`, `note`, `state` and `direction` as IDs.
- **Labels**: no `{}` or `;`. Break lines with `<br/>`. Inside HTML, write
  `<<choice>>` as `&lt;&lt;choice&gt;&gt;`.
- **Two edges between the same pair of nodes stack their labels** on top of
  each other. Keep one edge per pair and move the rest to cards under the
  diagram.
- **Self-loops on a composite state** draw across the diagram. Describe them
  under it instead.

## Statecharts

Draw what the reader sees, following the
[statechart skill](https://github.com/cursor/plugins/tree/main/pstack/skills/statechart):

- Name states by what the reader can observe ("Waiting for its delay"), never
  by variable names.
- Label a transition with what happens ("a new value arrives"), and put its
  condition in brackets ("[with a timing]").
- Keep to about 20 arrows. Merge states that behave the same.

### From a model

When the change has a Quint model, or a proptest state exploration that
writes a trace, generate the chart from its state graph with
[scripts/statechart.mjs](scripts/statechart.mjs) and a view; do not draw it.

```bash
node skills/navara-change-explainer/scripts/statechart.mjs model.qnt \
  --main=<module> --view=view.mjs --invariant='<name>=<quint expression>' --out=<dir>
NAVARA_EXPLORATION_TRACE=<dir>/steps.jsonl cargo test -p navara_cesium3dtiles lifecycle_tests
node skills/navara-change-explainer/scripts/statechart.mjs <dir>/steps.jsonl \
  --view=view.mjs --out=<dir>
```

It samples the model (`--traces`, `--max-steps`, `--seed`) or reads ITF
traces or exploration JSONL (`{"case","from","step","args","to","broken"}`
per step), and writes `chart.mmd` and `report.md`.

An exploration writes the JSONL to the path `NAVARA_EXPLORATION_TRACE`
names only when its code reads the variable, which
`rg -l NAVARA_EXPLORATION_TRACE crates` lists (the 3D Tiles lifecycle
exploration, `crates/navara_cesium3dtiles/src/lifecycle_tests/`). Give the
path absolute, in an existing directory: cargo runs the test in the
crate's directory. For an exploration that writes no trace, draw the chart
as [Without a model](#without-a-model) says, each transition found in the
exploration's steps or the code.

- The view exports `state(vars)`: a label, an array for a path of parent
  states, or an object of region to label for parallel regions; and
  `step(action, from, to, picks)`: the arrow label, or `null` to hide the
  step. Optional: `group(vars)` and `groupStyles` to color states,
  `invariants` (reader words per invariant, shown as a note), `title` (the
  state around parallel regions). Examples:
  [references/views/](references/views/).
- Steps with the same chart states and label share one arrow; an arrow every
  state inside a parent has leaves the parent instead.
- The tool exits with 1 when a label is code or breaks Mermaid, a state
  cannot be reached by arrows from a start state, a state with a step out has
  no arrow out, only some steps between two states are hidden, a chart state
  merges model states that break different invariants or that `group` puts
  in different groups, there are more than `--max-arrows` (20) arrows, or the
  generated chart has a keyword ID or a `{`, `}` or `;` (the view's `title`
  included). Fix the view until it exits with 0.
- Check an invariant in the scope of the chart: a chart of one entity takes
  the one-entity form of a global invariant (`--invariant name=expr`).
- An exploration marks only the checks that failed; a masked known bug is not
  broken, so show it with `group`.
- The runs are samples. A Quint run ends when the step is disabled for its
  random picks, so read the average run length in the report: an arrow
  missing from the chart may only be unsampled.
- A state no sampled step leaves, other than an intended end, is an
  evaluation point.
- Replay every bug path of the report against the code as a test, or point to
  the known-bug test that already does. A path that does not reproduce means
  the model is wrong.

### Without a model

Draw the chart by hand and list the transitions left out under it. Before
drawing a transition, find it in the code. Drawing the chart is a review: an
edge that cannot be found, or a state that cannot be left, is an evaluation
point.

## Check before publishing

Render every diagram and look at the result:

```bash
node skills/navara-change-explainer/scripts/render-check.mjs page.html \
  --section "#states" --out shot.png
```

It parses each `pre.mermaid` with Mermaid (Playwright from
`web/navara_three`), prints `ok` or the parse error per diagram, and
screenshots the section. Read the screenshot: a diagram that parses can still
have overlapping labels.

A generated statechart goes into the page as `chart.mmd` is, and only when
`statechart.mjs` exited with 0.

## Reader check

The reader never saw the session, so test the page on someone who did not
either, before the hand-off:

1. Write 5 to 10 questions the reader needs answered to judge the change,
   from the Rules, Public API, Usage and Evaluation points sections ("What
   does a caller see when …?", "Why was … not taken?"). Note each answer
   and the `file:line` that settles it; they stay out of the brief.
2. Give a fresh agent (a fresh type such as `general-purpose`, never a
   fork) only the page's HTML file and the questions, and tell it to read
   nothing else. It answers each from the page, quoting the passage used,
   or says the page does not answer it; then it lists the terms it had to
   guess, what it assumed, and passages that contradict each other.
3. Compare its answers with yours. A wrong answer, a missing one or a
   guessed term that the page causes is fixed in that section. One that
   the change itself causes (a docs page, a type or a name that says what
   the code does not do) becomes a *Fix* card. Republish, and give the
   questions that failed to a new agent once more.

## Hand-off

Reply with the link and the evaluation points that need a decision, one line
each. Say how many reader-check questions were answered right before and
after the fixes. For a generated statechart, add its coverage line and the
hidden steps from `report.md`. When the reader decides, update the page in
the same file.
