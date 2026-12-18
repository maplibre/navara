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

## Checks

A target that cannot draw a binding is refused before anything changes, so
a broken shader never reaches a frame:

- `MotionTarget.checkMotion(binding)` (optional) throws with the reasons.
  `MeshDesc` implements it with `checkInstanceMotion` on
  `motionMeshes()`, so a target built on it is checked without code of
  its own; `InstancedPointMeshDesc`, which places points with its own
  shader, overrides it to check nothing.
  `MotionDesc.checkTargets` builds every binding it is about to hand out,
  calls it, and passes the same bindings on to `bindTargets` (a filter runs
  once). On create and on `update({ targets })` the first refusal throws
  and nothing binds; on `rebuild()`, including an update that replaces the
  source along with `targets` (its filters must not see the old objects),
  each refusal is warned with `console.warn` and its entry dropped from
  `targets`. A `targets` update a filter makes while the check runs wins
  over the one being checked.
- A target without `checkMotion` refuses only by throwing from
  `bindMotion`. `bindTargets` then logs it, unbinds that target (its
  bookkeeping first, so a throwing unbind still frees it) and drops it
  from `targets`, and binds the rest: no motion keeps a mesh it could not
  bind.
- `motionVertex` (`mesh/instanceMotion.ts`) makes the moved vertex shader
  from the source after the material's own hook, and lists why it cannot:
  no `void main() {`, a read of `instanceMatrix`, `modelViewMatrix`,
  `modelMatrix` or `normalMatrix` before `#include <common>` (where the
  `#define`s do not reach yet), and statements in code three did not write
  (three's `#include`s are not expanded there) that move `transformed`. It replaces
  nothing: the motion's GLSL goes after `#include <common>` (so it can use
  three's common definitions), or at the start of a shader without it, and
  one line goes after `void main() {`, both found with comments blanked. Drawing and the check both call it on the hook's
  output, so they decide alike for a hook that reads only what the check
  hands it (below); a hook that reads other program parameters (such as
  `instancing`) can still be refused at draw time.
- `checkInstanceMotion` refuses what needs no shader (not an
  `InstancedMesh`, a `RawShaderMaterial`, a `customDepthMaterial` it did
  not set), then, per material, builds what three's `getProgram` hands
  `onBeforeCompile` (the `ShaderLib` source by material type, or a
  `ShaderMaterial`'s own), runs the material's own hook on it and calls
  `motionVertex`. It compiles nothing and leaves the material as it was:
  a compile outside the render passes has other program parameters
  (output color space, G-buffer defines) and would build programs no pass
  draws with. The hook gets the uniform map the material draws with
  (`renderer.properties`), because a hook may keep it (cascaded shadows
  update the uniforms they were given) and three draws a cached program
  with the map of its last compile, without calling the hook.
- A `transformed` statement refuses a material only when a shadow of a
  mesh drawn with it is drawn. The check refuses it for a mesh that casts
  a shadow then; after the bind, each compile records it by program key
  and `onBeforeShadow` refuses from that record, a program drawn from
  three's cache included. A mesh that stops casting is not refused, so
  `castShadow` is not part of the program key.
- The motion's targets are explored with random sequences of frames,
  `targets` updates, new objects, swapped and chained hooks,
  `castShadow`, failing binds and deletes
  (`core/MotionDesc.exploration.test.ts`); it states the rules it checks.
  A glTF target's phase groups are explored the same way with binds, the
  motion letting go, `motionPhases`, play and stop, loop, speed and
  `visible` (`meshes/gltf/motionPhases.exploration.test.ts` in
  `navara_three_default_descs`).
- three runs `onBeforeCompile` only for a program key it has not compiled,
  and draws a key it has compiled with that program. Each patch remembers
  the keys it refused; a bind whose key was refused bumps a generation in
  the key, so three compiles it afresh and the patch decides again (a
  fixed hook moves the mesh, a broken one is refused at that compile).
- The check runs the material's own hook as it is during the call, so a
  target whose hook makes a different shader while moved puts itself in
  that state around the call. `InstancedGltfModelMeshDesc` needs none: it
  moves material clones that carry no anchor RTE patch.
- A target checked by `checkMotion` skips the check in `bindMotion` for the
  same binding. A mesh created or rebuilt later (a glTF that loads, a
  geometry update) is checked there, and a refusal is logged with
  `console.error`, once per refusal, while the mesh keeps its own
  instances.
- A refusal found while drawing (a shadow drawn from a material that
  displaces its vertices, a recompile that refuses) logs once, compiles the material's own shader and sets the
  instance count of every mesh of that `applyInstanceMotion` call (one
  target: a glTF model as a whole) to 0 until the motion is undone: a draw
  cannot throw, three reads the count after compiling so that draw is
  empty too, and `visible` stays the descriptor's.
- A target does not change a moved material's `onBeforeCompile` or what it
  makes (docs requirement): three runs the hook only for a key it has not
  compiled, and a replaced hook drops the wrapper, so such a change is not
  reliably seen while moved. Unbinding and binding again checks it: the
  check runs the hook the material has now, and a bind wraps a hook set
  since the last one as the material's own. A wrapper that a newer hook
  chains runs only its own hook (`inside`), so the motion patches once.
- The motion's shadow depth material takes the material's `alphaTest`,
  `alphaMap`, `map` and `displacementMap` from three, which copies them to
  a `customDepthMaterial` when it draws the shadow (`WebGLShadowMap`
  `getDepthMaterial`), so the motion does not copy them. It compiles that
  one material once for every material of the mesh, so a shadow caster
  whose materials cut out or displace the shadow differently is refused
  (`shadowProblems`), at the check or at its first shadow draw.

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
- In the vertex stage: `nvr_motion` gives the frame, and `main()` starts
  with `nvr_motionSetup()`, which fills four globals from the original
  `instanceMatrix` and `modelMatrix`; `#define`s after it make every later
  read of three's matrices, functions before `main()` included, read them:
  `instanceMatrix` is `frame × instanceMatrix`, `modelViewMatrix` the view
  rotation translated by the object's offset from the camera of the pass
  (relative to the eye, from the high and low parts), `modelMatrix` the
  object's absolute position in f32 and `normalMatrix` the view rotation.
  three's `project_vertex`, `worldpos_vertex` and `defaultnormal_vertex` run
  unchanged, so a shader not built from chunks moves too; CSM receivers
  sample the right cascade from the absolute `worldPosition`. The
  instance's own matrix is its place in the object's frame, which is how
  the mesh's `position`, `rotation` and `scale` and glTF node animation
  keep working. A hidden object returns before the rest of `main()`, and the
  matrices are filled once there rather than on first read: running a
  hidden object's vertices to the end, or checking a flag at each read,
  each cost a few percent of GPU time with 20000 objects.
- Every pass draws the same place: the main and pick passes share the
  material (picking only toggles a uniform), and a patched
  `MeshDepthMaterial` is the `customDepthMaterial` for the shadow map.
  `onBeforeShadow` sets the RTE camera to the shadow camera.
- `minimumPixelSize` (an option of `applyInstanceMotion`) is measured
  from the main camera in every pass, so the shadow matches the drawn
  size.

- `modelMatrixIsLocal` places an instance by `instanceMatrix × modelMatrix`
  instead: the meshes' `matrixWorld` becomes the caller's (both
  `matrixAutoUpdate` flags off until undone), and three sends `modelMatrix`
  per draw in every pass, so meshes that share a material still get their
  own.
- `skin` draws a mesh with a `SkinnedMesh`'s skin: the patch sets
  `USE_SKINNING` and three's skinning uniforms (`bindMatrix`,
  `bindMatrixInverse`, `boneTexture`), which three sets only for a
  `SkinnedMesh`, on the mesh's materials and its depth material, so three's
  `skinning_vertex` chunks bend the vertex before the motion places it. The
  `#define` goes in `customDefines`, ahead of three's `#ifdef USE_SKINNING`
  attribute declarations. A patch holds one skin per material: three sends a
  material's uniforms again only when the material changes between draws.
  The caller updates the skeleton, which three updates only for a drawn
  `SkinnedMesh`.

`InstancedMeshDesc.moveInstances` wraps this for the instanced primitives:
one child per object whose `matrix` is the mesh's local transform
(`composeLocalTransform()`, its `position`, `rotation` and `scale`) and
whose color is the object's when it has one (otherwise none, so the shared
material color shows), a pick resolver for the instances'
batch ids, and the instance methods refuse to run while moved. A
`position`, `rotation` or `scale` update while moved rewrites every
instance's matrix in place rather than through `replaceAll`, so the batch
ids stay. `minimumPixelSize` is a field of each primitive's own config
(`spheres.minimumPixelSize`, ...), passed through `moveInstances`
options; updating it while moved binds the mesh again.
`InstancedGltfModelMeshDesc` hides its own models while moved and draws the
objects with `MotionPhases`
(`web/navara_three_default_descs/src/meshes/gltf/motionPhases.ts`): up to 32
groups, each a copy of the glTF scene (`SkeletonUtils.clone` for skins) with
its own mixer playing the clip `k / count` of a cycle ahead, and one
`InstancedMesh` per mesh node bound with `modelMatrixIsLocal` (and `skin` for
a skinned node). Every instance holds the mesh's local transform alone and
each mesh's `matrixWorld` is its node's, so a frame copies one matrix per
node and updates each skeleton per group, whatever the number of objects; a
`position`, `rotation` or `scale` update rewrites the instances' matrices in
place. A group's
geometries share the source's attributes (and so its GPU buffers) but are
geometries of their own, since the object index and batch ids live on the
geometry; its materials are clones, since a material binds to one motion
call and one skin. The groups last until the descriptor is destroyed, so a
new bind reuses their buffers and programs. `InstancedPointMeshDesc` rebuilds its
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

The RT needs `EXT_color_buffer_float`. Without it
`MovingObjectEvaluation` throws, and the motion logs the error and has no
source, as when the samples exceed the texture size: its targets draw their
own instances.

`chunks/sampled_position_motion_pars_vertex.glsl` is the source's
`nvr_motionPose`: it reads the state of the object, and builds the axes from
the ellipsoid normal and the heading (the segment's, or the fixed `heading`).

### Updates

- `time`: two uniforms; the pass runs on the next frame.
- `heading`: two uniforms.
- `objects`: a new source (`rebuild()`).
- `targets`: rebinds the targets that changed; no samples are touched.
