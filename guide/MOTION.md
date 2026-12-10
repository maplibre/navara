# Motion

A motion (`MotionDesc`, `web/navara_three/src/core/MotionDesc.ts`) moves the
instances of other mesh descriptors over time: it places each of its objects
on the GPU (position and axes) and draws nothing itself. The meshes in its
`targets` draw one instance per object there. Motions are the fourth
descriptor kind (`registerMotion` / `addMotion`, registry in
`core/Registries.ts`); their `update()` runs on the view's `preRender`, before
any pass draws. Their scope is pose only: a value that changes the look over
time is a material or evaluator matter.

## The contract between a motion and its targets

A subclass returns a `MotionSource` from `createSource()`:

- `shader.vertex` defines
  `bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes)`:
  the ECEF position as RTE halves (`encodePositionRTE`) and unit axes,
  columns +Y up, +Z ahead, +X to its left. False hides the object.
- `shader.uniforms`, `defines` and `cacheKey`. The uniforms are live: a
  motion changes their `value`s and never replaces the objects while a
  source is bound. `cacheKey` changes whenever `vertex` or `defines` do.
- `objects`: the indices of all objects, in draw order.
- `object(index)`: `id`, `properties`, `color`, for picks and colors.

The base class appends `nvr_motion` (same signature), which also returns
false while the motion is not visible, and hands each target a
`MotionBinding` (`shader`, `objects`, `object`). `rebuild()` creates the next
source, rebinds every target to it, then disposes the previous one, so no
target reads a freed texture.

Binding rules, all in `MotionDesc`: a mesh is bound to one motion at a time
(a module-level `WeakMap`), must be a mesh of the same view
(`ctx._getMeshes()`), and is validated before anything changes, so a
rejected `targets` update leaves the bindings as they were. An update rebinds
only the targets whose selection changed. A `filter` is compared by function
identity. It runs in JavaScript over the source's `objects` list when a
target binds or the source rebuilds. A deleted target is
dropped without calling into it; a removed or orphaned target gets
`bindMotion(undefined)` and draws its own instances again.

## Targets

`applyInstanceMotion(meshes, binding, options)`
(`web/navara_three/src/mesh/instanceMotion.ts`) moves an `InstancedMesh`:

- Sets the instance attribute `nvr_motionObject` (the object of each instance).
- Wraps each material's `onBeforeCompile` once (a `WeakMap` of patches); the
  wrapper reads its patch at compile time, so binding, rebinding and
  unbinding only change the patch and set `needsUpdate`. Uniforms are
  installed as getters through the patch, so a rebind that keeps the same
  program still reads the new motion's values. Unbound, the wrapper adds
  nothing and the material keeps its own program cache key.
- In the vertex stage: `nvr_motion` gives the frame; `main()` starts by
  replacing `instanceMatrix` with `frame × instanceMatrix` and `normalMatrix`
  with the view rotation (`#define`s after the original attribute is read),
  and `project_vertex` projects relative to the camera of the pass. The
  instance's own matrix is therefore its place in the object's frame, which
  is how `motionInstance` (radius, size, offset) and glTF node animation
  keep working. `worldpos_vertex` takes the absolute position, so CSM
  receivers sample the right cascade.
- Every pass draws the same place: the main and pick passes share the
  material (picking only toggles a uniform), and a patched
  `MeshDepthMaterial` is the `customDepthMaterial` for the shadow map.
  `onBeforeShadow` sets the RTE camera to the shadow camera.
- `minimumPixelSize` is measured from the main camera in every pass, so the
  shadow matches the drawn size.

- `modelMatrixIsLocal` places an instance by `instanceMatrix × modelMatrix`
  instead: the meshes' `matrixWorld` becomes the caller's (both
  `matrixAutoUpdate` flags off until undone), and three sends `modelMatrix`
  per draw in every pass, so meshes that share a material still get their
  own.

`InstancedMeshDesc.moveInstances` wraps this for the instanced primitives:
one child per object from the template (`motionInstance`), the object's
color when the template has none, a pick resolver for the instances'
batch ids, and the instance methods refuse to run while moved.
`InstancedGltfModelMeshDesc` does the same for its sub-meshes and turns off
its own anchor RTE patch while moved. It uses `modelMatrixIsLocal`: every
instance holds the template's matrix alone and each sub-mesh's
`matrixWorld` is its node's, so a frame of glTF animation copies one matrix
per node instead of rewriting one per instance and node. `InstancedPointMeshDesc` rebuilds its
sprite material with `USE_MOTION`: `instancedSprite.vert.glsl` declares
`nvr_motionObject` and inserts the motion's GLSL at `#pragma nvr_motion`.

## sampledPositions

`SampledPositionMotionDesc`
(`web/navara_three_default_descs/src/motions/SampledPositionMotionDesc/`)
moves objects along positions sampled over time. Every sample is uploaded
once; a frame of playback costs two uniform writes and one small draw on the
CPU, whatever the number of objects or targets.

### Data

`packMovingObjects` (`web/navara_three_api/src/movingObjects.ts`) hands the
samples to `MovingObjectSamples` in `crates/navara_wasm_api/src/moving_object.rs`,
which owns the rules:

- Per object, samples sorted by time (stable); of samples at the same time
  the last in the input stays; a sample with a non-finite value is dropped.
- The epoch is the earliest sample. Times are seconds from it, kept in f64
  on the CPU and split into an f32 high half and the f32 rest for the GPU,
  which add up to the time to well under a millisecond over decades.
- An object is shown for `start <= t <= end`: its first and last sample,
  narrowed by its availability. `start > end` never shows it.
- Between samples `i` and `i + 1` the position is the linear interpolation of
  their ECEF positions. The heading of a sample is that of the segment it
  starts, in the east/north plane at the sample; a segment shorter than 1 mm
  on the ground keeps the previous heading.

Two RGBA32F textures, 4096 texels wide and wrapped into rows:

| Texture | Texels | Content |
| --- | --- | --- |
| samples | 3 per sample | `(RTE high xyz, t high)`, `(RTE low xyz, t low)`, `(heading, 0, 0, 0)` |
| records | 2 per object | `(first sample, count, start high, end high)`, `(start low, end low, 0, 0)` |

Offsets and counts are f32 in the texels, so a set holds at most 2^24
samples (`pack` refuses more). `MovingObjectEvaluation` checks the rows
against `maxTextureSize` once, when the set is built.

### Evaluation pass

`MovingObjectEvaluation.render`, called from the motion's `update`, draws one
triangle into a two-target float RT, one texel per object, when the time
changed since the last pass:

- `nvr_moState0 = (RTE high xyz, 1 when shown)`
- `nvr_moState1 = (RTE low xyz, heading in radians)`

`chunks/moving_object_pars.glsl` holds the search (a binary search of
`NVR_MO_SEARCH_STEPS = ceil(log2(max samples)) + 1` steps) and the
interpolation. The time shown is the uniforms `nvr_moTimeHigh` and
`nvr_moTimeLow`; every comparison with it, and the interpolation weight,
goes through `nvr_moSince`, which subtracts the high halves and the low
halves apart before adding them (with `nvr_moOne`, below), so no time is
ever rounded at its full magnitude. The step between two samples is formed from the differences
of their high and low halves and added to the low half, so the high half is
never rounded at its ~6e6 magnitude. The high difference is multiplied by
the uniform `nvr_moOne` (1.0) so that the compiler cannot reassociate the two
differences into a sum at ECEF magnitude, as with `u_rteOne`.
`PackedObjects::evaluate` is the same rule on the CPU (`getPosition`); keep
the two in step.

Without `EXT_color_buffer_float` there is no RT: `NVR_MO_DIRECT` makes
`nvr_motionPose` run `nvr_moEvaluate` per vertex instead.

`chunks/sampled_position_motion_pars_vertex.glsl` is the source's
`nvr_motionPose`: it reads the state of the object, and builds the axes from
the ellipsoid normal and the heading (the segment's, or the fixed `heading`).

### Updates

- `time`: two uniforms; the pass runs on the next frame.
- `heading`: two uniforms.
- `objects`: a new source (`rebuild()`).
- `targets`: rebinds the targets that changed; no samples are touched.
