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
| patches the source of three's shaders (an `onBeforeCompile` hook, `createReplacer`, a `MaterialEnhancer`, code inserted next to a chunk) | own: every shader it may meet is patched or refused as intended, and reads what the patch hands it | Run the patch over every `ShaderLib` shader it may meet, listed from `ShaderLib` itself so that a new three entry is tested too, both as three ships them and after `overrideMaterialsForMRT` (in a test file of its own: it patches the global `ShaderLib`). Assert that each is accepted or refused as intended, that the code the patch leaves alone stays byte for byte, and, with the `#include`s expanded from `ShaderChunk` as three does (`resolveIncludes` in `web/navara_three/src/test-utils/threeShader.ts`), that what the patch relies on holds: an anchor found once, a name read only where the patch has set it. Snapshot the expanded lines it relies on, so that a three update fails the test and a person reads the diff before updating it. Then compile and draw the patched materials on the GPU from a probe page, comparing where each draws with a place computed from the page's data; string tests cannot see a program that fails to compile or draws in the wrong place. Reference: `web/navara_three/src/mesh/instanceMotion.shaderLib.test.ts` and `web/navara_three/example/pages/debug/motion-shaders/probeCheck.mjs`. |
| changes how a shader or effect looks or how fast it runs | own: each `quality` level names its loss | The quality/speed sweep and comparison sheets (navara-shader-quality). |
| follows rules that form a small state machine whose outcome depends on the order of events (a hand-over, a lifecycle) | own | A Quint model whose traces replay against the real systems ([model-replay.md](model-replay.md)). |
| is a protocol or concurrent design with no code yet                                         | own                                                     | A Quint model at plan time ([plan-check.md](plan-check.md)).                                                                                                    |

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
