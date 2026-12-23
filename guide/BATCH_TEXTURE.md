# Batch Data Texture

Per-feature style properties for batched meshes are stored in a small RGBA
float `DataTexture` per mesh (the _batch data texture_), indexed by
`_batchid` in the vertex shader. This keeps per-feature styling cost
proportional to the **feature count**, not the vertex count: restyling one
feature writes one or two texels, regardless of how many vertices the feature
has.

This guide explains the design and mechanisms. For the exact attribute set
and per-mesh capability lists, read the code: they grow over time, while the
mechanisms below stay fixed.

Core implementation: `web/navara_three/src/batchTexture/` (`core.ts`, `material.ts`, `layout.ts`, `types.ts`, `featureIdTexture.ts`) and the
shader chunks `shaders/glsl/chunks/batch_texture_pars.glsl` (shared by both
stages), `batch_texture_pars_vertex.glsl` / `batch_texture_vertex.glsl` and
`feature_id_texture_*.glsl`.

## Architecture

```mermaid
flowchart LR
    E[FeatureEvaluator] -->|"batchId, attribute, value"| M["mesh._updateBatchAttribute"]
    M --> B["updateBatchAttribute<br/>(batchTexture/core.ts)"]
    B --> D["material.userData.defines<br/>BATCHED_TEXTURE_* / USE_BATCH_*"]
    B --> T["CPU Float32Array<br/>+ dirty spans"]
    T -->|"flushBatchTextureUpdates<br/>(once per frame)"| G[(GPU DataTexture)]
    D --> S["shader chunks<br/>batch_texture_vertex.glsl"]
    G --> S
```

One `BatchTextureState` per texture holds the layout, the shared sampler
uniform, capability sets, and the set of attached materials. All queues
(dirty spans, pending first uploads) are module-global and drained by each
view's main loop with its own renderer. States are claimed per renderer, so
one view never uploads another view's textures.

## Texture layout

One texel = 4 full-precision float scalars (an RGBA float texture, so values
are stored directly with no byte encoding). Slots are **allocated
dynamically, on the first write of each attribute** (`BatchTextureLayout`),
so only styles actually used occupy texture rows. A mesh whose features are
never styled has no texture at all. Slots come in two sizes:

- **vec3** attributes take components 0-2 of a fresh row. The row's
  component 3 returns to the scalar pool.
- **Scalar** attributes take one component each, filling free components
  oldest-first (vec3 leftovers included) before opening a new row, so no
  component is wasted regardless of allocation order.

Two attributes can also **share** one scalar component when each needs only a
bit or two: `show`+`opacity` pack into `showOpacity`, and `facing`+
`rotateWithCamera` (+ text's `spreadGlyphs`, the 4s bit, decoded in
`sdfText.vert.glsl` rather than the shared chunk) into `orientation`. Both are slot keys rather than public
attribute names — callers still write the halves by name, and the write is a
read-modify-write of the shared component.

Example after styling `color`, then `show`, then `height`:

| attribute row | comp 0  | comp 1  | comp 2  | comp 3        |
| ------------- | ------- | ------- | ------- | ------------- |
| 0 (`color`)   | color.r | color.g | color.b | `showOpacity` |
| 1             | height  | (free)  | (free)  | (free)        |

The full texture is this slot layout repeated per feature: **one column per
batch ID, one row (block) per attribute**. Every feature's values for one
attribute sit side by side in that attribute's row, and one feature's whole
style is a single column:

```text
                    column = batchId (one per feature)
                 ┌───────────┬───────────┬───────────┬────
attribute row 0  │ color.rgb │ color.rgb │ color.rgb │ …
(color + show)   │ showOp →a │ showOp →a │ showOp →a │
                 ├───────────┼───────────┼───────────┼────
attribute row 1  │ height →r │ height →r │ height →r │ …
(height, 3 free) │           │           │           │
                 └───────────┴───────────┴───────────┴────
                    batch 0     batch 1     batch 2
```

Restyling one feature therefore writes one column's texels. Styling a new
attribute for the first time appends one row spanning all features (see
allocation-time defaults below).

Allocation is **append-only**: a slot never moves once assigned, so stamped
defines stay valid and growing the texture never re-scatters existing data.
Slot positions therefore depend on write order and differ between material
instances.

### 2D wrap for large batches

Texture width is capped at `MAX_BATCH_TEXTURE_WIDTH` (4096). Batch IDs
beyond the width wrap to further _batch-row groups_. The layout is planar:
each attribute row occupies one contiguous block of `batchRowGroups`
(= `ceil(batchLength / width)`) physical rows, so adding an attribute row
later is a plain append. Batch `b` lives at column `b % width`, physical row
`rowIndex * batchRowGroups + floor(b / width)` (`batchBaseIndex` in TS,
`getBatchTextureCoord` in GLSL).

For example, 10,000 features at width 4096 give `batchRowGroups = 3`, and
each attribute row becomes a 3-physical-row block:

```text
physical row
     0  ┐                        batches    0 … 4095
     1  │ attribute row 0        batches 4096 … 8191
     2  ┘ (color + show)         batches 8192 … 9999   (tail unused)
     3  ┐                        batches    0 … 4095
     4  │ attribute row 1        batches 4096 … 8191
     5  ┘ (height)               batches 8192 … 9999
```

`batchLength` is fixed once known (`initBatchDataTexture`): the batch
_count_ never grows, only the attribute row count does.

## Capability gating

Each mesh type declares the attributes its shaders can receive
(`BatchTextureConfig.scalars` / `.vec3s`). These are capability lists, not
preallocations. See `POLYGON_BATCH_SUPPORT` etc. in
`web/navara_three/src/batchTexture/support.ts`
for the current lists. The list must only contain attributes with declared
receiver variables in that mesh type's shaders: a slot outside the list is
never allocated (the write is silently ignored and reported back via the
`wrote` return value), because enabling the `USE_BATCH_*` define with an
undeclared receiver breaks shader compilation. `acceptsBatchAttribute` in
`core.ts` is the one gate: it checks the value's type and the capability
lists before a write allocates a slot or enables a define.

`BatchTextureConfig.transitions` is a capability of the same kind: the keys
a mesh type can blend in [transitions](#transitions). A key the CPU reads
back (declutter, layout) is left out, since the blend exists in the shaders
only. `FeatureEvaluator` writes a key the mesh cannot blend
(`canBlendBatchTransition`) as a plain write, so its value applies at once.

## Slot mechanisms

New attributes reuse one of these patterns rather than inventing new ones:

- **Allocation-time defaults**: Allocating a slot backfills a **fixed
  default** for every batch before the triggering write lands — never a
  material value: `color` → white (multiplier identity), `opacity` → 1,
  `height`/`extrudedHeight` → 0, `show` → `material.visible`. Evaluator
  callbacks are expected to style an attribute for every feature once they
  style it for any, so unstyled features read these constants (do not plumb
  material state into backfills or add shader-side fallback machinery for
  them). The texture allocation is zero-filled, so a non-zero default must
  be actively backfilled.
- **Uniform-backed backfill** (the exception): `rotation`, `orientation`, and
  sprites' `anchor`/`offset`/`outline` backfill the **material's** value,
  passed in as `BatchAttributeDefaults`. Their material value lives in a uniform, and
  `USE_BATCH_*` is material-wide, so the first per-feature write would
  otherwise snap every unstyled feature from the uniform to a constant. The
  mesh writes a changed material value through to every feature once the slot
  exists (`_writeThroughOrientation` / `_writeThroughPlacement` /
  `_writeThroughOutline`).
- **Packed components**: Two half-attributes can share one component with a
  sign/bias encoding. Writes to one half unpack, merge, and repack so the
  other half survives. `show`/`opacity` use `sign(show) * (1 + opacity)`,
  where the +1 bias keeps the sign unambiguous at opacity 0
  (`packShowOpacity`). Packing also keeps the pair a single texel fetch.
  A small enum packs the same way: a sprite's `anchor` is `2h + 6v` (0..8,
  `anchorCode`), decoded with `mod`/`floor` in the shader.
- **Paired slots**: Attributes the shader folds into one varying are
  allocated together on the first write of either, so the fold never mixes a
  written value with an uninitialized one. `emissive` (vec3) +
  `emissiveIntensity` (scalar) fold to `nvr_vEmissive = rgb × intensity` in
  the vertex stage; the pair backfills `(black, -1)`. A negative intensity
  marks a feature without an emissive of its own: `nvr_batchEmissive`
  returns a negative red, for which `NVR_BATCH_EMISSIVE_OR` and
  `batch_emissive_fragment.glsl` keep the material's emissive, so features
  left out keep the layer's glow (a feature ID texel outside every feature
  too). Writing `emissive` to such a feature also writes intensity 1;
  writing only `emissiveIntensity` keeps the black, and a negative intensity
  is written as 0. `FeatureEvaluator` starts the emissive keys of a feature
  without one (`hasOwnBatchEmissive`, read before the result writes) from
  the layer's values, as `from` unless the feature enters: the color times
  the layer's intensity when the result gives no intensity. A sprite's
  `offset` is two scalars, `offsetX` + `offsetY`, written together as one
  public attribute. Text's `outline` is likewise one attribute: a vec3 color
  plus opacity, width and blur scalars, backfilled `(black, 1, 0, 0)`, which
  draws no outline. A sprite's SDF halo uses the same slots, backfilled with
  its material's halo.
- **Sentinels**: A reserved out-of-range value can mean "fall back to the
  material default" when 0 is a legal styled value (e.g. `lineWidth < 0`,
  `size < 0`).
- **CPU read-back**: `readBatchScalar` / `readBatchVec3` /
  `readBatchShowOpacity` return a written value or its backfilled default
  from the CPU-side array — the same values the shader samples. `undefined` means
  "slot never allocated": the caller falls back to its material-level
  default, mirroring the shader's un-defined path (the declutter pass reads
  sprite show/size/height this way).

## Texture lifecycle

```mermaid
flowchart TD
    W[first attribute write] --> C["create DataTexture sized for<br/>rows allocated so far"]
    C --> Q["queue full first upload<br/>(pendingFirstUpload)"]
    W2[later write allocating a new row] --> R["reallocate: append rows,<br/>copy old data, dispose old texture"]
    R --> Q
    R -->|"swap shared uniform's .value"| H["all holders sample<br/>the new texture"]
    D["material 'dispose' event"] --> X{last attached material?}
    X -->|yes| T["dispose texture (its dispose<br/>listener drains the flush queues)"]
```

The texture is created lazily by the first attribute write and reallocated
when a write allocates a new row (the planar layout makes growth a plain
append). Once a transition has started, the CPU buffer keeps room for half
as many rows again (capped by `maxAttributeRows`), so a growth within it makes a new texture over the same
buffer without copying. All samplers keep working because every holder shares one **uniform
ref** (`getBatchTextureUniform`) whose `.value` is swapped in place. Enhancers and `onBeforeCompile` closures must
capture this ref, never the texture itself. Growth settles after the first
evaluate pass, and steady-state writes never reallocate.

`setBatchTextureBytesListener` hears the texture's bytes (the CPU buffer,
spare rows included, plus the GPU texture) on creation, on every growth and as
0 when the texture is disposed; the feature handler reports them to the memory
ledger (see [MEMORY_MANAGEMENT.md](MEMORY_MANAGEMENT.md)).

Teardown piggybacks on material disposal: every attached material registers
a `dispose` listener that detaches it from the state, and the last detach
disposes the texture (`releaseBatchMaterial`). Without this, the
module-global flush queues would pin textures of unloaded tiles and disposed
views forever.

## TS ↔ GLSL contract

Allocation stamps the layout as defines on `material.userData.defines`
(merged into the program by each enhancer's `transformShader`):

- `BATCHED_TEXTURE_ROW_<ATTR>`: row index (float literal), one per
  allocated attribute
- `BATCHED_TEXTURE_COMP_<SCALAR>`: component index into the texel for
  scalar slots (int literal). vec3 slots always occupy `.rgb`.
- `BATCHED_TEXTURE_ROW_COUNT`: allocated attribute row count. The shader
  derives `batchRowGroups = texSize.y / ROW_COUNT`.

The shared chunk exposes `getBatchTexel(batchId, rowIndex)`, and each
attribute fetches its own row and component. Fetches of slots sharing a row
hit the same texel and are collapsed by the compiler.

The batch id defaults to the `_batchid` vertex attribute (per-vertex for
polygons and draped lines, per-instance for sprites and for volume lines,
whose instances are segments). A shader whose geometry
carries no such attribute overrides the `NVR_BATCH_ID_EXPR` define before
including `batch_texture_vertex` — sdfText's glyph instances read their
feature index out of the label data texture's STATE row instead. A feature
ID texture moves the lookup to the fragment stage (see
[Feature ID sources](#feature-id-sources)).

Feature defines (`USE_BATCH_TEXTURE`, `USE_BATCH_<ATTR>`) are enabled lazily
on first write of the corresponding attribute. `material.needsUpdate` is
only bumped when a define actually changes, so repeated per-feature writes
don't trigger program rebuilds. Enabling an attribute can also flip
material-level switches its shader path needs (e.g. batch color turns
`vertexColors` on for vColor sourcing and resets the material color to
white, so texel colors and the white backfill pass through the
`material × vColor` fold unchanged).

These defines vary **per material instance** (allocation follows write
order), and neither three.js nor the enhancers include
onBeforeCompile-injected defines in the program cache key. Therefore
`initBatchedMaterial`/`attachBatchedMaterial` wrap `customProgramCacheKey`
to append all `BATCHED_TEXTURE_*`/`USE_BATCH_*` defines, so two materials
with different layouts never share a compiled program. This wrapper is the
**single** cache-key mechanism for batch styling. Enhancer state
deliberately carries no mirror flags.

## Feature ID sources

A material reads its feature index from one of two sources:

| Source    | Stage    | Feature index                                         | Pick ID                                    |
| --------- | -------- | ----------------------------------------------------- | ------------------------------------------ |
| attribute | vertex   | `_batchid` (or `NVR_BATCH_ID_EXPR`)                   | the mesh's own attribute                   |
| texture   | fragment | a feature ID texture texel (`USE_FEATURE_ID_TEXTURE`) | the internal `pickId` slot of this texture |

`setFeatureIdTexture` (`batchTexture/featureIdTexture.ts`) switches a
registered material to the texture source: it writes every feature's pick ID
into the `pickId` slot, stamps `USE_FEATURE_ID_TEXTURE` /
`FEATURE_ID_TEXCOORD`, and keeps the texture's uniforms, which the enhancer
merges with `getFeatureIdTextureUniforms`. The ID is the texel's listed
channels as little-endian bytes; `nullFeatureId` and IDs at or above the
feature count resolve to no feature, which takes the unstyled defaults and
pick ID 0.

With the texture source, the shading attributes run per fragment and the
vertex stage skips the batch lookup: `nvr_vShow` / `nvr_vOpacity` /
`nvr_vEmissive` become fragment globals, and batch color multiplies
`diffuseColor` after `<color_fragment>` instead of replacing `vColor`.
Attributes that move vertices cannot depend on a texel, so the source narrows
the capability lists to color, emissive and show/opacity.

A mesh type adopts the texture source by including the
`feature_id_texture_*` chunks around its existing batch chunks, merging the
uniforms, writing `NVR_PICK_ID_OR(<its vertex pick ID>)` as its pick color,
and calling `setFeatureIdTexture` after `registerBatchedMaterial`. The model
enhancer (`modelBaseEnhancer/shader.ts`) is the reference.

## Shared materials

Multiple materials can sample one batch texture (e.g. `PolygonOutline`
samples its polygon mesh's texture). A material joins via
`attachBatchedMaterial(source, target)`: the shared uniform ref lands on its
`userData.batchDataTexture` and every allocation stamps the layout defines
(incl. `USE_BATCH_TEXTURE`) onto all attached materials. The per-attribute
`USE_BATCH_*` toggles remain per material: the owning mesh forwards them
only for attributes the attached material's shader consumes
(`enableBatchShowOpacity()` etc. on the outline).

## Transitions

A transition blends one attribute of a feature from a start value to its
target over a duration, in the shader stage that reads the attribute. Running it changes one uniform
per frame and writes no texel, so its cost does not depend on the feature
count. `FeatureEvaluator` starts one per property returned with a
`transition` (API: `EvaluatedResult` in `evaluations/FeatureEvaluator.ts`).

### Slots

The transition keys are the stored attributes that can blend:
`BATCH_TRANSITION_KEYS` in `types.ts`. `show` and `opacity` keep their
targets in the packed `showOpacity` slot, each with its own start value and
timing. The value row of a key keeps holding the target. Its first transition
allocates two more slots through the normal layout growth, so nothing
relocates:

- `<key>From`: the start value, a vec3 row for `color` and `emissive`, a
  scalar slot otherwise (`showFrom` holds 0 or 1, unpacked).
- `<key>Timing`: a vec3 row of `(start, duration, easing)`, the start in ms
  from the state's epoch and the easing an index into `EASINGS`
  (`easing.ts`). Its fourth component is free for scalars.

The timing backfills `(ENDED, 0, 0)`, a start before any clock value, so
every feature shows its target. On a mesh type that can blend,
`BatchTextureState.received` keeps one bit per feature that an evaluation
has written a value of any attribute to; a feature without it enters.
`FeatureEvaluator` runs each evaluation inside `writeEvaluatedBatchValues`,
and only writes landing there set the bit. A write outside it sets nothing,
since sprites and text write their material's values through to every
feature (a material change, label creation) and those features have not been
evaluated; a value the mesh type rejects sets nothing either.

Allocating a key's slots adds it to `BatchTextureState.transitions`, which
stamps `USE_BATCH_TRANSITION_<KEY>` on every attached material, like the
layout defines. The blend sits inside the attribute's own `USE_BATCH_*`
block, so a material that does not receive the attribute (an outline without
color) compiles it out.

### Writing

`updateBatchTransition(material, batchId, key, to, start, timing, now)`,
where `start` is `{ from, restart, enter, entering, hidden }`:

- A component of `to` left undefined keeps its target. Each other component
  starts from `from` where it is finite. Otherwise, when the feature enters
  (`entering`, or a feature without its `received` bit), it starts from
  `enter`.
  Otherwise it starts from the value shown at `now`, which the CPU computes
  from the stored start value, target and timing with the shader's formula
  (`shownValue`). A start or duration that is not finite applies at once.
- Unless the feature enters or `restart` is set, a `to` equal to the stored
  target (compared as float32) writes nothing. A start equal to `to`, and a
  feature entering hidden (`hidden`, which `FeatureEvaluator` sets from the
  feature's `show` after the evaluation, or a `show` towards hidden),
  write the target and end the transition.
- `enter` defaults, in `FeatureEvaluator`, to the target's
  `_layerTransitionValue` (`BatchTransitionTarget` in
  `mesh/batchTransitionTarget.ts`): the value the layer draws a feature with,
  which for `color` and `emissive` is the layer material's rather than the
  backfill. On a model, `color` is the layer's `color` tint and `emissive`
  the mesh material's emissive and intensity. On sprites, it is the
  material's color, opacity, emissive color and intensity; the sprite shader
  draws the material's emissive as `(color + emissive) × intensity`, so an
  entering feature's emissive starts without the `color` term. On text, it
  is the material's text color, opacity, emissive color and intensity.
  `FeatureEvaluator` sets `entering` for a hidden
  feature that is shown, and for every feature of a set on its first whole
  evaluation after `featureVisibilityChanged` shows the set again
  (`_markEntering`).
- The target goes through `writeBatchAttribute`, so its slot, define and
  side effects (batch color white-out) are those of a plain write.
- A label draws only once its glyphs are laid out, which waits for font
  preparation, and draws nothing while its text is empty or lays out no
  glyph (only whitespace); it draws once it is shown and owns glyph slots.
  `BatchedSdfTextMesh` holds a transition started while none of the
  feature's labels draws (`holdBatchTransition`): its timing start becomes
  `HELD`, after any clock value, so the shaders show its start value and the
  span and listener skip it; a hold only marks the state for the next tick
  to recompute its span. The mesh keeps the transition's delay per feature
  and key. When one of the feature's labels starts to draw, the next
  `onBeforeRender` of the mesh calls `releaseBatchTransition` for each held
  one, at one time for every label that frame first draws plus its delay. A
  write that ends or replaces a held transition leaves nothing to release. Its labels keep their visibility
  outside the batch data texture, so its target answers `_isShown` from the
  labels' requested `show`.
- Before a state's first transition, `transitionsFit` checks the texture
  height against `maxTextureSize` with every row the mesh type can allocate
  (`maxAttributeRows`), so a later key always fits. A state that does not fit
  logs once and applies every transition's `to` at once.

`updateBatchAttribute` ends a running transition of the attribute it writes
(timing back to `(ENDED, 0, 0)`; a timing already ended is not rewritten): a
value without a transition applies at once. The check is one `transitions.size` test on the hot path.

`FeatureEvaluator` writes every value of a feature that is hidden and stays
hidden as a plain write. `isBatchShown(material, batchId, now)` gives the
visibility the shader draws at `now`, the rule of the show blend included.

### Shader

`batch_texture_pars.glsl`, which both stages include, declares
`nvr_transitionTime` (`highp`, so the two stages agree on its precision),
`nvrTransitionLinear(timing)` (a zero duration steps at the start),
`nvrEase(id, t)` (the polynomials of `easeById`) and `nvrTransitionBlend`.
The values a fragment stage can also read blend in one function each:
`nvr_batchColorAt`, `nvr_batchShowOpacity` and `nvr_batchEmissive`.
`batch_texture_vertex.glsl` calls them per vertex, and
`feature_id_texture_fragment.glsl` per fragment for a feature ID texture, so
both draw the same blend. The vertex-only keys mix after their fetch in
`batch_texture_vertex.glsl`:

| Key                                                                  | Between start and target                                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `color`, `emissive`, `emissiveIntensity`, `height`, `extrudedHeight` | eased blend (emissive and its intensity blend before they fold)                                           |
| `opacity`                                                            | eased blend                                                                                               |
| `show`                                                               | switches at the start when it shows the feature, at the end when it hides it; no easing                   |
| `lineWidth`                                                          | eased blend, unless either end is the "use the material" sentinel: then it switches when the blend starts |

The shadow depth material, the depth pre-pass twin, CSM and picking compile
through the owning material's hook (or draw the owning material), so they
render the same blend.

### Clock

`nvr_transitionTime` is a `{ value }` ref on the `BatchTextureState`
(`getBatchTransitionTimeUniform`), shared by every attached material. The
polygon, polyline, model and sprite enhancers take it as their
`batchTransitionTime` prop, passed once when the mesh registers its material
(the text enhancer through `setBatchTransitionTime`),
and the polygon outline binds it in its own `onBeforeCompile`. Its value is `now - epoch` in ms on
the `performance.now()` clock (the main loop's frame time). Start times count
from the same epoch, which keeps them small enough for float32: the epoch is
set by the state's first transition and moved to `now` when a transition
starts more than an hour after it, shifting the stored starts and the uniform
together.

`updateBatchTransition` adds the state to `runningStates` and widens
`state.transitionStart` and `state.transitionEnd`. A transition ended early
(by `updateBatchAttribute`), replaced by one that ends sooner, or replaced by
one that starts later before the state ran, marks the state stale, and the
next tick recomputes both from its timing rows. Once per frame, after `flushBatchTextureUpdates`, the view calls
`tickBatchTransitions(renderer, time)`: for every running state of that
renderer (all of them when the state has none, as in tests) it skips a
state whose first transition has yet to start (the shaders show its start
values without a clock update), otherwise sets the uniform, never back past
the value a transition started during the frame set it to, drops the state
after the frame its last transition ends, and returns whether any ran, which
keeps the view rendering. A state runs from its earliest start to its latest
end, gaps between its transitions included. A state's
`BatchTransitionListener` (`setBatchTransitionListener`) hears `start` on the
first ticked frame, `frame` on every one, and `end` after the last, also when
the last material of the state is disposed while it runs, or its view is
disposed (`releaseBatchTransitions(renderer)`, which logs a listener that
throws so the disposal completes).

`BatchedFeatureMesh` forwards `start` and `end` to `_onTransitionChange`,
which `Layer` sets through its feature evaluators to emit `transitionStart`
and `transitionEnd` when its first feature set starts moving and its last one
stops. A feature set unregistered while it moves counts as stopped.
`InstancedSpriteMesh` and `BatchedSdfTextMesh` report through
`createBatchTransitionTarget` (`mesh/batchTransitionTarget.ts`). A
`ModelMesh` has one state per glTF material (the feature ID texture clones of
one material share it) and reports running while any of them runs, so
states whose transitions do not overlap in time report apart, like separate
feature sets.

### Draped meshes

`BatchedFeatureMesh` sends `frame` to its `needsUpdate` event,
which marks the tiles of a draped mesh for a re-bake
(`event/feature.ts`). A running transition of a draped mesh therefore
re-bakes every tile it covers on every frame. Non-draped meshes have no
listener for the event.

## Update flow

```mermaid
sequenceDiagram
    participant E as FeatureEvaluator
    participant B as updateBatchAttribute
    participant L as main loop
    participant G as GPU

    E->>B: write (batchId, attribute, value)
    activate B
    B->>B: allocate slot on first write:<br/>backfill defaults, stamp defines
    B->>B: write texel components,<br/>record dirty span
    B-->>E: wrote (false = rejected,<br/>stamp nothing)
    deactivate B
    Note over L: once per frame, after event<br/>processing, before render
    L->>G: flush: full first upload (initTexture),<br/>then dirty spans as row uploads
    L->>G: render (vertex shader samples<br/>per-feature texels by _batchid)
```

Writes go to the CPU-side array and record a dirty span (min/max column per
physical texture row). A write of the value a texel already holds (compared
as float32) records nothing, so re-evaluating unchanged features uploads
nothing. Uploads are deferred to `flushBatchTextureUpdates()`,
called once per frame by the view's main loop: each row's span becomes a
`texture.addUpdateRange` entry, so a burst of per-feature writes becomes a
few `texSubImage2D` row uploads instead of a full-texture upload per write,
and a single-feature restyle uploads one texel.

Exception: the **first** upload of a texture is always full. The WebGL2
`texStorage2D` allocation is zero-filled and allocation defaults are not
zero, so a partial first upload would corrupt untouched texels. The flush
uploads newly created textures synchronously via `renderer.initTexture`
(dropping their spans, because the writes are already part of the image
data) before applying partial ranges to the rest. Growth reuses this path:
the reallocated texture is "new" and does one full upload. A texture
disposed before its first flush (created and grown in the same frame) is
never uploaded at all.
