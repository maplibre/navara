# Choosing tests by the code's characteristics

Choose the test by what the code does, not by which module it is in. A
change usually has several characteristics; take the union. The spec column
says which oracle the test uses (SKILL.md "Two kinds of specification").

| The code…                                                                                   | Spec                                                     | Test                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| interprets outside data (tiles, binaries, styles, user input) | own: never crashes; allocation bounded by input bytes | A no-panic property on corrupted inputs and a time-boxed fuzz target. Per declared count or length, a few-byte input that declares the largest value: the bytes allocated and the IDs taken grow with the input size, not with the declared count, on every side that allocates from it. |
| rejects part of an input (a feature ID set, a texture, a property) while applying the rest | own: never crashes; results stay per feature | Validate the whole part in one function before its first side effect. Per rejection reason, assert that the result equals the result for the same input without that part. |
| resolves URIs between resources (glTF images and buffers, tileset content, schema URIs) | standard: RFC 3986 §5 and the format's URI section | Example tests for relative, `../`, root-relative, `data:`, absolute and query-merge cases, plus a corpus dataset whose resources sit in another directory, loaded with no response ≥ 400. |
| follows a standard                                                                          | standard                                                 | A property whose generator and expectation come from the spec text; a sweep of the official sample corpus on a probe page, expecting what the support table says. A support table kept as data (`docs/src/content/docs/maplibre_style/supported.json`) can be compared with the implementation's constants in a test. |
| has an executable reference implementation (spec-sources.md)                                | standard                                                 | Differential tests on chosen boundary cases and generated inputs, through a normalization layer. Random garbage inputs are mostly noise.                       |
| implements a feature the reference implementation has unit tests for (CesiumJS `packages/engine/Specs`, …) | standard | Conformance tests (適合テスト): its test cases ported with their inputs and expected values, under a pinned `ref:` URL (as `web/experimental/navara_three_testing/src/node/metadata.reference.test.ts` ports `MetadataClassPropertySpec.js`); a planted fault shows the ported cases catch errors. Expected values computed by hand from the spec are not a substitute (test-management.md, "Validating an oracle"). |
| carries standard data to the UI (picking, attributes, metadata)                             | standard                                                 | An oracle that decodes the raw data independently and compares it with what the UI returns.                                                                   |
| maps a spec's meaning onto Navara values (defaults, units, alpha)                           | standard                                                 | "Effective value == spec value", with the spec values read from data (spec JSON, material schema), not retyped.                                                |
| optimizes without changing the result (memoization, dependency analysis, pre-filtering) | own: the same result | "With optimization == without". |
| is a pure function with an identity independent of the implementation                      | standard for math, own for Navara contracts              | The identity as the oracle (round trips, endpoint identities, conservation).                                                                                  |
| computes the same quantity on two paths (two functions, or a shader and the CPU code that mirrors it for bounds, picking or readouts) | own                                    | Path agreement over the same inputs, boundary and out-of-range ones included. For a shader path, render known inputs, read them back (pixels or picks) and compare with the CPU path ("Readback checks" below). |
| is numeric or geodetic, or iterates to converge                                             | standard                                                 | Generators that mix in singular points (poles, antipodes, zero length), and a timeout per case.                                                                |
| updates a total incrementally or mirrors state                                              | own                                                     | Model-based property over operation sequences.                                                                                                                  |
| keeps state across frames and receives asynchronous completions in any order               | own                                                     | Headless state exploration with an independent expectation model ([state-exploration.md](state-exploration.md)).                                             |
| sets state on one side that the other side must honour when it creates something (a Rust flag the frontend reads at spawn, a JS option Rust reads at build) | own | A test on each side for the creation path — not only for the change event — plus one probe-page or integration check that crosses the boundary. |
| creates, destroys or switches things from the UI (layers, sources, datasets, views)         | own                                                     | UI property test on a probe page: resources return after a cycle, the latest action wins, no errors (navara-page-testing). Turn violations into scripts.      |
| decodes standard data in a shader (feature IDs from texture channels, packed attributes, quantized positions) | standard | Path agreement as above, against a CPU decoder written from the spec; unit tests of the JS side do not reach the shader ("Readback checks", per-texel data). |
| changes GPU work or allocation | own: cost within the A/A floor | A/B count metrics (GL calls, allocations, bytes) over a deterministic scenario. |
| moves work in or out of the frame, or changes GPU synchronization | own: cost within the A/A floor | Wall time and CDP metrics, alternating A/B at least 3 rounds, confirmed on a device. The engine's self-reported timings can point the wrong way. |
| patches the source of three's shaders (an `onBeforeCompile` hook, `createReplacer`, a `MaterialEnhancer`, code inserted next to a chunk) | own: every shader it may meet is patched or refused as intended, and reads what the patch hands it | Run the patch over every `ShaderLib` shader it may meet, listed from `ShaderLib` itself so that a new three entry is tested too, both as three ships them and after `overrideMaterialsForMRT` (in a test file of its own: it patches the global `ShaderLib`). Assert that each is accepted or refused as intended, that the code the patch leaves alone stays byte for byte, and, with the `#include`s expanded from `ShaderChunk` as three does (`resolveIncludes` in `web/navara_three/src/test-utils/threeShader.ts`), that what the patch relies on holds: an anchor found once, a name read only where the patch has set it. Snapshot the expanded lines it relies on, so that a three update fails the test and a person reads the diff before updating it. String tests cannot see a program that fails to compile or draws in the wrong place, so then, in a browser test ("GPU checks in Vitest browser mode"), compile every patched material under each define the patch selects, G-buffer layout and depth mode, the depth material its shadow is drawn with included, and read back each number the patch claims (a precision far from the origin) against a control that must fail; and from a probe page, draw them with the engine running and compare where each draws with a place computed from the page's data. Reference: `web/navara_three/src/mesh/instanceMotion.shaderLib.test.ts`, `web/navara_three/src/mesh/instanceMotion.browser.test.ts` and `web/navara_three/example/pages/debug/motion-shaders/probeCheck.mjs`. |
| changes how a shader or effect looks or how fast it runs | own: each `quality` level names its loss | The quality/speed sweep and comparison sheets (navara-shader-quality). |
| follows rules that form a small state machine whose outcome depends on the order of events (a hand-over, a lifecycle) | own | A model in the code's language replayed against the real systems ([model-based.md](model-based.md)). |
| is a protocol or concurrent design with no code yet | own | A model property at plan time ([plan-check.md](plan-check.md)). |

## Property first

A unit test is a property when an oracle independent of the implementation
exists: an identity (a round trip, a conservation law, an endpoint), a
model, two paths that must agree, or the same result with and without an
optimization. Write examples when the only oracle is known answers: the
spec's own examples, a reference implementation's test vectors, values
another tool computes. Next to a property, examples pin what generation
rarely reaches (singular points, the boundary of a range) and each shrunk
counterexample it found, as a named test. A property whose expectation
recomputes the result the way the implementation does is no oracle, since
it shares the implementation's bugs: write examples instead ("When these
tests do not help").

## Readback checks

A check that reads rendered output back (pixels, picks, G-buffer channels)
can pass without measuring anything, so it proves itself first:

- **Calibration:** the target and the background differ in what is read,
  and the counts are non-zero; NaN fails the check.
- **Seen failing:** run it once on a variant without the feature, where it
  must fail.
- **Geometry:** a size taken at a point needs a wide shape seen obliquely
  and the thinnest case (~2 px); a threshold tested at pixel centers gets
  half a pixel of slack.
- **Per-texel data:** a synthetic tile with one quad and an N×N texture
  (every texel distinct, one null) on `debug/3dtiles?url=`; click each
  texel's center and compare the picked feature's properties (picks return
  global batch IDs) with the CPU decode. Check the byte order, the
  `texCoord` set, NEAREST without mipmaps and `NoColorSpace`.

## GPU checks in Vitest browser mode

`*.browser.test.ts` under `web/navara_three/src` and
`web/navara_three_default_descs/src` runs in Chromium with a real WebGL2
context: `pnpm -C web/navara_three test:browser` and
`pnpm -C web/navara_three_default_descs test:browser` (headless,
SwiftShader), and `test:gpu` in each (the installed Chrome on the
machine's GPU).
The repository's `pnpm test`, and so `cargo make test`, runs
`test:browser` after the unit tests, so the final loop runs them on every
change, like format and lint. Run `test:gpu` too when the diff touches
what they cover or a case below applies, and report the driver each ran
on (each test file prints it; `test:gpu` fails on a software renderer).

Write one when the claim is decided by the driver, not by JS:

- **GLSL selected by a define, a G-buffer layout or a props case compiles
  and links**: an enhancer's transform, a chunk with `#ifdef` branches, a
  define a pass stamps. Add the case to the enhancer's `shaderCases.ts`:
  its unit test transforms it as a string, and
  `shaderCompile.browser.test.ts` compiles it, and its shadow-map depth
  material, under each G-buffer layout and depth mode (an enhancer that
  supplies a whole `ShaderMaterial` shader, declaring only "shader", has
  no unit transform and no depth clone). An enhancer whose mesh styles
  features through a batch texture names its support (`batchSupport`), and
  each case compiles again with every attribute of it written; a props
  case its mesh never styles with one leaves it out (`batchOmits`). A
  `ShaderMaterial` Navara builds
  for its own work (a copy pass, picking, a bake) is drawn once through its
  class in `internalShaders.browser.test.ts`. Compile every variant a scene
  draws: a define the test never sets leaves its branch uncompiled, and a
  case that links no program proves nothing.
- **A mesh descriptor's shaders**: its `createMesh()` calls a function of
  the config and a `ShaderEnv`, and its cases (`defineMeshShaderCases`,
  one per config whose shader differs, with the pass keys it draws in)
  go in the package's `shaderCases.ts`; `shaderCases.browser.test.ts`
  draws each with `@navaramap/three-testing/shaders` in every depth mode
  and G-buffer layout, and fails on a descriptor the package exports
  with neither cases nor a reason. A descriptor that builds its material
  inside `createMesh()` from the view is moved to that shape first
  (navara-usage `references/custom-desc.md`, "Testing a custom mesh's
  shaders without a view").
- **An internal mesh whose material the view varies** (`TileMesh`): a
  function of the module builds the material from its options and a
  `state()` callback, the class only wires it to the view, and the
  browser test passes the class to `defineMeshShaderCases`
  (`mesh/tile/tileMaterial.browser.test.ts`). The cases are the programs
  the view can draw, not the product of every option:
  - an axis is a value that changes the shader source or a define;
  - a combination the shader ignores is left out (a Basic material reads
    no feature flag);
  - a value that comes from the rest of the view rather than the mesh's
    own data is an axis too (the sky's env map, a texture unit the color
    map reserves);
  - the test lists the feature keys with a type check, so a new key
    fails `tsc` until the cases cover it;
  - a count the view computes (texture slots) comes from a function the
    test calls too, never from a copy in the test.
- **A numeric property a shader or pass claims**: a precision or margin
  stated in a comment (depth copies, packing, nudges), an encode/decode
  pair, how an attachment blends. Render known inputs into a target, read
  them back and compare ("Readback checks"), as
  `AllDepthCopyPass.browser.test.ts` does. What reaches each G-buffer
  attachment from each scene, and what a blended mesh keeps of what lies
  behind it, is `CustomRenderPass.browser.test.ts`: a new scene, buffer or
  write macro gets its rows there.
- **A shader path that mirrors CPU code** ("computes the same quantity on
  two paths"), when data textures and uniforms can set its inputs without
  the engine.

Use another kind for:

- what a page draws, picks or loads with the engine running: a probe page
  (navara-page-testing); the browser tests stay below the engine, with no
  `ThreeView`, engine or workers (the geodetic WASM module that
  `initNavaraApi()` loads is allowed);
- how a shader looks or how fast it runs: navara-shader-quality;
- a claim that holds only on phones (lowp and mediump honoured, tile-based
  GPUs): a device (navara-mobile-device-debug); desktop drivers run them
  at highp;
- what a string or a JS-side check decides (a marker in the shader, a
  define stamped, a uniform set): a unit test, which needs no browser.

Run a new browser test on both drivers before relying on it: their
rounding differs, and a fault can show on one only. Its opening comment
lists the faults planted by hand and which driver caught each, and a
readback test has a control that must fail (pushed past the surface, it
is hidden), so a probe that never drew cannot pass. Browser mode has its
own config (`vitest.browser.config.ts`): `pnpm mutants` skips a package
whose `vite.config.ts` enables it.

## When these tests do not help — use another kind

- Policy or wiring across crates or systems (a key both sides must derive the
  same way) → an integration test, or one shared function for both sides.
- A fix that adds a missing feature → no property exists before the fix;
  write example tests for the new behavior.
- Appearance or precision tied to the camera or GPU, behavior over time →
  a rendering test or a probe page.
- An oracle that can only be written the way the implementation reads the
  spec → concrete example tests from the spec's own examples.
- A requirement change → only a property that encodes the new rule detects
  it; write that rule first.
