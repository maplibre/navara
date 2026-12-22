---
name: navara-engine-dev
description: >
  Coding rules and design invariants for developing Navara itself. Use when
  adding, modifying, or reviewing any code in this repository — Rust crates,
  WASM modules, shaders/glsl, or the TypeScript packages under web/; for
  application code that merely uses @navaramap/three, use navara-usage
  instead.
---

# Navara engine development

## Read the matching guide first

`guide/` holds a deep-dive per subsystem, named by topic. Before non-trivial
work, list `guide/` and read the file(s) covering the area you touch. When a
change alters behavior a guide documents, update the guide in the same
change.

Write guides, skills, comments and READMEs concisely: state each fact once,
in the one place it belongs, and link to it elsewhere. Cut sentences that
restate a heading, an earlier section, or another guide; skip rationale the
reader does not need to apply the rule. Write for a reader who was not in
your session: leave out context only it had (an investigation, a measurement
run, a rejected attempt, "now" / "previously"), or state it as a
self-contained present-tense fact a newcomer can verify against the code.

## Specifications and verification

Standard specs are followed, deviations in the docs support tables;
Navara's own behaviour is specified by its tests and models, and what no
test covers is a coding rule below. Plan, test and verify changes with
navara-verify.

## Public API design

When a change adds or reshapes a public API (an option, a callback, an
export), choose its shape with [references/api-design.md](references/api-design.md):
a firm core extended by plugins and descriptors, official extensions on
the public API only, a style by role (declarative config, pure evaluators,
imperative camera/query/math), one general mechanism, prior-art names and
semantics, names from the user's concepts, defaults the user already sees,
named exports.

## Coding rules

- **Write it here before depending on it.** A new npm package, crate or
  GitHub Action meets the criteria of
  [references/dependencies.md](references/dependencies.md), or the code is
  written in the repository; the user decides each new dependency.
  `pnpm check:deps` (in `cargo make lint`) lists the dependencies a change
  adds and enforces exact versions, pinned actions and the release age.
- **Read a dependency's tracker before working around it.** When a
  package, crate or tool lacks support or misbehaves, search its issues,
  pull requests and releases before writing a workaround, dropping it, or
  giving up the capability that needs it; follow
  [references/dependencies.md](references/dependencies.md), "When a
  dependency falls short".
- **Logic goes in Rust; the frontend keeps only what the platform owns.**
  Navara is a headless engine, and that is its value: GIS processing and
  engine state live in Rust so the renderer can be replaced (Three.js
  today; other languages and native platforms such as Vulkan later), and
  every frontend gets the same behaviour without reimplementing it. Rust
  also gives the logic its type system and keeps it free of GC pauses that
  stall a frame. So logic that depends on neither I/O nor the rendering
  engine goes in Rust, even where TypeScript would run faster. Write logic
  in TypeScript only when it needs the platform — I/O (fetch, files),
  workers, shaders and GPU resources, the renderer's objects, DOM and
  browser APIs — or when Rust makes it measurably worse for the user (a
  dropped frame, a longer load) after the crossing itself was fixed:
  batch the calls, move the loop into Rust, hand data over by handle (e.g.
  a per-vertex path called once per vertex across the WASM boundary). That
  exception trades portability for speed, so it is the user's decision,
  with the measurement. The plan names the exception for each piece of
  logic it puts in TypeScript.
  Logic already in TypeScript that a second frontend would also need is
  moved when a change rewrites it anyway; otherwise it is recorded as a
  follow-up, not moved in passing.
- **Frontend code goes in its subsystem's class, not in `ThreeView`.**
  This is the TypeScript that the rule above keeps in the frontend.
  `ThreeView` (`web/navara_three/src/index.ts`) wires the engine, the
  renderer and the subsystems together, runs the frame loop and keeps
  what they share, such as the frame request; it passes each subsystem
  what it needs, values from the engine included. The subsystem keeps its
  state and makes its decisions, down to whether and when it needs
  another frame: `TileTextureCompositor.setLineZoom(zoom, settled)` takes
  the engine's values, `needsLineFrame` answers, and `ThreeView` only
  asks for the frame. The owner is the class that reads and writes the
  data, not one that merely holds the objects involved:
  `TexturizedSceneByTileCoordinates` holds the draped meshes of each tile,
  `TileTextureCompositor` bakes them and keeps the bake's state. When no
  class owns the data, add one beside the subsystem, so it is read and
  unit-tested without a view. Code already in `ThreeView` is moved out on
  the terms the rule above sets for logic already in TypeScript.
- **Each side of the WASM boundary decides from what crosses it.** Rust
  decides from the events and reports the frontend sends; a frontend
  class acts on the events and values the engine hands it. Neither infers
  the other's state from bookkeeping of its own, so each side is tested
  alone with the messages as its input, and only the crossing itself needs
  a page or integration check (navara-verify
  `references/test-selection.md`, the row on state set on one side).
- **Design for how many objects a path touches, and how large each is.**
  Before writing a loop, a copy or a serialization, name what it iterates
  and how often it runs (per frame, per update, per load). Features are
  heavy: a source holds thousands to tens of thousands, each possibly with
  large `properties`, so iterating, cloning or sending all of them is a
  load-time cost, never a per-frame or per-update one, and their
  properties stay behind a handle rather than being copied. Layers are
  light: hundreds to a few thousand at most, so a pass over every layer is
  acceptable on an update path. When a design needs the heavy kind
  touched on a frequent path, change the design (index it, keep it
  incremental, move the work to load) rather than the loop.
- **A change to one value never touches every feature.** Updating a
  material, a style value or a per-feature attribute costs O(1) or O(the
  features written); a pass over all features or batch ids (rewriting
  slots, re-evaluating) is too heavy for an update path. Prefer a design
  that needs no such pass, e.g. leaving an unwritten slot to fall back to
  the material.
- **Dates inside a package are Temporal; `Date` stays at its edge.**
  Calendar math, time zones and reading or writing date strings use
  `Temporal`; ESLint rejects the `Date` forms
  (`web/eslint.config.common.mjs`). A `Date` appears only where the public
  API or a dependency takes or returns one (`atmosphere.date`,
  astronomy-engine): convert with `date.getTime()` and `new Date(ms)`. A
  time that is only compared, interpolated or cut to a UTC day stays a
  number of Unix ms. `Temporal.Instant.fromEpochMilliseconds` throws on a
  fraction or `NaN`, which `new Date` takes: truncate or check first.
- **Never read the global `Temporal`: older Safari and Node lack it.** The
  polyfill (`temporal-polyfill`, about 19 KB gzipped) stays out of
  `@navaramap/three`. A package with an async entry point awaits a loader
  that imports it only where the browser has no `Temporal`
  (`web/navara_three_plugins/src/temporal.ts`). Code bundled into a
  single-file worker cannot split it off, so `navara_three_flood_mesh`
  imports it statically.
- **Reuse the subsystem's existing mechanisms.** Each guide documents the
  sanctioned patterns (e.g. BATCH_TEXTURE.md "Slot mechanisms"); extend the
  nearest one instead of inventing a new mechanism. Keep semantics identical
  across every mesh type sharing a code path.
- **A pass's outputs come from what that pass leaves.** A flag, record or
  change signal that a traversal or update pass hands on is computed from
  the state the pass ends with (or compared with the state it started
  with), not carried over from bookkeeping a previous pass kept. A value
  kept across passes goes stale when a pass skips a tile, culls it or
  takes it back, and each such path becomes a separate bug.
- **Prefer fixed defaults resolved CPU-side** over plumbing material state
  through layers or adding shader-side fallback macros/sentinels. A sentinel
  is a last resort for attributes where no meaningful constant exists.
- **Comments state only constraints the code cannot express**; design
  history and discussion (rejected alternatives, contract essays) belong in
  the PR description or a guide.
- **Delete tests a refactor made vacuous** — e.g. an assertion a
  zero-initialized buffer now satisfies by construction, or a case duplicated
  by a neighboring test.
- **Do not handle logically impossible cases.** No fallbacks, guards, or
  error paths for states the surrounding invariants already rule out — they
  add dead code and obscure the real contract. If an invariant is worth
  enforcing, assert it (e.g. `debug_assert!`/`unreachable!` in Rust, `throw`
  in TS).
- **Never assume a depth convention.** The view renders reversed depth (1 at
  the near plane, 0 at the far plane) and falls back to a logarithmic one, so
  a shader that compares depth with 1.0, takes NDC z as `2 * depth - 1`, or
  pins a quad to the far plane at clip z = w breaks in one of them. Go
  through `chunks/depth_convention` / `chunks/depth_pars_fragment`; a
  `RawShaderMaterial` gets no depth-mode define from three. See
  `guide/RENDERING_PIPELINE.md` "Depth convention".
- **A shader that branches on `gl_FrontFacing` on a transparent `DoubleSide`
  material needs `forceSinglePass = true`.** Otherwise three draws a `BackSide`
  and a `FrontSide` pass: the winding flips, so `gl_FrontFacing` is true from
  both sides, `DOUBLE_SIDED` is not defined, and `needsUpdate` fires every frame.
- **Decode a data texture through `<img>` (`TextureLoader`), not an
  `ImageBitmap`.** iOS Safari zeroes the RGB of alpha-0 texels in an
  `ImageBitmap` even with `premultiplyAlpha: "none"`, and `GLTFLoader` uses
  `ImageBitmapLoader` on Safari 17+, so IDs stored as `(id, 0, 0, 0)` all read
  0. See `loaders/featureIdTextures.ts`.
- **Count the worst case when a shader path adds a sampler, varying or
  uniform.** Count every chunk that can be on the same material at once:
  PBR maps, CSM cascades, environment map, water, batch and feature ID
  textures, tile layers. Compare the total with the WebGL 2 minimums that
  mobile GPUs report, not desktop limits: 16 fragment texture units, 15
  varying vectors, 224 fragment uniform vectors. The tile path reserves
  its units as `capabilities.maxTextures - NUM_CASCADED_SHADOW_MAPS`
  (`web/navara_three/src/index.ts`). Other paths have no such budget and
  need their own count. Varyings pack per interpolation qualifier (`flat`
  and smooth separately), and a scalar can fill the free component of a
  vec3 row, so count rows, not variables.
  Near a limit, confirm on a device (navara-mobile-device-debug).
- **Check a capacity against its worst case once, at the first
  allocation.** A texture, buffer or ID space that grows row by row is
  checked with every row the type can allocate, so a later growth never
  fails half-way. Over the limit, report it once and fall back to a path
  that needs no growth.
- **A value the GPU derives over time is derived the same way wherever it
  is read.** Every pass that draws the feature (pick, shadow, depth
  pre-pass, drape bake) goes through the owning material's hook, so it
  draws the same value. A CPU consumer (declutter, placement, visibility
  checks) computes it with the shader's formula; if it cannot, the value
  applies at once on that mesh type.
- **A soft edge ends at the nearest cut.** A fade, blur or antialiased edge
  must reach zero where the first of the geometry, a discard test or a clip
  ends the shape; when these use different sizes (a polyline's side is
  built from the center-line width, its round cap tested at the
  fragment), fade to the minimum of them, or a hard rim remains.
- **Frontend job handlers execute; the engine schedules.** JS never queues,
  caps, dedupes or prioritizes engine events; Rust decides admission and
  order (`RequestLimits`, `WorkerLimits`, `Priority`). Async work registers
  a `JobHandler` with `JobDispatcher` (`web/navara_core/src/event/`, see
  `guide/FRONTEND_JOB_PROTOCOL.md`). In a handler:
  - After every `await`, skip `set*` / `mark*` / buffer-store writes once
    `abort.signal.aborted` is set: a late `setU8` resurrects a freed handle.
    Worker-task delegators instead go through `runDelegatedWorkerTask`,
    which always settles them, and pool promises through
    `settleWorkerTask(signal, promise)`.
  - Never `free()` an event (the dispatcher does); read a nested getter
    (`event.task`, `event.feature`) once and free what you do not hand on.
  - Caches keyed by a shared tile handle or URL identity-check on delete:
    another entity's add may land before this one's remove.
  - Pool work outside delegated tasks goes through `queueTask` without JS
    gating (the engine sees it as `WorkerLimits.external_load`). A thread
    outside the pool holds `reserveWorkerCore()` while it works. Outside
    `navara_three`, take these functions as arguments (e.g.
    `FontManager.setWorkerCoreReservation`): each package bundles its own
    `@navaramap/worker`, so an import reaches an uninitialized pool.
- **A superseded request changes nothing visible:** a newer dataset,
  camera target or style drops the older one's completion
  (`navara-testing sweep --race` checks datasets).
- **Initialize a wasm-bindgen module on the main thread through one shared
  promise.** The generated init returns early only after a call has
  finished; a second call while the first is in flight instantiates again
  and swaps the module, leaving objects made from the first instance on
  stale memory. The `@navaramap/engine*` packages stay external, so the page
  has one copy of each, but the TS packages bundle each other
  (`navara_three` carries its own `three-api` and `font`), so a module-level
  memo is not shared between callers. A module initialized from more than
  one package keeps its promise under a `Symbol.for` key on `globalThis`:
  `@navaramap/engine-api` uses `"@navaramap/engine-api/init"`
  (`initNavaraApi`, and `ensureApi` in `navara_font`); a new caller reuses
  that key and its reset-on-failure handling.
- **An asset used only inside a worker must also be referenced from the
  main bundle.** A consuming bundler copies a built worker chunk as an opaque
  file, so a `.wasm` referenced only from worker code is never emitted into
  the app's build — it works in dev and fails in a production build. For a
  wasm-bindgen package, keep a side-effect `import "@navaramap/engine-…"` in
  the main entry: the consumer then emits the same hashed `.wasm` next to the
  worker chunk. For any other asset, import it with `?url&no-inline` on the
  main thread and pass the URL to the worker (`decodeDracoAsync`). Verify
  with the production build of `web/integration-tests/navara-three`.
