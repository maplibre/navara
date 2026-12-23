# Tile Texture Compositing

How `@navaramap/three` composites many overlays — hillshade normals, elevation
heatmaps, multiple raster tiles, and texturized vector tiles — onto a single
terrain mesh. For how those tiles are selected and resolved on the Rust side
(the terrain/raster quadtree traversals that feed this stage) see
[TILE_TERRAIN_TRAVERSAL.md](TILE_TERRAIN_TRAVERSAL.md). For the broader rendering
pipeline see [ARCHITECTURE.md](ARCHITECTURE.md); for the enhancer pattern reused
here see
[material/enhancer/DESIGN.md](../web/navara_three/src/material/enhancer/DESIGN.md).

## Overview

Every terrain tile can carry several overlays at once. Compositing them **per
fragment, every frame** would cost N texture lookups for each pixel of every
tile. Instead the overlays are baked **once, off-screen**, into a small per-tile
atlas whenever something changes; the terrain's main shader then samples just
that atlas (2–3 lookups) no matter how many overlays the tile has, plus three
texel fetches of the settings texture where a vector layer won the pixel.

So two shaders are involved, and the rest of this document follows one tile's
overlays through them, end to end:

- **Composite pass** — an off-screen full-screen-quad pass that bakes N source
  textures into the tile's MRT atlas. Runs only when the tile is _dirty_.
- **Main TileMesh shader** — the on-screen terrain material. Samples the atlas's
  attachments once per fragment and applies lighting / water / picking.

## The pipeline

A composite pass is a short pipeline from the tile's raw sources to the lit
pixel. The sections below walk it in order; this diagram is the spine they hang
off.

```mermaid
flowchart TD
  IN["<b>1 · Prepare inputs</b><br/>raster · hillshade DEM · elevation DEM<br/>vector scenes → bake targets · watermask"]
  IN --> SNAP["<b>2 · Snapshot</b><br/>buildCompositeLayers()<br/>CompositeLayer[] + globals"]
  SNAP --> PLAN["<b>3 · Plan</b><br/>planSlots() → SlotPlan"]
  PLAN --> BAKE["<b>4 · Bake</b><br/>enhancer chain → MRT atlas"]
  BAKE --> ATLAS["atlas: color · attr · normal<br/>settings texture: a row per vector layer"]
  ATLAS --> MAIN["<b>5 · Sample</b><br/>main shader reads both"]
  MAIN --> SCREEN["screen"]
```

1. **Prepare inputs** — raster and DEM tiles are already textures; vector tiles
   must first be rendered off-screen into textures. → [Preparing inputs](#1-preparing-inputs)
2. **Snapshot** the tile's active slots into a typed layer list. → [Snapshotting the tile](#2-snapshotting-the-tile)
3. **Plan** how those layers map onto compact shader slots. → [Planning the slots](#3-planning-the-slots)
4. **Bake** the layers into the per-tile MRT atlas. → [Baking the atlas](#4-baking-the-atlas)
5. **Sample** the atlas in the terrain's main shader. → [Sampling on screen](#5-sampling-on-screen)

The whole pipeline runs only when the tile is dirty — see
[Scheduling](#scheduling-per-frame-and-dirty-tracking).

Those stages map onto two code areas: the **orchestration + data model** under
`tileTexture/`, and the **per-expression shader + uniform modules** under
`material/enhancer/tileComposite/`.

```mermaid
graph TD
  TileMesh["TileMesh + drape resolvers<br/>(mesh/tile/)"]

  subgraph tt["tileTexture/ — stages 2–4 orchestration"]
    Planner["SlotPlanner · planSlots()"]
    Compositor["TileTextureCompositor"]
    Cache["TileTextureCache<br/>(atlas lifecycle + dirty)"]
    Types["types.ts<br/>CompositeLayer · CompositeGlobals"]
  end

  subgraph te["material/enhancer/tileComposite/ — stage 4 shader"]
    Base["tileCompositeBaseEnhancer<br/>skeleton + core uniforms"]
    Hill["tileHillshadeEnhancer"]
    Elev["tileElevationHeatmapEnhancer"]
    Mask["tileWatermaskEnhancer"]
    Compose["compose.ts<br/>chain + feature derivation"]
  end

  TileMesh -->|"buildCompositeLayers()"| Types
  TileMesh -->|"planSlots()"| Planner
  TileMesh -->|"runCompositePassIfDirty()"| Compositor
  Compositor --> Cache
  Compositor -->|"createCompositeLayerEnhancers()"| Compose
  Compose --> Hill & Elev & Mask
  Compositor -->|"buildCompositeFragmentShader()"| Base
```

## 1. Preparing inputs

Before anything can be composited, every source has to be a plain texture bound
to a slot. What each source is, and how much prep it needs:

- **Raster tiles** — ordinary RGBA imagery. Sampled straight and tinted by the
  slot's color / opacity. On WebMercator terrain the fetched texture binds
  directly to its slot (no prep); on Geographic terrain the layer's overlapping
  WM tiles are first mosaicked into one render target (see
  [Baked raster mosaics](#baked-raster-mosaics-geographic-terrain)).
- **Hillshade DEM** — a tangent-space normal map. Contributes no color, only a
  surface normal; decoded during the bake (see [Hillshade](#hillshade-a-worked-example)).
  No prep as an input.
- **Elevation DEM** — encoded heights. Decoded and mapped through the shared
  colormap during the bake by the elevation heatmap enhancer. The colormap is
  an atlas of color ramps, one row per layer (`colorMapAtlas.ts`): each stop is
  a premultiplied color texel plus a position texel, and the shader
  binary-searches the positions (`sampleColorRamp`), so `colorStops` hit their
  exact elevations; plain colorMaps use evenly spaced 0..1 positions matched
  against the min/max-normalized height. On Geographic
  terrain it runs through the same raster mosaic first, copied
  value-preserving so the encoded texels survive.
- **Watermask** — a single-channel land/water mask (quantized-mesh). A tile-wide
  *global*, not a per-slot layer; see [Quantized-mesh](#quantized-mesh-and-watermask).
- **Vector tiles** — Three.js scenes, not textures, so they are always rendered
  off-screen first; the next subsection covers that.

Which prep path a slot family takes is owned by the tile's two **drape
resolvers** (`mesh/tile/drapeResolver.ts`), created per `TileMesh`:

- **`VectorDrapeResolver`** — clamp-to-ground vector layers. Always the baked
  path on every tiling scheme (WebMercator terrain is the degenerate
  single-source identity case of the Geographic N:M mosaic).
- **`DirectRasterDrapeResolver`** — raster layers on WebMercator terrain.
  Every hook is a no-op: the fetched texture binds straight to its slot.
- **`BakedRasterDrapeResolver`** — raster layers on Geographic (quantized-mesh)
  terrain, chosen at tile-mesh creation from `Globe.isGeographicTiling` (a
  runtime scheme flip rebuilds every tile, so the choice never changes
  mid-life).

Each resolver refreshes its Rust-resolved slots when Rust signals a change (the
`vector_drape_changed` event listing the tile / a moved `rasterRevision()`), and
marks the tile's atlas dirty when a slot or content input of its last bake
changed; the raster one re-bakes its render targets first.

**Vector bake targets are shared, so a vector bake lives for one composite.**
A tile owns no render target for its vector layers: `TileTextureCompositor`
keeps one grow-only array of 512×512 vector bake targets, and a tile's n-th
drawn vector slot bakes into the n-th target. Each composite of a tile
(`TileMesh._onBeforeRender`, when the tile is dirty for any reason) first
bakes every vector slot of the tile into those targets
(`VectorDrapeResolver.bake`) and then composites, in the same synchronous
call: the next tile's bake overwrites the targets, and WebGL runs the
commands in issue order, so the composite reads this tile's bake. A tile
with no dirty reason neither bakes nor composites. The array holds as many
targets as the most vector slots one tile has drawn, and counts, with the
MSAA target below, as fixed GPU memory
(`TileTextureCompositor.fixedGpuBytes()`); a bake that adds a target asks
the view to report the fixed bytes again at once
(`onFixedGpuBytesChanged`). A baked raster layer keeps a render target of
its own tile instead (see
[Baked raster mosaics](#baked-raster-mosaics-geographic-terrain)), so a
composite asked for by another reason reads its last bake without baking
again.

Vector tiles are draped meshes (`PolygonMesh` / `PolylineMesh`, themselves
Material-Enhancer materials). Each tile reserves a block of **vector-region**
slots — the upper half of its slot range:

- `numTexturizedVector = floor(maxTextures / 2) − additionalTextures`, so the
  region begins at `texturizedSceneIndexFrom = maxTextures − numTexturizedVector`.
- The bake accumulates each slot's sources into the compositor's ONE
  shared multisampled target (`DRAPE_BAKE_SAMPLES`× MSAA with a
  depth-stencil buffer for the source clip below — the flat bake shaders have
  no analytic edge AA, so geometric edges are resolved at bake time;
  multisample contents persist across the per-source `render()` calls on
  WebGL2) and copies the resolved image into a shared vector bake target,
  which has neither depth nor stencil. Two invariants
  shape the bake:
  - **The resolve copy un-premultiplies.** The MSAA resolve averages covered
    and transparent samples — premultiplying color by coverage — while the
    composite blends slots as straight alpha; copying without dividing
    coverage back out darkened every draped edge. The divide assumes the bake
    content is uniformly premultiplied, so texturized materials always render
    alpha-blended: the polygon/polyline enhancers force `transparent: true`
    when texturized. With blending disabled (three maps
    `NormalBlending + transparent: false` to no blending), a sub-1
    per-feature opacity would land STRAIGHT in the target and the divide
    would brighten it by 1/α.
  - **A translucent or dashed layer's sources draw only inside the texels
    they claimed.** Sources overlap: a vector tile carries its neighbors'
    features in a buffer past its edge, and a coarser ancestor backing one
    region spans the finer sources too. Drawn twice, a translucent layer
    blends twice along every tile seam, and a dashed line draws two dash
    patterns, as each copy starts its dashes where its clip cut it; any other
    duplicate only covers an identical texel. So in a layer with a
    `transparent` mesh (`TileScene.hasTransparentMesh`, read from
    `DrapeBakedMesh.drapeTransparent` since the bake material itself always
    blends) or a dashed one (`TileScene.hasDashedMesh`, from
    `DrapeBakedMesh.drapeDashed`), both cached until the scene's `revision`
    moves, each source first draws a color-less quad over its own
    `[-1, 1]` square that writes its stencil ref where no earlier source
    wrote one, then draws its scene with the stencil test equal to that ref. Sources go finest
    first with descending refs, so an ancestor fills only what the finer
    sources left. A blend mode cannot replace this: it sees only the color
    already in the target, not which source drew it, and an ancestor's
    simplified outline doesn't match the finer copy anyway. Any other layer
    draws unclipped, coarser sources first, so a cap or side reaching over
    the edge from the neighbor's buffer is drawn: every source's fills, then
    every source's ring strokes (the meshes at `STROKE_RENDER_ORDER`), each
    mesh in one draw, so one source's fill does not cover a stroke another
    source draws over its tile. One source's render already draws its strokes
    after its fills by that render order, so a slot of one source takes one
    `render()`; a slot of several renders each source holding both fills and
    strokes twice, and three resolves the multisampled target after each.
    On Geographic terrain, while a finer tile's neighbour is still loading
    (or failed to load), a terrain tile drapes the finer tile and a coarse
    ancestor together, so the ancestor's outline shows over the finer
    tile's fill until the neighbour is built. It shows only where the two
    levels' shapes differ (zoom-generalized vector tiles); drawing each
    source's fills and strokes together would instead cut the ancestor's
    outline where the finer tile's buffered fill reaches.
    The lines it draws from polygon rings come without the
    edges the tile clip drew, as those would show inside the neighbor's
    square. A GeoJSON source's clip marks them (`TileRing::clip_edges`, read
    by `draped_ring_runs` in `navara_geojson`), so a polygon's own edge on
    the clip line stays. A vector tile does not tell them, so its rings lose
    the edges parallel to an axis strictly past a side
    (`draped_ring_boundary_runs`): a polygon's own such edge in the buffer
    goes too, and the part of its stroke reaching into the tile (at most half
    a stroke width) is not drawn, and a tiler that clips with no buffer
    leaves its clip edges on the sides.
  - **Pick bakes bypass MSAA** (`antialias: false`, from
    `VectorDrapeResolver.bakePick`): their fragments encode batch ids as
    colors, and averaging them along feature edges decodes to ids that don't
    exist. They render straight into the bake target, hard-edged; an unclipped
    layer in the display bake's order, fills before strokes. That target has no
    stencil, so a translucent or dashed layer draws coarser sources first,
    and each source after the first, and the first when its square covers
    only part of the target, clears its square through the scissor before
    drawing inside it, which leaves each texel to the source the display's
    claims give it.

  Do NOT batch a slot's sources into a single `render()` by reparenting their
  scenes under one wrapper: `TileScene`s live as children of their
  `SceneGroup`, so reparenting corrupts the scene cache, and moving the
  camera window into a model transform breaks `flatPolyline`'s
  `projectionMatrix[0][0]` line-width compensation.

  `userData.textures[texturizedSceneIndexFrom + i]` is bound to the bake
  target's `.texture` by the bake, or to a shared 1×1 empty texture, with the
  slot hidden, while the bake drew nothing for the slot — GLSL requires every
  declared sampler-array entry to be valid.

`TexturizedSceneByTileCoordinates` (`scene.ts`) holds a `SceneGroup` of per-layer
`TileScene`s per handle — one `TileScene` per `(tileHandle, layerId)`, each with a
`revision` and a `removed` flag. Every change of a scene takes the next value of
one counter of the cache, so a scene pruned and created again for the same
`(tileHandle, layerId)` never repeats a revision an earlier one had. The **which-source-backs-this-tile**
decision no longer lives here: Rust resolves it (see
[VECTOR_TILE_DRAPING.md](VECTOR_TILE_DRAPING.md)) and hands each terrain tile a slot
per layer, where a slot carries the set of WebMercator source tiles covering it (one
on WM terrain, **several** on Geographic — N:M) each with a mercator affine
`uvOffset`/`uvScale`. `VectorDrapeResolver.refreshSlots`
(`mesh/tile/vectorDrapeResolver.ts`) pulls those (gated by the vector revision)
into `vectorSlots`; `renderVectorScenes()` then bakes each layer's sources into
a shared vector bake target:

```mermaid
flowchart TD
  RES["Rust-resolved slots<br/>1 per layer · N WM sources each<br/>(refreshSlots)"] --> LOOP{"for each layer i"}
  LOOP -->|"no source scene yet"| HIDE["no target touched →<br/>slot hidden"]
  LOOP --> CLR["clear the MSAA target once<br/>(autoClear off → accumulate)"]
  CLR --> SRC{"for each source"}
  SRC -->|"scene not in cache yet"| SKIP["skip → sub-rect stays transparent"]
  SRC -->|"scene ready<br/>(finest first)"| DRAW["translucent or dashed layer: claim the<br/>source's square in the stencil, then<br/>render via one fixed [-1,1] camera<br/>reframed to the source's<br/>uvOffset/uvScale sub-rect"]
  DRAW --> RT["resolve into the n-th shared<br/>vector bake target<br/>(spans the terrain tile's extent)"]
  SKIP --> RT
  RT --> BIND["bindSlots():<br/>textures[boundary+i], identity UV,<br/>copy representative mesh attrs"]
```

The **LOD fallback** (rendered self / finer descendants / coarser ancestor) that
keeps vector layers from flickering as data streams in is resolved **entirely in
Rust** and baked into the `uvOffset`/`uvScale` of each source. TypeScript no longer
walks a parent chain or transforms a per-tile camera — it uses a single shared
`[-1, 1]` orthographic camera, reframed per source to that source's sub-rect
(`camera.left = 2·ox − 1`, etc.), and draws additively so several sources mosaic
into one target. A source whose scene hasn't reached the cache yet is skipped; its
sub-rect stays transparent (a coarser ancestor already covers it via the Rust
resolve). Because every source is framed to land in the terrain tile's footprint,
the target ends up spanning the terrain tile's extent, so the composite paste samples it
with **identity UV** (the WM→Geographic latitude reproject happens in the paste, not
here).

A vector change asks for a composite through the resolver's
`bakeInputsChanged()`, not through a scene `needsUpdate` flag: each frame it
compares the values the last bake depended on, in place, with each slot's
layer and sources (tile handle, uv offset and scale) and each backing scene's
`revision` and child count (whether a scene draws lines changes only with its
revision); when one differs, the resolver marks the atlas dirty with
`vector-revision`, and the composite bakes the slots. A composite asked for
by another reason (a hillshade arriving, a watermask, a raster re-resolve, a
material update) bakes them too, with the lines at the current width. A pick
bakes them for its own atlas (see [Pick renders](#pick-renders)).

After the bake, `bindSlots()` points each vector slot's texture at its bake
target, sets identity UV, sets `shows`, and reads the slot's `LayerSettings`
(reflectivity, roughness, water, shininess, emissive, effect id, …) from a
**representative** source mesh. Any source mesh of a layer is a faithful
representative because these attributes are uniform across a clamp-to-ground
layer's tiles. Keep this split in mind for the rest of the pipeline: **the atlas
only ever holds a layer's color and which layer won; the layer's settings go in
full float precision into the tile's settings texture**, where the main shader
looks them up.

### Baked raster mosaics (Geographic terrain)

On Geographic (quantized-mesh) terrain a raster layer needs the same prep as
vector: one terrain tile overlaps several WebMercator tiles (N:M), and Rust
emits one **fragment-less** material slot per baked layer instead of one slot
per overlapping tile (see
[TILE_TERRAIN_TRAVERSAL.md](TILE_TERRAIN_TRAVERSAL.md)). The
`BakedRasterDrapeResolver` (`mesh/tile/rasterDrapeResolver.ts`):

- pairs the material's k-th fragment-less non-hillshade slot with
  `layer_ordinal == k` from `getRasterTileStates` — both sides derive k from
  the same sorted list of shown layers (a hidden layer takes no slot);
- keeps one render target per baked layer (lazily allocated per active
  ordinal, disposed when the layer vanishes or flips kind), which a composite
  asked for by another reason (a material update, a vector change, a
  hillshade) reads without baking again; a material sync that pairs the same
  slots rebinds the targets as they stand;
- refreshes on a `rasterRevision()` bump and re-bakes when
  `bakeInputsChanged()` finds that an input of the last bake differs,
  compared in place like the vector drape's: each baked slot's absolute
  index and heatmap flag, and per source its fragment id, uv offset and
  scale and whether its texture is in `loadedTexs` — which also catches a
  texture landing after the resolve (decode is async). Once every resolved
  texture is baked, the per-frame comparison is skipped (`bakeInputsSettled`)
  until the next refresh; a vanished texture always comes with a Rust-side
  destroy bump.

`TileTextureCompositor.renderRasterTiles` then mosaics each layer's loaded
source textures into its render target through the same shared bake loop and
windowing camera as the vector bake (`bakeSlotTargets` / `frameBakeCamera`),
with two raster-specific rules:

- **Coarse-first painter's order.** Sources are drawn by ascending `uvScale`:
  an ancestor fallback spans the whole terrain rect, so it must be painted
  first and let the finer tiles overwrite it.
- **Value-preserving copy.** The bake quad renders with `toneMapped: false`,
  `transparent: true` + `NoBlending` (straight-alpha replace — an opaque
  material's `OPAQUE` define would force alpha to 1) and per-kind color
  spaces: color imagery is declared sRGB end to end so the composite decodes
  the same linear values as the direct path; **heatmap DEM** uses
  `NoColorSpace` + nearest filtering everywhere so the encoded texels survive
  bit-faithfully and the composite's decode-then-interpolate keeps working.
  This is also why a heatmap and a color layer cannot share a pooled render
  target: the color space is fixed at GL allocation.

**Heatmap no-data.** Before its sources, a baked heatmap target is painted with
the decoder's **no-data (boundary) color** (`demNoDataColorBytes`,
`utils/demNoDataColor.ts` — solves `dot(rgb, scaler) == boundary` for RGB
bytes), so regions no source covers decode as "no elevation" instead of
decoding the cleared black as a height. The composite's elevation sampler
reports validity (`sampleElevationBilinear`'s `out bool valid`,
`shaders/glsl/chunks/elevation_pars_fragment.glsl`) and the heatmap enhancer
sets the texel's alpha to 0 on no-data, rendering it transparent. The DEM
texel's **alpha channel is never used for coverage** — it is not part of any
elevation encoding and stays reserved for future RGBA ones; the no-data story
lives entirely in the encoded-elevation domain. The underlay is drawn as a 1×1
texture through the same value-preserving pipeline rather than as a clear
color, which would pass through the renderer's color management and could land
one byte off — fatal for positional encodings where the high byte weighs 65536
in the decoded value.

With that, every slot — raster (direct or baked), DEM, or vector bake — is just a
texture, and the pipeline treats them uniformly from here.

## 2. Snapshotting the tile

Each pass starts by snapshotting the material's current slot state into a typed
list, rather than threading raw parallel arrays through the compositor.
`TileMesh.buildCompositeLayers()` walks the slots and emits a layer for each one
that is **shown AND bound to a texture**:

- **`CompositeLayer`** — a discriminated union: `raster` (a raster tile *or* a
  texturized vector scene), `hillshade`, or `elevationHeatmap`. Each carries its
  `absSlot`, `region` (`raster` | `vector`), `texture`, and UV transform; raster
  layers also carry color / opacity and, for a vector layer, its `settings`;
  `elevationHeatmap` and `hillshade` layers carry opacity. On Geographic terrain, `raster`
  **and** `elevationHeatmap` layers carry a `reproject` `[south, north]`
  latitude range, supplied by the slot's drape resolver (`slotReproject`) —
  hillshade is terrain-side and never reprojects (see
  [N:M draping](#nm-draping-stitching-and-mercator-reprojection)).
- **`CompositeGlobals`** — tile-wide, non-per-slot inputs: watermask, colormap +
  elevation decoder params, hillshade exaggeration.

Which expressions are active (`CompositeFeatures`) is then **derived** from the
layers + globals via `deriveCompositeFeatures()` — there are no hand-maintained
feature flags to keep in sync.

## 3. Planning the slots

The layer list is sparse and split across two regions (raster overlays in the
low indices, vector scenes up high), so feeding it to the shader directly would
waste slots. `planSlots()` compacts it: it maps the active layers into a dense
index space, emitting blocks only for slots actually in use, and
power-of-two-quantizes each region's count so the shader/material cache stays
small.

```mermaid
graph LR
  subgraph abs["Absolute slots (maxTextures = 32)"]
    a0["0 raster"] --- a1["1 raster"] --- gap["… gap …"] --- a24["24 vector"]
  end
  subgraph cmp["Compact slots (SlotPlan)"]
    c0["0 → abs 0"] --- c1["1 → abs 1"] --- c2["2 → abs 24"]
  end
  abs -->|"planSlots()"| cmp
```

Binding the plan gives each vector layer the next row of the tile's settings
texture. The row goes to the composite shader per compact slot (`uSettingsRows`,
`-1` for a raster), which bakes the winner's into the atlas. The `SlotPlan` and
the derived `CompositeFeatures` are everything the bake needs.

## 4. Baking the atlas

Given a `SlotPlan` and a feature set, `TileTextureCompositor.runCompositePassIfDirty()`
assembles the off-screen shader, binds the uniforms, and renders one full-screen
quad into the tile's MRT atlas.

### Assembling the shader

The shader is composed, not hand-written. `createCompositeLayerEnhancers()`
turns the feature set into a chain of **composite layer enhancers** (inactive
ones return `undefined` and drop out). `composeCompositeContributions()` folds
the chain's GLSL fragments onto the base enhancer's skeleton, while each
enhancer also attaches and binds its own uniforms:

```mermaid
graph TD
  Features["CompositeFeatures"] -->|"createCompositeLayerEnhancers()"| Chain
  subgraph Chain["Active enhancer chain (inactive → undefined, filtered out)"]
    H2["hillshade"] --> E2["elevation"] --> M2["watermask"]
  end
  Chain -->|"composeCompositeContributions()"| Contrib["CompositeShaderContributions"]
  Contrib -->|"buildCompositeFragmentShader()"| FS["fragment shader"]
  Chain -->|"attachUniforms / bindSlot / bindGlobal"| U["material.uniforms"]
```

Each enhancer is self-contained, mirroring the project's
[Material Enhancer](../web/navara_three/src/material/enhancer/DESIGN.md) file
layout (`shader.ts` = pure GLSL, `mutates.ts` = uniform refs, `index.ts` =
factory). The base enhancer owns the `main()` skeleton, the core per-slot
uniforms, the alpha-over blend, and the MRT output writes; each layer enhancer
plugs into named hooks:

| Hook | Purpose |
| --- | --- |
| `slotUniformDecls(n)` | per-slot uniform declarations |
| `globalUniformDecls()` | slot-independent declarations |
| `includes()` | GLSL chunks inlined before `main()` |
| `sampleProducer(ctx)` | override the per-slot sampler (e.g. heatmap colormap) |
| `perSlotPostSample(ctx)` | transform `texColor` after sampling (e.g. zero hillshade) |
| `postLoop(n)` | code after the slot loop (e.g. normal pass, watermask) |
| `defines` | material `#define`s |
| `attachUniforms` / `bindSlot` / `bindGlobal` | create + sync the enhancer's own uniforms |

So **adding a new overlay type is a local change**: write one enhancer module
under `material/enhancer/tileComposite/`, add a `CompositeLayer` variant in
`tileTexture/types.ts`, classify it in `buildCompositeLayers()`, and slot the
factory into `createCompositeLayerEnhancers()`. Nothing else changes.

### What the bake produces

The atlas is one `WebGLRenderTarget` with RGBA8 attachments (512×512), owned
per tile by `TileTextureCache`. The single quad draw writes all of them:

| Attachment | Channels | Meaning |
| --- | --- | --- |
| `color` | rgba | Alpha-over composited diffuse (last opaque writer wins) |
| `attr` | r, b / g / a | Low and high byte of the winner's settings row + 1, `0` when a raster or no layer won / watermask / `1` where a layer won |
| `normal` | rgb / a | Hillshade normal in `[0,1]` / the hillshade's opacity, `0` when none |

Only the main shader's hillshade branch reads `normal`, so the atlas has that
attachment only while the tile's main material compiles that branch
(`USE_HILLSHADE`, 2 MB at 512² instead of 3 MB). The shape follows the main
material rather than the bake's own layer list, which counts a hillshade layer
only once its texture has loaded, so the atlas does not change shape when that
texture arrives. Without the attachment, the composite shader does not declare
its location 2 output and the tile's `normal` output is `null`: three binds an
all-zero texture (`a = 0`, as if no hillshade slot wrote a normal).

A tile has no atlas until its first bake. `runCompositePassIfDirty` asks the
cache for an atlas of the needed shape (`prepareAtlasForBake`): the current one
when it fits, otherwise a pooled one of that shape or a new one, and the
replaced atlas goes back to the pool. The tile's outputs object reads the
entry's current atlas, and `atlasUniforms` reads the outputs on every upload,
so every mesh holding the handle follows a swap. The pool keeps the most
recently released atlases of either shape.

A tile with nothing to composite — no active slot and no watermask — takes no
atlas, and gives the one it holds back to the pool (`dropAtlas`). Its main
shader then samples three's 1×1 all-zero texture for every attachment, which
reads as a cleared atlas would: no color over the base, no settings row, no
water, no hillshade normal.

`attr` is sampled with `NearestFilter`, while `color` and `normal` stay linear.
A filtered fetch on the edge between two layers would blend their rows into a
row that never won the texel.

**Settings texture.** `LayerSettingsTable` (`tileTexture/layerSettings.ts`)
holds the settings of the tile's vector layers as an RGBA32F texture, one row of
three texels a layer:

| Texel | x | y | z | w |
| --- | --- | --- | --- | --- |
| 0 | reflectivity | roughness | shininess | specular strength |
| 1 | emissive r | emissive g | emissive b | emissive intensity |
| 2 | flags: 1 specular, 2 water | wave exaggeration | wave index | effect ids mask |

- The composite pass writes the rows with the atlas, whose `attr` names them, so
  the two always describe the same layers. The cache entry owns both, and they
  are given back together; only the atlas is pooled.
- The texture starts at 8 rows and doubles when a tile has more vector layers, up
  to 2048 rows, the smallest `MAX_TEXTURE_SIZE` WebGL2 allows. Layers past that
  read the last row, with one warning. A tile without a vector layer has no
  settings texture, and three binds its 1×1 texture.
- The tile reports its bytes to the memory ledger with the atlas's
  (`TileTextureCompositor.outputsGpuBytes`).
- The waves of water layers stay uniforms, since they advance every frame. The
  wave index names the entry ([WATER.md](WATER.md)).

## 5. Sampling on screen

The terrain's main shader (injected via `material/macro/tileShader.ts`) is now
thin: it samples each atlas attachment it needs once at `vOrigUv` and reads the
winner's settings row instead of looping over every slot.

- **Color** — `color` is composited over the base via a premultiplied "over".
- **Settings row** — `attr.r` and `attr.b` decode to `settingsRow`. At 0 or above
  a vector layer won (`isTexturizedLayer`), and its row gives the reflectivity,
  roughness, water, emissive and the rest. Elsewhere the shader's defaults apply
  (`DEFAULT_LAYER_SETTINGS`). Only vector pixels carry a batch id for picking and
  write emissive / effect output.
- **`attr.g` (watermask)** — makes the pixel water where no vector layer won.
- **`normal`** — applied as a hillshade perturbation (next section).

## Hillshade: a worked example

Hillshade is the clearest case of one source spanning the whole pipeline — its
input is a DEM **tangent-space normal map** that contributes *no color*, only a
surface normal that drives Lambert shading.

```mermaid
flowchart LR
  DEM["DEM normal map<br/>(hillshade slot)"] --> CP

  subgraph CP["Stage 4 · tileHillshadeEnhancer"]
    Z["perSlotPostSample:<br/>texColor = 0 (no color)"]
    N["postLoop:<br/>sample normal<br/>(last hillshade slot with opacity > 0 wins)"]
  end

  CP --> NB["atlas.normal<br/>rgb = normal, a = opacity"]
  NB --> MS

  subgraph MS["Stage 5 · main shader"]
    TBN["if a > 0:<br/>exaggerate, build TBN from geometric N,<br/>rotate DEM normal to view space,<br/>blend it in by a"]
  end

  MS --> LIT["Lambert lighting<br/>uses perturbed normal"]
```

It touches three places that must agree:

- **Material type** — `shouldUseNormal()` selects `MeshLambertMaterial` (instead
  of the cheaper `MeshBasicMaterial`) and sets the `USE_HILLSHADE` define when
  any hillshade slot is active with an opacity above 0; normal-based lighting
  needs Lambert. At opacity 0 the tile gets the material it has without the
  hillshade.
- **Bake (stage 4)** — `tileHillshadeEnhancer` zeroes the slot's color, then in
  `postLoop` unpacks the normal of each hillshade slot whose opacity
  (`raster.opacity`) is above 0 and writes the last one into the normal
  attachment with `a` = that opacity (neutral `0.5,0.5,1`, `a = 0` when none).
  The normal is stored unexaggerated.
- **Sample (stage 5)** — `generateTileNormalFragmentMaps` samples `uNormalAtlas`;
  when `a > 0` it applies `uHillshadeExaggeration`, rebuilds a TBN basis from
  the geometric normal `N` (with a pole fallback) and rotates the DEM normal
  into view space. At `a = 1` that normal replaces `normal` exactly. Below 1 it
  is blended in, `normalize(mix(normal, hillshadeNormal, a))`, toward the
  normal the tile uses without a hillshade (the vertex normal when the mesh has
  one, else the ellipsoid normal), so lighting reacts to the terrain
  micro-relief in proportion to the opacity. Where `a = 0` (no hillshade data
  yet, or outside the DEM) the tile keeps that same normal.

The composite feature set (`deriveCompositeFeatures`, layer-derived) and the main
shader's `USE_HILLSHADE` (define-derived) stay consistent: an active hillshade
layer implies the define, and when no hillshade slot writes a normal (none is
loaded, or every one has opacity 0) the normal attachment's `a = 0`
short-circuits the main-shader branch.

## Scheduling: per-frame and dirty tracking

Stages 1–4 are expensive, so the whole bake is gated: `onBeforeRender` does the
cheap upkeep every frame but only snapshots and bakes when the tile is dirty.

```mermaid
sequenceDiagram
  participant TM as TileMesh.onBeforeRender
  participant C as TileTextureCompositor
  participant Cache as TileTextureCache

  TM->>TM: vectorDrape.update(): listed in vector_drape_changed? → refreshSlots()
  TM->>TM: rasterDrape.update(): rasterRevision() changed? → refreshSlots()
  alt an input of the raster resolver's last bake changed
    TM->>C: renderRasterTiles() → the tile's raster RTs
    TM->>TM: bindSlots() (textures, UV)
  end
  alt an input of a resolver's last bake changed
    TM->>Cache: markDirty("vector-revision" / "raster-revision")
  end
  TM->>Cache: isDirty(handle)?
  alt dirty
    TM->>C: renderVectorScenes() → shared vector bake targets
    TM->>TM: bindSlots() (textures, UV, mesh attrs)
    TM->>TM: buildCompositeLayers() + planSlots()
    TM->>C: runCompositePassIfDirty(plan, globals, features)
    C->>C: getOrCreateMaterial() · bindUniforms()
    C->>Cache: render MRT atlas + consumeDirty()
  else clean
    TM-->>TM: skip (no vector bake, no composite)
  end
```

Dirty reasons are coalesced per tile (`DirtyReason`: `material`,
`texture-binding`, `vector-revision`, `raster-revision`, `hillshade`) so one bake services many
changes, and the atlas Textures persist across passes — only `needsUpdate` flips
when a new bake overwrites them, except when the main material gains or loses
hillshade and the atlas is swapped (see
[What the bake produces](#what-the-bake-produces)), or when the tile stops
being drawn and gives the atlas back (see
[Undrawn tiles hold no drape memory](#undrawn-tiles-hold-no-drape-memory)).

### Pick renders

A pick render draws a tile with the ids of its draped features instead of its
colors. The compositor keeps one **pick atlas** (color and `attr`) every tile
shares, so a pick leaves each tile's own atlas, settings texture, material
slots and dirty state as they are, and the frame after it composites nothing.

While a tile's `uPickable` is set, its `onBeforeRender` only:

1. bakes its vector slots as pick ids (`VectorDrapeResolver.bakePick`), with
   the lines at the width the tile's own atlas shows them at;
2. composites those slots, and no raster, hillshade or watermask, into the pick
   atlas (`TileTextureCompositor.compositePick`). A raster has nothing to pick,
   and a feature is picked whatever raster covers it. It reads single texels
   of the bakes (`uNearestTexel`), because their linear filter would mix two
   ids into one no feature has where the latitude reproject samples between
   two rows;
3. points the tile's outputs at the pick atlas (`CacheEntry.pickAtlas`), or at
   nothing when no vector layer drapes the tile, which reads as "no feature".
   `onAfterPicking` points them back (`endPick`).

The composite runs before **every** draw, dirty or not: the next tile
overwrites the atlas, and a pick render draws the terrain twice when a
`DrapedMesh` is pickable (the second time for its depth only). The atlas is
created by the first pick of a draped layer and stays, counted in
`fixedGpuBytes()`.

### Undrawn tiles hold no drape memory

After each rendered frame the view calls
`TileMesh.releaseDrapeGpuMemoryUnlessDrawn()` on every tile. A tile the frame
did not draw (hidden, or outside every camera) disposes its baked raster
render targets (`RasterDrapeResolver.release`), returns its atlas to the pool
and frees its settings texture (`TileTextureCache.releaseAtlas`), and reports the smaller footprint to the
memory ledger; its vector layers hold no memory of their own. The atlas stays
while the mesh being replaced still holds the handle's cache entry, since
that mesh may still draw with it. A released tile keeps its Rust-resolved
slots: its next `onBeforeRender` allocates the raster render targets again,
bakes them and its vector slots, and repaints the atlas before the draw. Rust's
`active` flag cannot stand in for "drawn": a tile outside the frustum stays
active.

## Quantized-mesh and watermask

Quantized-mesh terrain adds per-vertex normals (which force a Lambert material,
like hillshade) and an optional **watermask** extension. The watermask is a
slot-independent global rather than a per-slot layer: `tileWatermaskEnhancer`
declares it in `globalUniformDecls` and samples it once in `postLoop` into
`attr.g`. So even an open-ocean tile with no raster/vector overlays still bakes
its water for the main shader — which is why the bake runs for a watermask-only
tile even though it has zero slots.

**Smoothing.** The mask is binary at its texel size, so it is read through a
cubic B-spline (four bilinear fetches on a `LinearFilter` texture) and
thresholded at 0.5. The water's edge then follows curves, one-texel-wide
channels survive (2/3 at their center) and isolated texels drop out (4/9).
Children below the last level with a mask crop the parent's quadrant and double
it bilinearly (`upsample_watermask`, Chaikin subdivision), so repeated levels
converge to a smooth 0.5 contour. Two limits remain: the result is baked into
the `NearestFilter` attr atlas, so its texel size still shows as a fine step,
and a tile cannot read its neighbor's mask, so an edge crossing a tile border
can shift by under a mask texel there.

**Winner rules.** `attr.g` holds the watermask whatever layer won the texel. The
main shader (`generateTileMapFragment`) decides `tileWater` as follows:

- A raster winner (or no winner, open ocean) is water where `attr.g` says so and
  takes the watermask's waves (the terrain layer's `waveExaggeration`,
  `waveStrength`, `waveDirection` and `flowSpeed`).
- A vector winner is water only through the water flag of its settings row, and
  takes that row's wave exaggeration and waves ([WATER.md](WATER.md)), so a
  non-water vector layer drawn over the sea stays dry.
- Water pixels go through the shared water chunk ([WATER.md](WATER.md)) with
  the winner's color as the body color. The terrain layer's `waterMaskColor`
  (`RasterTileInternalMaterial.water_mask_color` → `uWaterMaskColor.rgb`, alpha
  1 when set) replaces that color on the watermask's water (no vector winner).

The water branch compiles when `hasWater || hasWatermask`, so a
`replaceGeometry` that adds or removes the watermask recompiles the tile, and
any watermask change rebakes its atlas. `hasWater` follows the rows the last
composite wrote: a tile recompiles when they gain their first water layer or
lose their last.

## N:M draping: stitching and Mercator reprojection

When the raster and terrain schemes differ — a WebMercator imagery layer draped
on a **Geographic** quantized-mesh tile — one terrain tile is covered by
**several** source tiles, and each source tile's latitude axis is non-linear
relative to the terrain tile's equal-degree grid. The offscreen mosaic bake
handles the first, the composite paste the second — and neither one needed a
change to `planSlots()` or the atlas.

**Stitching is done in the offscreen bake, not in `planSlots()`.** The Rust
pull (`resolve_raster_tile_states`, see
[TILE_TERRAIN_TRAVERSAL.md](TILE_TERRAIN_TRAVERSAL.md)) resolves the **set** of
overlapping WebMercator tiles per layer, and the `BakedRasterDrapeResolver`
mosaics them into that layer's one render target (see
[Baked raster mosaics](#baked-raster-mosaics-geographic-terrain)). So a logical
layer arrives at the compositor as exactly **one** `CompositeLayer` bound to
its baked RT with identity UV — `buildCompositeLayers()` and `planSlots()`
treat it like any other slot. (An earlier design instead emitted one composite
slot per overlapping tile; with 3+ draped layers that either coarsened every
layer to a single tile or overflowed the GPU slot budget, which is why the
fan-out was moved into the bake.) The overlap is capped on the Rust side **per
layer** by `RASTER_DRAPE_OVERLAP_BUDGET`; the TS overflow guard in
`TileMesh.bindUniforms` (`textureFragmentsLen > texturizedSceneIndexFrom`)
remains the final safety net for an oversized layer count.

**Latitude is reprojected per fragment.** The baked render target spans the
terrain tile's **Mercator-projected** extent, so pasting it with a plain affine
would stretch **latitude** (WebMercator is non-linear in latitude; Geographic
is equal-degree). The base enhancer (`tileCompositeBaseEnhancer`) carries three
extra per-slot uniforms for this, applied to raster **and** elevation-heatmap
slots alike (the UV is warped before either sampler runs; hillshade is
terrain-side and never reprojects):

| Uniform | Source | Meaning |
| --- | --- | --- |
| `uReproject[k]` | `layer.reproject != null` (raster / elevationHeatmap, via the drape resolver's `slotReproject`) | `1` = reproject this slot's latitude |
| `uReprojectTerrainLat[k]` | `reproject` `[south, north]` | terrain tile latitude band (radians) |
| `uReprojectMerc[k]` | precomputed in `bindSlot` | `(mRs, mDen, clampTop, clampBottom)` — source band's Mercator start + span, plus polar-cap clamp flags |

`bindSlot` recovers the source's latitude band from the affine y mapping (a
baked slot has identity UV, so the recovered band is exactly the terrain band)
and precomputes its Mercator-space start/span (`log(tan(π/4 + lat/2))`) on the
CPU, so the per-fragment shader does **one** transcendental — `gReprojMLat`,
the fragment's own latitude in Mercator space — and reuses it across every
reprojecting slot (the terrain band is tile-wide):

```mermaid
flowchart TD
  A["raster slot, uReproject[k] == 1"] --> B["gReprojMLat = log(tan(π/4 + lat/2))<br/>(once per fragment, reused)"]
  B --> C["texUv.y = (gReprojMLat − mRs) / mDen<br/>(skip if mDen ≈ 0 — deep tile, sub-pixel)"]
  C --> D["polar-cap clamp<br/>(min/max onto band-edge texel)"]
  D --> E["inBounds = texUv ∈ [0,1]²<br/>confine to this tile's sub-rect"]
  E --> F["alpha ×= inBounds<br/>drop fragments outside the sub-rect"]
```

Two subtleties:

- **Bounds confinement.** Outside a slot's `[0,1]` UV range the sampler would
  smear the edge texel, so `inBounds` (a `step` test) folds into the slot's
  `alpha` and drops fragments there. Reprojection is the only path that pushes
  UV outside `[0,1]` (with baked mosaics the slot's rect is the whole terrain
  tile, so this mainly bites near the polar caps), so both the transcendental
  math and the bounds test live behind the `uReproject` branch — same-scheme
  slots pay neither cost.
- **Polar caps.** WebMercator imagery stops at ~±85.05°. When a slot's band
  edge sits on the WM latitude limit (`clampTop`/`clampBottom`), its last
  imagery row is clamped across the polar overshoot instead of being dropped,
  so the cap is covered.

The atlas, the main shader's atlas sampling, and the slot plan are all unchanged
— the entire N:M mechanism lives in the pull (Rust), the offscreen mosaic bake,
and the base composite enhancer's per-slot reprojection.

> [!NOTE]
> **Clamp-to-ground vector layers reuse this exact path.** Their features are
> rendered offscreen to a bake target per layer, then pasted as `RasterCompositeLayer`s
> with the same `uReproject*` reprojection — the composite pass does not distinguish
> them from raster imagery. What differs is the *pull*: the source is a rendered
> feature scene (not a loaded texture), so the resolve walks up **or down** to the
> rendered level. See [VECTOR_TILE_DRAPING.md](VECTOR_TILE_DRAPING.md).

## Key files

| File | Stage | Role |
| --- | --- | --- |
| `mesh/tile/index.ts` | 1–2, 5 | `TileMesh` — layer snapshot, drives the pass, main shader |
| `mesh/tile/drapeResolver.ts` | 1 | `DrapeResolver` interface — per-family slot ownership + revision/bake-input gates; `BakeInputs`, the in-place re-bake comparison both baked resolvers use |
| `mesh/tile/vectorDrapeResolver.ts` | 1 | vector slot refresh / re-bake gate / bake driver |
| `mesh/tile/rasterDrapeResolver.ts` | 1 | `DirectRasterDrapeResolver` (WM, no-op) + `BakedRasterDrapeResolver` (Geographic mosaic) + per-layer RT pool |
| `utils/demNoDataColor.ts` | 1 | decoder boundary → no-data underlay color for baked heatmaps |
| `tileTexture/SlotPlanner.ts` | 3 | `planSlots()` — compact slot layout + quantization |
| `tileTexture/TileTextureCompositor.ts` | 1, 4 | vector-scene bakes into the shared vector bake targets + raster-mosaic bakes, material cache, MRT bake |
| `tileTexture/TileTextureCache.ts` | 4 | per-tile atlas and settings texture lifecycle + dirty tracking |
| `tileTexture/layerSettings.ts` | 4 | `LayerSettingsTable` — settings texture rows + wave indices |
| `tileTexture/types.ts` | 2 | `CompositeLayer`, `CompositeGlobals` domain model |
| `material/enhancer/tileComposite/tileCompositeBaseEnhancer/` | 4 | shader skeleton + core uniforms + N:M Mercator reprojection |
| `material/enhancer/tileComposite/tile{Hillshade,ElevationHeatmap,Watermask}Enhancer/` | 4 | per-expression modules |
| `material/enhancer/tileComposite/compose.ts` | 4 | enhancer chain, contributions, feature derivation |
| `material/macro/tileShader.ts` | 5 | main TileMesh shader injections (atlas and settings lookup) |
