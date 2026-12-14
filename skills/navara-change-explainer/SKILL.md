---
name: navara-change-explainer
description: >
  Explain a change on one page a developer can skim and then trace from
  usage to implementation: what it does, why it is needed, how modules
  work together (diagrams down to the code), why this design, how it was
  tested, and the points to review. Use when asked to
  explain a branch, a PR or an API design to a human, to make a change easy to
  understand or review, or to draw how a feature works. Its inputs: the
  branch and commit range, the plan and design-note paths, the decisions,
  open questions and user feedback, the reader's language, and the Artifact
  URL to update.
---

# Change explainer

The reader is a person who has to understand a change and decide about it:
the author before a PR, a reviewer, a maintainer. They never saw the session.
The page does the explaining; the chat reply only links to it.

The page is written by an agent that never saw the conversation that made
the change. Who writes it:

- When your brief says you write the page, write it.
- Otherwise run `node scripts/agent-model.mjs --session <your model id>
  --role explain` as written, with the id as one word (WORKER.md, "When
  you start an agent"). When you can see
  the conversation that made the change, or the script prints `sonnet`,
  start a new agent (the Agent tool with a fresh type such as
  `general-purpose`, never a fork) on the model it prints. Its brief names
  this skill, says that it writes the page, and gives the inputs below.
  Pass its hand-off ("Hand-off") on to the user whole: the link, the open
  questions, the points to fix and the reader-check counts.
- Otherwise (a session that never saw the change, and `omit`), write it
  yourself.

The writer takes the range, the design files, the decisions and open
questions, the language and the Artifact URL from its brief or the request,
and reads the plan and design files whole. When one of them is missing, it
says so in the hand-off instead of guessing it.

Publish the page as a private Artifact (a plain HTML page; start from
[references/template.html](references/template.html)), written in the
reader's language. Write it to a directory of its own named after the
branch (`<scratchpad>/explainer-<branch>/page.html`), never over another
page's file: a file republishes the Artifact it was first published to, so
a reused path replaces another change's page. With a URL in the brief,
publish to it (`url`); without one, create a new Artifact. Keep
republishing the same file as the change moves, so the link stays the
same.

Write as a native writer of that language would, not as a translation of
this skill or of the code:

- Use the same technical terms as the implementation in prose, headings,
  and diagrams. Keep identifiers in code font and established English terms
  such as pose, binding, object index, and vertex shader in English when
  writing in Japanese. Explain what a term means here when the reader
  needs it, then keep using the original term.
- Phrase headings, table columns and labels the way the language does. In
  Japanese, a test table reads 確認したこと／目的／方法／結果, not
  何を／なぜ／どう, and "running" is 実行中, not 走行中.
- Explain what happens in the reader's language while keeping the technical
  term, as in 「`enter` は feature が現れるときの挙動を決めます」.

## Gather before writing

- The diff, staged and unstaged: `git status`, `git diff main --stat`,
  `git diff --cached`. For a PR already merged, `git diff main` is empty:
  take its own diff with `gh pr diff <n>` (`--name-only` for the files).
  Read the public exports (`web/*/src/index.ts`) and the docs pages the diff
  touches: they state the contract the reader evaluates.
- The internals from `guide/`, the design history from the plan files and
  design notes of the work (rejected approaches, prior art, measurements).
- Trace a representative use case across the call sites and implementations
  that make it work, including unchanged code where it connects changed
  pieces. At each module boundary, identify what is passed, which side
  consumes it, and when. Follow it to the visible result.
- The test results: run the tests, or take them from the PR's checks, and
  note the commit they ran at. A test nobody ran is written as not run, never
  as passing.
- While tracing, list what the code does that the docs and types leave
  unsaid at the edges of the API: duplicate ids, empty input, a value out
  of range, a call during loading. Each is an open question for the reader.
- Check every statement against the code and keep its `file:line` for a
  [code snippet](#code-snippets). A mismatch between docs, types and code
  is a finding, not something to smooth over in the text.
- When the `rosenzu` MCP tools are loaded, read the repository's code map
  too, following [references/rosenzu.md](references/rosenzu.md). Without
  them, skip it and say nothing about it.

## Page outline

Go from the outside in: start with what the reader can see of the change,
then why it exists, then how it works, coarse before fine. Two rules hold the
order together:

- **Open every section with its point in one sentence.** The headings and
  those sentences alone tell the whole change.
- **The reader can stop after any section** and still have a right picture,
  only a shallower one. A section never needs a later one to make sense,
  except for the glossary that closes section 2, which sections 1 to 3 share.

In this order, leaving out a section the change has nothing for (ids as in
[references/template.html](references/template.html)):

0. **Header** (`header`): what changed, in two sentences, and links to the
   open questions and the points to fix, so a reviewer finds what needs them
   first.
1. **How to use** (`#use`): what the reader sees of the change, by its kind.
   An API: one minimal snippet per use case, taken from docs or examples that
   run. Include the setup or registration the call depends on, a usable
   configuration, and what the reader sees. A bug fix: the behavior before
   and after (a repro, a screenshot). A performance change: the measurements
   before and after. An internal change: say that callers see no change.
2. **What it does** (`#what`): the behavior from outside. A table of the
   public API added or changed (name, package, role) and the key types; then
   the rules the reader must know to predict behavior, as a table of "when"
   (the situation as a caller meets it: "a property is returned without a
   timing") and "what happens", or a decision `flowchart`; then a glossary
   table of each term sections 1 to 3 use that a reader outside the change
   would have to guess (the unit an event fires per, an internal name, a word
   the change gives a meaning to). A row names the situation, never a label
   ("start together"): a label makes the reader guess what it is about.
3. **Why it is needed** (`#why`): the problem, and what a user could not do,
   or did at what cost, without the change.
4. **How it works** (`#how`), three levels down:
   1. the whole: a `flowchart` that names the modules and the data or control
      passed between them, from the public call to the observable result;
   2. a concrete operation from `#use`: follow an input value, index, or
      instance through the handoffs in a `sequenceDiagram` and explain
      what each receiver does with it. For example, a Motion target with
      `objects = [4, 9]` writes 9 into instance slot 1, whose vertex shader
      calls `nvr_motion(9, …)`. Explain when setup, compilation, and frame
      updates happen if they differ, and cover fallbacks or cleanup that
      change the result. Use a `stateDiagram-v2` for a lifecycle (see
      [Statecharts](#statecharts));
   3. the code: put the relevant [code snippets](#code-snippets) next to
      each handoff and say what the reader should look for. For a shader,
      show where its source is returned, where the material inserts it, and
      how the draw consumes its attributes or uniforms. Apply the same
      producer-to-consumer trace to other integration mechanisms.
   4. the mechanisms: every mechanism a reader cannot picture from those
      diagrams gets a heading of its own and is taken apart. These are data
      laid out for the GPU or in a buffer (which texel holds what), an
      encoding (a value split into high and low halves, quantized), a
      search, an interpolation, a cache, a change of coordinates; and every
      internal name the glossary of section 2 lists (an evaluation pass, a
      record). In order:
      1. the question it answers, in one sentence ("where is object k at
         time t?"), and the technique's common name when it has one
         (binary search, a float split into high and low halves);
      2. one small worked example with values taken from the code or a test
         (two objects, three samples, t = 12.5 s), used by every step;
      3. the steps as a numbered list, each with its input, what it does
         and the value it gives for the example;
      4. a [mechanism figure](references/figures.md): a canvas whose input
         the reader moves (t, an index) while the drawing and the step
         values follow;
      5. the code snippet of each step.

   Give each substantial interaction a heading a reader can jump to. Use a
   table when different consumers handle the same data differently. Keep
   the explanation in the page readable with the code snippets collapsed.
5. **Why this design** (`#design`): the approaches considered (option, what
   it was, why it was not taken; include those implemented and then
   replaced), and the prior art, each with what was taken from it. It comes
   after How it works because the options differ in their mechanism.
6. **How it was tested** (`#tested`): a table of what was tested, why, how
   (unit test, example page, model, measurement) and the result, saying who
   ran it; then what was not tested and why; then the test files with
   `file:line`, not their code. What each test proves and does not, see
   [navara-verify](../navara-verify/SKILL.md).
7. **Review points** (`#review`): open with one sentence saying how many
   questions the reader must answer. Then group the points under a heading
   per status, in this order, so the reader never guesses whether a point
   asks them something:
   - *Open questions for you*: nothing is chosen yet. Each point ends with
     the options and what each costs, the author's recommendation if there
     is one, and the question itself.
   - *To fix*: a fact that is wrong (code, docs or a name), with where.
   - *Decided*: the author already chose. The point gives the choice and
     why, so the reader can object; it asks nothing.
   - *Fixed in this change*: a point to fix that the change now fixes, with
     what changed.
   - *Done in another PR*, and *Strengths* the decision rests on.

   Each point is a heading that states it as what happens, then prose: not a
   card with a short label. When a point is resolved later, move it to the
   group it now belongs to (an answered question to *Decided*, a fixed fact
   to *Fixed in this change*) and say what changed.

The PR description can take from the page: the header and Why give the
Overview, What it does gives What I've done, and the untested items of How it
was tested give What I haven't done. Each section still follows
[navara-commit-and-pr](../navara-commit-and-pr/SKILL.md).

## Diagrams

Write Mermaid in `<pre class="mermaid">` blocks: Artifacts render them
without a library.

- **Keyword IDs break parsing.** Keywords match case-insensitively, so
  `participant Loop` is read as `loop`. Avoid `loop`, `end`, `alt`, `opt`,
  `par`, `note`, `state` and `direction` as IDs.
- **Labels**: no `{}` or `;`. Break lines with `<br/>`. Inside HTML, write
  `<<choice>>` as `&lt;&lt;choice&gt;&gt;`.
- **Two edges between the same pair of nodes stack their labels** on top of
  each other. Keep one edge per pair and move the rest to a list under the
  diagram.
- **Self-loops on a composite state** draw across the diagram. Describe them
  under it instead.

## Code snippets

Show the code a statement rests on instead of a bare `file:line`, so the
reader never has to open the repository: in How it works, and under a review
point that names code. Put a marker comment where the code belongs:

```html
<!-- code: crates/a/src/lib.rs:156-209 mark=main "the walk up the tiles" -->
<!-- code: crates/a/src/lib.rs:199-215 rev=main "predict before the change" -->
```

`scripts/code-snippets.mjs page.html` follows each with a collapsed
`<details class="src">`: the summary first, then the location, then the
lines with their numbers, highlighted by Shiki in the light and dark themes.

- `rev` reads the file at a commit (the code before the change, for a
  before/after pair); without it, the working tree.
- `mark` highlights the lines added since a commit, usually the diff's base.
- `open` shows it unfolded, for a Usage snippet taken from an example.

Cut a range to one function or one branch of it, and wrap several under one
caption in `<div class="srcs">`, never in a table cell: an opened snippet
would widen the table. Run the script again after the code moves: it
replaces what it wrote, and stops at a range the file no longer has.

The first fill adds `sha=` to each marker, a hash of the lines it read. When
code added or removed above a range brings other lines into it, the next run
keeps that snippet as it was, names it, and exits 1. Move the range to the
lines meant, or delete `sha=` to take the new lines.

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
- A state no sampled step leaves, other than an intended end, is a point
  to fix, or an open question when it may be intended.
- Replay every bug path of the report against the code as a test, or point to
  the known-bug test that already does. A path that does not reproduce means
  the model is wrong.

### Without a model

Draw the chart by hand and list the transitions left out under it. Before
drawing a transition, find it in the code. Drawing the chart is a review: an
edge that cannot be found, or a state that cannot be left, is a point to
fix, or an open question when it may be intended.

## Check before publishing

Fill the code snippets, then render every diagram and figure and look at
the result, once per section that has one (`#how`, and `#what` when its
rules are a flowchart):

```bash
node skills/navara-change-explainer/scripts/code-snippets.mjs page.html
node skills/navara-change-explainer/scripts/render-check.mjs page.html \
  --section "#how" --out shot.png
```

It parses each `pre.mermaid` with Mermaid (Playwright from
`web/navara_three`), checks each mechanism figure, prints `ok` or what is
wrong per diagram and figure, and screenshots the section; it exits 1 on a
parse error, a script error, a blank figure or a control that changes
nothing. Read the screenshot: a diagram that parses can still have
overlapping labels, and a figure that responds can still cut off its
labels.

A generated statechart goes into the page as `chart.mmd` is, and only when
`statechart.mjs` exited with 0.

## Reader check

The reader never saw the session, so test the page on someone who did not
either, before the hand-off:

1. Write 5 to 10 questions the reader needs answered to judge the change,
   spread over the levels: some answered by sections 1 to 3, How to use,
   What it does and Why ("What does a caller need to set up, and what do
   they see?"), some by How it works and Why this design ("For the input in
   the example, what does this module hand the next one and when is it
   consumed?"), some by the tests and Review points. Ask one question per
   mechanism for a step's value at an input the page does not show ("at
   t = 40 s, between which two samples is object 1, and what is u?"):
   a reader who can answer it understood the steps, not only their words.
   Note each answer, the section that should give it and the `file:line` that
   settles it; they stay out of the brief.
2. Copy the page and delete every section from `#how` on, with the header's
   links to them (the nav entries and the links to review points). Give a fresh agent
   (a fresh type such as `general-purpose`, never a fork) the cut copy with
   the questions that sections 1 to 3 should answer, and a second fresh
   agent the whole page with all the questions; tell each to read nothing
   else. Each answers from its page, quoting the passage used, or says the
   page does not answer it; then lists the terms it had to guess, what it
   assumed, and passages that contradict each other.
3. Compare their answers with yours. A question the cut copy cannot answer
   means the first sections lean on later ones: fix them so they stand alone.
   A wrong answer, a missing one or a guessed term that the page causes is
   fixed in that section; so is a review point the agent cannot tell is
   open or decided. One that the change itself causes (a docs page, a
   type or a name that says what the code does not do) becomes a point to
   fix.
   Republish, and give the questions that failed to a new agent once more.

## Hand-off

Reply with the link, the open questions and the points to fix, one line
each. Say how many reader-check questions were answered right before and
after the fixes, for the cut copy and the whole page. For a generated
statechart, add its coverage line and the hidden steps from `report.md`.
When the reader decides, update the page in the same file.
