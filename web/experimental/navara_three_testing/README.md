# @navaramap/three-testing

Tools to make pages built on [`@navaramap/three`](../../navara_three) verifiable and measurable: a browser probe a page exposes for UI property tests, a Vite plugin that hands every `ThreeView` to the Node tools, and Playwright-based Node APIs and a CLI for A/B image comparison, GPU frame timing, picking oracles and dataset sweeps. Install it as a devDependency. Published in nightly builds only.

The package has five entries. `@navaramap/three-testing` is the browser part and imports nothing at run time, so it is safe in a page's bundle. `@navaramap/three-testing/shaders` draws a mesh descriptor's shader cases in a browser test and needs the optional peers `@navaramap/three` and `three`. `@navaramap/three-testing/vite` is the Vite plugin. `@navaramap/three-testing/node` and the `navara-testing` CLI need the optional peers `playwright` and `sharp`; `@navaramap/three-testing/bombadil` needs `@antithesishq/bombadil`.

## Exposing a probe from a page

A probe is the page's machine-readable state and the actions a test may call, published as `window.__navaraProbe`. Tests read `state()` and drive the page through `actions`, never through the page's own variables.

```ts
import {
  createLoadSequence,
  exposeDebugProbe,
  waitIdle,
} from "@navaramap/three-testing";

const loads = createLoadSequence();

async function load(url: string) {
  const seq = loads.begin();
  const tileset = await (await fetch(url)).json();
  if (!loads.isLatest(seq)) return;
  frame(tileset);
  loads.settle(seq);
}

exposeDebugProbe(
  view,
  () => ({ loadSeq: loads.state.started, framedSeq: loads.state.settled }),
  {
    select: (url: string) => void load(url),
    settle: (ms: number) => waitIdle(view, ms, loads),
  },
);
```

`state()` returns `{ idle, idleCount, errors, wasm, memory, page }`: the engine's idle flag, the number of `idle` events, errors raised since load, how the engine WASM was compiled (see [CLI](#cli)), the memory counters a leak check compares (`retainedTiles3d`, `gpuBytesEst`, `bufferCount`, `geometries`, `textures`), and whatever `page()` returns, which must be JSON-serializable. `waitIdle(view, ms)` resolves `true` once the view is idle, or `false` after the timeout; it waits two frames first, because the idle flag only clears once the engine has processed the caller's last change.

`createLoadSequence()` orders overlapping async loads so that only the newest one applies its result. Check `isLatest(seq)` after every `await`, call `settle(seq)` where the result takes effect, `end(seq)` where a load ends without one (a failed fetch), and `invalidate()` when an action (a clear) makes loads in flight stale without starting one. Given the sequence, `waitIdle(view, ms, loads)` first waits for the newest load to settle or end: the engine's idle does not cover a fetch the page makes before it hands the engine work, so a `settle` action without it can read the state before that fetch lands. With `started` and `settled` in the probe state, a property can assert that the page never applies a stale load. An action that sets a UI value and then refreshes the UI may also trigger the UI's change handler; compare `state.started` before and after to avoid starting the load twice.

Besides `state()` and `actions`, every probe has `render(n)`, which draws n frames although nothing changed (the view renders on demand, so a still page draws nothing to measure), and `gl()`, which lists the WebGL textures (internal format and size) and buffers alive that were created after the probe was exposed. `gl()` needs a page a tool opened with `trackGlResources` (`leak` does, to report what each cycle leaves behind); elsewhere the probe leaves the page's WebGL context untouched and `gl()` throws.

When the Node tools' init script is installed, `exposeDebugProbe` also registers the view with `globalThis.__navaraBench`, so a probe page works with every command without the Vite plugin.

## Drawing a descriptor's shader cases

A mesh descriptor that builds what it draws in a function of its config declares its shader cases with `defineMeshShaderCases` (from `@navaramap/three`). A Vitest browser mode test then draws each case once, in each depth mode, in the G-buffer passes under each of `GBUFFER_LAYOUTS` (none of the optional buffers, the normal alone, all of them), and with the view's `lit` on and off, without a `ThreeView`:

```ts
import {
  DEPTH_MODES,
  createShaderTarget,
  drawMeshShaderCase,
  meshShaderDraws,
  type DepthModeName,
} from "@navaramap/three-testing/shaders";

describe.each(Object.keys(DEPTH_MODES) as DepthModeName[])(
  "%s depth",
  (mode) => {
    const target = createShaderTarget(mode); // null where the browser cannot draw it
    afterAll(() => target?.dispose());
    it.skipIf(!target).each(meshShaderDraws(CASES))("$name", async (draw) => {
      if (!target) return;
      expect(await drawMeshShaderCase(target, CASES, draw)).toEqual([]);
    });
  },
);
```

`drawMeshShaderCase` gives the materials what a view gives them in that pass (three's built-in shaders with the G-buffer outputs, the defines, the drape in `"draped"`, the picking code in a `pickable` case, of a `PickableInstancedMeshWrapper` for an `InstancedMesh` and of a `PickableMeshWrapper` otherwise), and returns the errors thrown while building or drawing, the logs of shaders that failed to compile or link, WebGL errors, and a draw that drew nothing. An `InstancedMeshDesc` gives `build` the mesh `createInstancedMesh` builds from the parts its hooks return, as its `createMesh()` does. The descriptor docs: https://navara.world/docs/three/core/custom-desc/#testing-the-shaders

## Vite plugin

```ts
import { navaraTesting } from "@navaramap/three-testing/vite";

export default defineConfig({
  plugins: [navaraTesting({ viewOptions: { reversedDepthBuffer: false } })],
});
```

The plugin rewrites the module that defines `ThreeView`, found by its content, so it works on the source in this repository and on the published build in `node_modules`, pre-bundled or not. `init()` then calls `globalThis.__navaraBench?.register(this)`, and `viewOptions`, when given, are merged over the options of every `new ThreeView(options)`. The build fails if the anchors it looks for are gone.

For an A/B of two builds or two option sets, run one dev server per variant, each on a fixed port with `strictPort: true`, its own `cacheDir` (two servers sharing one dep-optimizer cache invalidate each other) and `hmr: false` (a reload in the middle of a capture spoils it). The first load on a fresh `cacheDir` can time out while Vite optimizes dependencies; `openPage` retries once.

## CLI

`navara-testing <command> --help` describes a command's options, input files and output. Every command takes `--channel chrome` (the system Google Chrome) or `--executable-path`, and `--headed`. Without either, Playwright's own Chromium is used, falling back to the system Chrome when it is not installed. Headless Chrome runs with `--enable-gpu --ignore-gpu-blocklist`, plus `--use-angle=metal` on macOS, without which WebGL falls back to software. A variant is `name=port` (on `http://localhost`) or `name=origin`, with distinct names of letters, digits, `_`, `.` and `-`.

Every command exits 0 on a pass, 1 on findings (`sweep`, `pick-oracle`, `leak`) and 2 on a usage or tool error or when it had nothing to judge: no case or dataset, no pick, a page that never went idle. A run whose view never went idle is "not run", never a pass; a page's `errors` and `failedRequests` fail a check and void a measured run. A 404 on a tile URL (a path ending in `{z}/{x}/{y}`, without the extension of 3D Tiles content or a subtree, `.b3dm`, `.i3dm`, `.pnts`, `.cmpt`, `.glb`, `.gltf` or `.subtree`, which a tileset requests only where it exists) is the source saying it has no data there, so it does neither: each page prints one `tile-404 <template> <n> of <m> requests` line per URL template on stderr, after `check with the user:` when every request to the template 404'd. The measuring commands (`ab-visual`, `gpu-time`, `pick-accuracy`, `bench`) exit 0 whenever a run counted and mark the others "not run" in their output; `shader-sweep` exits 2 when any of its page loads did not count, since every score is relative to another config.

Every command prints, to stderr, how the engine WASM of each origin it opens was compiled and whether the page has a probe, `navara-testing: <origin> wasm <build>, probe <yes|no>`, the first time and again whenever it changes (a rebuild during the run). The build is `release`, `debug` (optimized, with logging and the panic hook), `dev` (the unoptimized dev profile, many times slower) or `unknown` (no registered view, or a WASM that predates the report). A dev build reads as a regression, so the timing commands, `bench`, `gpu-time` and `shader-sweep`, exit 2 on a `dev` or `unknown` page unless given `--allow-dev`; their output records the build (`wasm`).

```sh
navara-testing ab-visual --cases cases.json --variants old=5195,new=5196 --out ab/
navara-testing gpu-time --cases cases.json --variants old=5195,new=5196 --rounds 3 --out gpu.json
navara-testing pick-accuracy --cases cases.json --variants old=5195 --out picks.json
navara-testing shader-sweep --url http://localhost:5195/examples/clouds.html --configs sweep.json --out sweep/
navara-testing bench --url http://localhost:5195/examples/terrain-mvt.html --scenario path.json --out bench.json
navara-testing sweep --url http://localhost:5195/examples/debug-3dtiles.html --out sweep.json
navara-testing pick-oracle --url http://localhost:5195/examples/debug-3dtiles.html Batched/BatchedWithBatchTable
navara-testing leak --url http://localhost:5195/examples/debug-3dtiles.html --baseline Tilesets/Tileset Metadata/StructuralMetadata
```

`ab-visual` captures every case `--repeats` times (default 2) on every variant, each from a fresh page load, alternating the variants within a round. The pairs of a variant with itself (A/A, B/B) give the noise floor; measuring only one side misses an outlier capture on the other (a basemap tile that arrived late), which then reads as a regression. Per case it prints a verdict for each variant against the first: `not run` when a capture of either variant never went idle or logged an error or a failed request, else `differs` when every repeat exceeds the floor, `within floor`, `inconsistent` when the repeats disagree, or `unstable captures` when one self pair is over ten times another; retake with `--repeats 3` before reading the last two. Each capture waits until the page's own setup goes idle before setting the case's pose (otherwise the page's camera setup overrides it), then nudges the camera every second until the view stays idle, because streaming stalls at a static camera. It averages eight screenshots while rendering continuously, which cancels TAA jitter, and freezes cloud drift from the effect's first frame. Pairs are scored by SSIM (8x8 windows, stride 4), PSNR, the 99th percentile of the per-pixel difference and grid picks; for each pair it writes a blind sheet, with the two crops labeled X and Y in random order, and a heatmap, plus `report.json`, and `blind-key.json` to reveal which is which after judging. External requests are recorded into `--cache` (default `.navara-testing/netcache`) and replayed, so every variant sees the same bytes; only 2xx responses are stored, so a 5xx, a 429 or a network error is fetched again next time rather than replayed, and `--offline` answers misses with 404, which count as failed requests whatever the URL (a tile's included), since the source was never asked. A comparison needs at least two variants.

`gpu-time` measures each case on each variant twice per page load, alternating the variant order per round. The synchronized measurement ends every frame with a 1 px `readPixels` in the view's `postRender`, so the GPU finishes the frame before the next one starts: `spanP50` runs from `preRender` to the end of that readback (the frame's CPU submission plus its GPU execution) and `intervalP50` between successive readbacks. The timer measurement brackets `preRender`..`postRender` with `EXT_disjoint_timer_query_webgl2` and records the rAF interval of the same frames; because frames pipeline, the GPU time of a frame cannot exceed that interval, nor the synchronized frame, so a timer value more than 10% above either is marked `plausible: false` with its reasons. ANGLE on Metal (macOS) fails this check: its timer reports roughly the synchronized span, CPU included. The output is `{ trust, summary, runs }`, where `summary` holds the medians over rounds, the spread of the synchronized value between page loads and the change against the first variant, and `trust` names the measurement to read (`timer` only when every timer value is plausible). `--sync` (or `--mode sync`) skips the timer. A run that measured nothing (`--mode timer` without `EXT_disjoint_timer_query_webgl2`) is "not run". `pick-accuracy` checks depth picks against the analytic WGS84 hit on the same camera ray where the surface is the bare ellipsoid; a case with no pick there is "not run".

`shader-sweep` finds the first effect whose `addEffect` desc has the key `--effect` (default `clouds`) and assigns each config's `set` onto that effect's `handle.ref.raw`. Configs are independent: before each one, every key any config (or the spec's `base`) sets is restored to its value at page load, then `base` and the config's `set` are assigned. A key that reads back `undefined` (write-only, such as a quality preset) cannot be restored, and one whose setter changes another key may not be; the run warns about both, and `--reload` opens a fresh page per config instead. Per config it renders `--converge` frames, records the synchronized frame time (`syncP50`, the number to compare), the timer value with its plausibility and the rAF interval, then scores an averaged capture against the reference, within the pixels the effect changes when `maskFrom` names an effect-off config. The cost of a config is its `syncP50` minus the effect-off config's in the same round; after the capture round, `--rounds` (default 3) opens a new page load per round and measures every config again in the order rotated by one, so each config reports its cost per round and the min–max (`costRuns`, `costMin`, `costMax`, `costMedian`). The reference is measured again on a separate page load as the A/A pair (`aa` in `results.json`; `--aa none` skips it), so a config differs from the reference only where it scores below that pair. An effect the page added before the view was registered counts as well. `bench` drives a camera path whose pose is a function of the frame index and reports frame timings, WebGL call counts (`--count-gl`) and memory; a run whose view never went idle at the first or the last pose is "not run". The scenario is checked before the browser starts: an unknown key, fewer than two keyframes or a path of no frame is a usage error (exit 2).

`sweep`, `pick-oracle` and `leak` drive a probe page; a dataset id the page does not list (`page.datasets`, `page.datasetUrls` for `pick-oracle`) is a usage error (exit 2), and so is a case name `--only` gives that the cases file lacks. `sweep` loads each listed dataset (`page.datasets`) once and compares what happened with the dataset's `expect` in `page.datasetUrls`: `"renders"` (at least one feature) or `"unsupported:<support table row>"` (no feature, the content skipped), taken from the docs support table rather than from what the page does. It exits 1 listing every dataset whose outcome differs or whose load logged an error or a failed request; a dataset whose `settle()` returned `false` is "not run" (exit 2 when nothing failed), because a dataset that has not loaded yet shows no feature and would meet an `unsupported:` expectation. For each dataset that renders it clicks a grid (`--pick-grid`, default 7x5) and lists those whose features are declared but none can be picked, as support-table overclaim candidates. It then races pairs of two distinct datasets, selected 30 ms apart (with one dataset, pass `--race 0`), and requires the camera to end framed for the second (`loadSeq` equal to `framedSeq`), with no page error or failed request during the race; a race whose newest fetch failed is reported as that, not as stale. `pick-oracle` decodes the batch table of every B3DM, I3DM and PNTS content the tileset lists and every GLB/glTF content's `EXT_structural_metadata` property tables (strings, booleans, enums and arrays included, with `noData`, `default`, `normalized`, `offset` and `scale` resolved, a table's `offset`/`scale` overriding its class's), and resolves tileset, tile, content and group metadata (3D Tiles 1.1, and 1.0 `3DTILES_metadata`) independently of the engine, then clicks a grid and requires every picked feature to match a decoded row and its content's metadata. It does not follow external tilesets or CMPT contents (listed as `notFollowed`), so a pick on one of their features is a mismatch, A dataset whose tileset, schema or content cannot be fetched, where no click picked a feature, or whose view never went idle, is "not run". Without `datasetUrls` on the page, tilesets are read from `--base`, by default CesiumJS's `Specs/Data/Cesium3DTiles` at a pinned commit. Feature ID textures get a coverage check instead: the distinct IDs each texture holds (without `nullFeatureId`) are decoded, and the distinct features picked must not outnumber them; a pick reports the engine's batch id, not the texture's ID, so the check is by count. `leak` repeats load and clear (`--cycles`, at least 3: the growth is a slope over the cycles after the first) and prints the memory after each clear, and judges each dataset's growth per cycle of textures, geometries, buffers, `gpuBytesEst` and `retainedTiles3d`: it exits 1 when a kind grows by 0.5 per cycle (64 KiB for `gpuBytesEst`). Without `--baseline` the raw growth is judged, so a leak every dataset shares flags each of them. With `--baseline <id>` the baseline dataset's growth is subtracted first, scaled by the ratio of the tiles each dataset holds while loaded (unless `--scale none`), since a leak every dataset shares, such as tiles kept on delete, grows with the dataset's size; a dataset's own tile retention does not change that ratio, so it still shows. Counters read in a cycle whose view never went idle are not judged: that dataset is "not run".

Example cases and a scenario are in [`examples/cases`](examples/cases); a `shader-sweep` file is in the navara-shader-quality skill, [`references/clouds-sweep.json`](skills/navara-shader-quality/references/clouds-sweep.json).

## Node API

`@navaramap/three-testing/node` exports the parts the commands are made of: `launchBrowser`, `openPage` (bench init script, network cache, `errors` and `failedRequests` collected from the first load, requests the page aborted itself (`net::ERR_ABORTED`) and 404s of `{z}/{x}/{y}` tile URLs (without a 3D Tiles content or subtree extension) left out (from `errors` too, Chrome's console line for each, a replay miss's included) but a request a replayed cache does not hold kept in `failedRequests` whatever its URL, the tile 404s counted per URL template in `tileResponses` and printed by `close()`, one retry, the page's `wasm` build and `probe`, and with `refuseDevWasm` the `timingRefusal` of a dev or unknown build), `settleAtPose`, `goToPose`, `waitIdle`, `freezeAnimation`, `captureAveraged`, `pickGrid`, `measureGpuFrameTime`, `measureSyncFrameTime`, `viewEnv`, GPU-timing checks (`checkTimer`, `summarizeGpuTime`, `trustedMeasurement`), image metrics (`compareImages`, `ssim`, `effectMask`, `largestDiffWindow`, `blindSheet`, `contactSheet`), WGS84 math (`toEcef`, `geodeticHeight`, `hitEllipsoid`, `pickAlongRayError`), `decodeBatchTable`, glTF metadata (`loadGltf`, `decodePropertyTables`, `listFeatureIdSets`, `textureFeatureIds`), `resolveEntity`, `collectTilesetExpectations` (throws on a fetch outside 2xx; lists the external tilesets and CMPT contents it does not follow in `skipped`), `parseScenario` and `poseAt`. The page-side functions need a page opened with `openPage` and a view registered by the Vite plugin or a probe.

## Bombadil

`@navaramap/three-testing/bombadil` helps write [Bombadil](https://github.com/antithesishq/bombadil) specs over a probe page: `extractProbe()` reads the probe state each step, `noProbeErrors`, `settlesWithin(ms)` (an action and its property), `returnsToBaseline(name, cycle)` (resource counters after a create/delete cycle run twice must match), and `latestActionWins(probe, latest, applied)`. A custom action stores what it observed with `recordResult` and the property reads it back with `extractResult`. [`examples/3dtiles.spec.ts`](examples/3dtiles.spec.ts) is the spec for the 3D Tiles debug page:

```sh
bombadil browser test --time-limit=5m http://localhost:5195/examples/debug-3dtiles.html examples/3dtiles.spec.ts
```
