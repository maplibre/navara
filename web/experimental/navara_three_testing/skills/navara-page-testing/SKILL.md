---
name: navara-page-testing
description: >
  Making a page or plugin built on Navara (@navaramap/three) verifiable and
  checking it with @navaramap/three-testing. Use when writing a debug or
  test page, testing a plugin or layer type end to end (datasets, picking,
  metadata, UI actions), comparing two builds or options (images, GPU
  time, picks), or checking that create/delete/switch cycles release
  resources. For shader quality vs. speed trade-offs use
  navara-shader-quality; for the API itself use navara-usage.
---

# Verifiable pages with @navaramap/three-testing

A page is verifiable when a script can drive it and read its state without
looking at pixels or reaching into its variables. Then the same page serves
a person, a dataset sweep, an oracle and a UI property test.

Install `@navaramap/three-testing` as a devDependency (with `playwright` and
`sharp` for the CLI, `@antithesishq/bombadil` for UI property tests). API
and command details are in the package README and `navara-testing --help`;
treat the commands as black boxes.

## Make the page verifiable

- **Expose a probe:** `exposeDebugProbe(view, () => pageState, actions)`.
  Page state is small and JSON-serializable: the selected dataset, what
  loaded, what was picked. Actions are what a user can do (`select`,
  `clear`, `setMaterial`), plus
  `settle: (ms) => waitIdle(view, ms, loads)`, and for a page that shows
  data, `frame()` — move the camera so the loaded data fills the view. Tests use only `state()` and `actions`.
  Every probe also has `render(n)` (draw n frames although nothing
  changed) and, on a page a tool opened with `trackGlResources` (`leak`),
  `gl()` (the WebGL textures by format and size, and the buffers, created
  since the probe was exposed and still alive); elsewhere the probe leaves
  the WebGL context alone and `gl()` throws.
- **Number every overlapping async load** with `createLoadSequence()`:
  `begin()` before the first `await`, `isLatest(seq)` after every `await`,
  `settle(seq)` where the result takes effect, `end(seq)` where a load
  fails, and expose `started` / `settled`. Without it, a fast second
  selection lets the first one's late result win — and a test cannot see
  that it happened. Pass the sequence to `waitIdle`: the engine's idle does
  not cover the page's own fetch, so `settle` would return before it. A
  page whose only load runs once at startup has none to number; the report
  says so.
- **An action that sets a UI value may also fire that UI's change handler.**
  Compare `started` before and after, so the load does not run twice.
- **Datasets carry an expectation and a pinned source:** `expect:
"renders" | "unsupported:<support table row>"`, and URLs pinned to a commit.
  The expectation comes from the docs support table, never from what the
  page currently does; `sweep` fails when a dataset's outcome differs.
- **Wait for `idle`, not for a timeout.** At a static camera streaming can
  stall; the tools nudge the camera until the view stays idle. `idle`
  covers fetches and jobs, not changes driven by the frame clock
  (animations, transitions, time of day): before a capture, wait for their
  end or give the page a fixed clock. `settle()` returns `false` when the
  view never went idle: the run is "not run", not a pass.
- **Pick checks need the target on screen.** At a page's initial camera a
  building can be a few pixels, so every grid click hits the ground and the
  feature pick path never runs. Call `frame()` (or load the data on a page
  that frames it) before clicking, and count the clicks that hit a
  feature: zero hits is "not run", not "pass".
- **Pages that pick-oracle does not cover** (GeoJSON, extrusions, meshes,
  points): keep what the page draws in a module that does not import the
  engine, and compute each expected pick from that data and the camera
  pose (rays against the ellipsoid, prisms, boxes; projected points).
  Check the projection with an existing tool on the same pose (a three.js
  camera, proj4 for geodesy) and sample only points whose neighbourhood is
  one feature, so a boundary pixel cannot decide the verdict.

## Choose the check

| Question                                                              | Check                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does every dataset of the page load as the support table says?        | `navara-testing sweep` — also lists datasets whose data declares features that no pick returns (a support-table overclaim)                                                                                                                                                                                                                            |
| Is what the UI reports (picked feature, metadata) what the data says? | `navara-testing pick-oracle` — it decodes B3DM/I3DM/PNTS batch tables and glTF `EXT_structural_metadata` itself; never compare the engine with itself                                                                                                                                                                                                 |
| Do create/delete/switch cycles give back what they took?              | `navara-testing leak`, and `returnsToBaseline` in a Bombadil spec. It lists the textures (format, size) and buffers left per cycle, which tells a new resource's leak from one every dataset shares; `--baseline <id>` subtracts a comparable dataset's growth                                                                                        |
| Does the change work on the page?                                     | The user's Chrome through the extension, driven by the probe (above)                                                                                                                                                                                                                                                                                  |
| Does the page load every resource it references?                      | The network log: `openPage` records `errors` (page and console, without Chrome's line for a tile 404) and `failedRequests` (status ≥ 400, failed; not those the page aborted itself, nor tile 404s) from the first load on; the Chrome extension's network reader in the user's Chrome. Both go into the verdict: zero passes, any other count fails. |
| Does the page survive any order of user actions?                      | A Bombadil spec with `noProbeErrors`, `settlesWithin`, `latestActionWins`, time-boxed — last, for lifecycle or concurrency changes, after the checks above pass                                                                                                                                                                                       |
| Did a change alter what is drawn?                                     | `navara-testing ab-visual` — each variant captured ≥2 times; trust its verdict, not one pair's score                                                                                                                                                                                                                                                  |
| Did it change GPU cost?                                               | `navara-testing gpu-time`, ≥3 alternating rounds                                                                                                                                                                                                                                                                                                      |
| Did it change where picks land?                                       | `navara-testing pick-accuracy` (analytic ellipsoid oracle)                                                                                                                                                                                                                                                                                            |
| Did it change CPU-side work?                                          | `navara-testing bench --count-gl` (count metrics are stable; timings are not)                                                                                                                                                                                                                                                                         |

A 404 on a `{z}/{x}/{y}` tile URL is a source with no data there (one with
a 3D Tiles content or subtree extension, `.b3dm`, `.i3dm`, `.pnts`,
`.cmpt`, `.glb`, `.gltf` or `.subtree`, is no tile URL: a tileset requests
those only where they exist, so their 404 fails): the commands report it
per URL template (`tile-404 <template> <n> of <m> requests`) instead of
failing the run. Ask the user when those counts look wrong: a whole
template 404s (`check with the user:`), or tiles 404 where the page shows
land data.

Take each command's verdict from its exit code: 0 pass, 1 findings, 2 a
usage error or nothing it could judge. The commands apply the rules above
themselves: a dataset, capture or timing whose view never went idle is
"not run", and `errors` or `failedRequests` fail `sweep`, `pick-oracle` and
`leak` and void a measured run. The measuring commands (`ab-visual`,
`gpu-time`, `pick-accuracy`, `bench`) exit 0 whenever a run counted, so
read their per-row verdicts; `shader-sweep` scores every config against the
others, so one page load that does not count makes the whole sweep exit 2.

## In the user's Chrome

The fastest integration check is the user's own Chrome through a browser
tool attached to it (such as the Claude in Chrome extension): nothing to
launch, the real GPU, DPI and extensions. Use it to see that a change
works on the pages it affects; without such a tool, drive the page with
Playwright and say so in the report. Use the CLI instead for numbers that
must repeat: A/B between builds, GPU time over alternating rounds, sweeps
over many datasets, leak cycles.

- **Through the probe:** run JavaScript in the page against
  `window.__navaraProbe` — `state()`, `actions.*`, `render(n)`; for the
  WebGL resources, install the hooks below (`gl()` needs a page a tool
  opened).
- **Nothing is drawn while the page is still:** the view renders on
  demand, so a static page gives zero draw calls and nothing to measure.
  Call `render(n)`; without a probe, drag with real mouse input (the
  extension's drag) and repeat the same drag inside every measured
  interval. Synthetic `PointerEvent`s do not move the camera.
- **Without a probe** (another checkout, an application): hooks can be
  installed after load. `getContext("webgl2")` on the view's canvas returns
  the existing context, and three calls its methods through that object, so
  replacing `createTexture`, `deleteTexture`, `texStorage2D`, `bufferData`
  or the draw calls on it counts from then on (what `gl()` does on a page
  a tool opened).
- **GPU time:** `EXT_disjoint_timer_query_webgl2` is available in Chrome on
  macOS; a query from one rAF to the next brackets one frame. Apply the
  same plausibility rule as `gpu-time`: a value above the frame interval is
  the timer's error, not the frame's cost (ANGLE on Metal has overstated
  differences about 4×).
- Never trigger `alert` / `confirm`: a dialog blocks the extension.
- **A page left open for the user to judge speed** serves a WASM built
  with `--release` (`release`, or `debug` with the debug feature), or
  says that it does not: a dev WASM build is many times slower and reads as
  a regression. The probe's `state().wasm` tells which.
- **G-buffer writes:** read back one channel that differs between the mesh
  and what lies behind it (e.g. the shadow buffer's unlit flag, with a lit
  globe and an unlit mesh) and measure its extent.

## A/B between builds or options

Serve each variant from its own dev server: fixed port with `strictPort`,
its own `cacheDir`, `hmr: false`. Add `navaraTesting({ viewOptions })`
(`@navaramap/three-testing/vite`) to switch view options for one variant,
or to register views on pages that have no probe. Build both variants the
same way (same profile, same optimizer); a dev WASM against a release
one compares the builds, not the change. Every command prints the build
each origin serves (`wasm release|debug|dev|unknown`), and `bench`,
`gpu-time` and `shader-sweep` exit 2 on a dev or unknown build unless
given `--allow-dev`.

Captures that must match across builds:

- Nothing reloads the page while it is captured: finish WASM rebuilds
  first, and edit no file the page imports until the capture ends (the dev
  server reloads on both). Restart the dev server after adding a page
  directory: it reads the page list at startup.
- Drive the camera through the view's API or the probe, not the mouse
  wheel, whose steps vary between runs, and count rendered frames after a
  move rather than wall time.
- Set debug-pane controls one at a time and check that each shows in the
  capture.

Timings and counts:

- Start each run on a quiet machine (no compiler, optimizer or other
  automated browser running, load and free memory checked), watch for one
  starting during the run, and discard and redo a run it overlapped.
  Alternate the variants round by round.
- Counts of work per run (re-bakes, events, requests) depend on how many
  frames the run renders: a camera moved by wall time takes fewer steps
  on the slower build. Compare counts on a camera advanced per frame, and
  compare totals over the move and the settle together.
- Check that each run loaded its data (a count of what was drawn, failed
  requests) and redo the ones that did not: a run whose remote tiles never
  arrived shows almost no work and looks like an improvement.
- A CPU profile attributes the time of an inlined function to its caller,
  so a split inside it is a guess. Before blaming a function, build with
  the suspects `#[inline(never)]` (temporarily) and profile again.
- Before calling two captures identical, check that they show the content
  (not a blank or an unset camera): two blank images match byte for byte.

## Scripts driving a page

- A script run with tsx (esbuild `keepNames`) wraps named functions inside
  a `page.evaluate` callback in `__name(...)`, which the page does not
  define: pass the callback as a string, or define it first with
  `context.addInitScript("globalThis.__name = (f) => f")`.

## Report

One row per check, every cell filled ("none" is an answer):

| Check and command | Ran (pages, datasets, clicks, hits per feature, captures) | Verdict | `errors` / `failedRequests` | WASM (release or dev) | Timing: what bounds it, and the changed part's share | Browser, viewport, DPR | Dev server command (port, `strictPort`) | Not covered (poses, zoom levels, terrain, datasets) | Planted faults missed |
| ----------------- | --------------------------------------------------------- | ------- | --------------------------- | --------------------- | ---------------------------------------------------- | ---------------------- | --------------------------------------- | --------------------------------------------------- | --------------------- |

A dev build changes timings and can change behaviour, so the WASM column,
taken from the build the command printed, limits every timing claim. A
timing row (`bench`, `gpu-time`, a frame time) names what bounds the
time, from a profile or a counter (the hot function of a CPU profile, draw
calls, texture uploads), and how long the changed part took: a change saves at most the
time its part took, so a larger difference measured something else (a
cache, work that did not happen) and the row is inconclusive. Other rows
write "not a timing". The numbers come from a run on the final files:
rerun the check after the last edit, a format pass included. Plant faults
in engine sources only with the dev server stopped or on a copy, and show
`git diff --exit-code -- <path>` after reverting.

## Turn findings into tests

A Bombadil or sweep violation is a lead, not a test: reproduce it with a
deterministic script (a fixed action list through the probe, as `leak` does),
then keep that script as the regression test. Exploration results never
gate a change; the deterministic script does.

## Red flags

- A/A differences as large as the A/B ones: something still animates or
  streams (clouds, `uTime`, a camera the page moves after your pose).
- A noise floor measured on one variant only. An outlier capture on the
  other side (a basemap tile that arrived late) looks exactly like a
  regression; the floor is the largest of A/A and B/B, and an A/B
  difference that does not repeat on a second pair of captures is not one.
- A capture taken before the page's own setup went idle: the page's camera
  code overrides the requested pose.
- An oracle that imports the engine's decoder: it agrees with every bug.
- A self-written oracle never compared with an existing tool: it can share
  the engine's misreading of the spec. Prefer the tool itself as the
  oracle; otherwise run the tool (proj4, CesiumJS, dssim) on the same
  inputs in a `*.reference.test.ts` beside the oracle, as this package
  does, and port the tool's own unit-test vectors for the same semantics.
  Frozen output of the tool goes stale when the tool is updated.
- A 3D Tiles length semantic (`BATCH_LENGTH`, `INSTANCES_LENGTH`,
  `POINTS_LENGTH`) read as a plain number: it may also be `[n]` or a
  `{byteOffset}` into the feature table binary.
- A measured run that overlapped another build or browser on the same
  machine: discard it and run again, do not average it in.
- `settled` behind `started` once a race is idle: the page applied a stale
  load, or none.
