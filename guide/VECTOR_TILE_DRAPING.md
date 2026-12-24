# Clamp-to-Ground Vector Tile Draping

How Navara drapes **clamp-to-ground vector** features (MVT polygons, draped
polylines) onto terrain so they hug the surface — including **Geographic /
quantized-mesh** terrain, where the vector (always WebMercator) and the terrain
grids do not nest.

This is a different mechanism from [DRAPED_MESH.md](DRAPED_MESH.md), which paints
an arbitrary 3D mesh onto terrain with a stencil test. Here the vector features
are **rendered offscreen to a texture** and that texture is composited onto the
terrain tile — reusing the raster imagery drape path. For the traversal/LOD
machinery see [TILE_TERRAIN_TRAVERSAL.md](TILE_TERRAIN_TRAVERSAL.md); for the GPU
compositing it plugs into see
[TILE_TEXTURE_COMPOSITING.md](TILE_TEXTURE_COMPOSITING.md).

## Overview

A clamp-to-ground vector layer is drawn like imagery: its features are baked into
a per-terrain-tile texture and pasted onto the terrain mesh. The split of
responsibility is deliberate and mirrors raster:

- **Rust owns all resolution.** Which WebMercator vector tile backs a given
  terrain tile, the UV transform, the ancestor/descendant fallback, and the
  WM→Geographic reprojection band are all decided in the engine.
- **TypeScript is a dumb cache + offscreen renderer.** It keeps a
  `Map<tileHandle, Scene>` of rendered feature meshes and, told by Rust which
  tiles to bake and where, renders them into a bake target. It never searches
  for a fallback tile itself.

The vector data is tiled in **WebMercator** and baked in WebMercator; the paste
then reprojects the baked texture's latitude WM→Geographic on Geographic terrain,
reusing the composite shader's `uReproject*` path. So the polygon/polyline
**vertex** shaders are untouched — everything scheme-specific lives in the pull
(Rust) and the composite paste.

## Vector vs raster imagery — the key difference

Both pipelines pick a WebMercator tile per terrain tile via the same
`wm_zoom_for_lng_span` + `overlapping_tiles_within_budget`, and both walk a
quadtree to find a bakeable source. The difference is **what "a source" is** and
**at which levels it exists**:

| | Raster imagery | Clamp-to-ground vector |
| --- | --- | --- |
| Tile content | a downloaded **texture image** | **features that must be rendered** (meshes → offscreen bake) |
| Cost per level | cheap (just fetch) | expensive (render + bake) |
| Levels available | `traverse_raster` requests a fragment at **every level along the descent path** (`raster/traverse.rs`, "coarse fallback while finer children load") → a coarse texture is **always** loaded | only the **rendered leaf** level is a source; coarser levels are not baked |
| Resolve fallback | walk **up** always hits a loaded texture | walk **up or down** — the rendered level may be finer *or* coarser than the terrain-driven zoom |

That asymmetry is the whole reason the vector resolve is more involved than
raster's. Raster keeps a texture at every level for free, so its up-only walk
never misses. Vector renders exactly one level per region, so the resolve must
find that level whether it sits above or below the requested zoom (see
[Resolve](#resolve-covering-the-terrain-tile)).

Since the quantized-mesh multi-tile fix, the raster imagery drape on
Geographic terrain reuses this same baked mechanism — one render target per
layer, N:M mosaic bake, per-layer overlap budget, a `RasterResolveRevision`
gate mirroring the vector one (see
[TILE_TERRAIN_TRAVERSAL.md](TILE_TERRAIN_TRAVERSAL.md)). What stays
vector-specific is the up-**or-down** resolve above and the offscreen scene
rendering; on the web both live behind the shared `DrapeResolver` interface
(`mesh/tile/drapeResolver.ts`).

## The pipeline

```mermaid
flowchart LR
  subgraph Rust
    VQT["VectorTileQuadtree<br/>(WebMercator)"]
    TR["traverse_tile()<br/>SSE, relief-aware<br/>sets ready_parent_tile_handle"]
    VQT --- TR
    RES["resolve_vector_tile_states()<br/>overlap + walk-up/down<br/>+ reproject band"]
    TR --> RES
    HO["hand_over_vector_drape_sources()<br/>per shown terrain tile,<br/>source switches paced"]
    RES --> HO
  end
  HO -->|"vector_drape_changed + getVectorTileStates"| JS
  subgraph JS["TypeScript"]
    CACHE["TexturizedSceneByTileCoordinates<br/>Map&lt;tileHandle, per-layer feature scenes&gt;"]
    BAKE["renderVectorScenes()<br/>offscreen bake → shared bake target per layer"]
    COMP["composite paste<br/>(shared raster path + reproject)"]
    CACHE --> BAKE --> COMP
  end
```

Per terrain tile, every rendered frame, the tile's `VectorDrapeResolver`
(`mesh/tile/vectorDrapeResolver.ts`, driven from `TileMesh._onBeforeRender`)
holds the sources Rust handed over, grouped by layer, and asks for a
composite when the backing feature scenes change. Each composite of the tile
bakes the scenes into bake targets every tile shares, one per layer, and
pastes them onto the terrain tile in the same call (with reprojection on
Geographic terrain).

## Rust side: the traverse and the drape source

The vector traverse (`crates/navara_vector_tile/src/tile/traverse.rs`) is an SSE
quadtree walk like the raster one. It reads terrain relief like the raster one
(`terrain_height_for_tile`, which also handles Geographic terrain) so its LOD
tracks the terrain's subdivision depth rather than treating the tile as flat.

The load-bearing piece for draping is a single field on `VectorTile`
(`crates/navara_tile_component/src/vector_tile.rs`):

> **`ready_parent_tile_handle: Option<TileHandle>`** — the **self-inclusive
> nearest bakeable tile**: `Some(self)` when this tile's draped features are all
> active (rendered and confirmed by the web side), otherwise the nearest
> at-or-above ancestor that is. The traverse recomputes it every frame from the
> live ECS activation state.

Because it is derived from ECS activation (a feature is "active" only after the
web side reports the mesh rendered via `markFeatureIsRendered`), a tile is only
offered as a drape source once JS actually holds its baked scene — no separate
JS→Rust "scene ready" flag is needed. This replaced an earlier persistent
`scene_ready` bool that got out of sync on cache eviction.

## Resolve: covering the terrain tile

`resolve_vector_tile_states` → `resolve_vector_tiles`
(`crates/navara_vector_tile/src/resolve.rs`) is a **pure function over the
quadtrees** (unit-testable without an `App`). For a terrain tile it:

1. Picks `target_z = wm_zoom_for_lng_span(terrain_lng_span)` — the WebMercator
   zoom whose tile matches the terrain tile's longitude span.
2. Enumerates the overlapping WM tiles at `target_z`
   (`overlapping_tiles_within_budget`), capped **per layer** at
   `VECTOR_DRAPE_OVERLAP_BUDGET` (the overlap grows toward the poles; beyond the
   budget the query coarsens the zoom). It is per-layer, not divided across
   layers, because each layer bakes into its own target.
3. For **each** overlap coord, gathers the bakeable sources covering it with
   `collect_drape_sources`, then dedupes and caps the total at
   `VECTOR_DRAPE_MAX_SOURCES`.

Two distinct budgets, then: `VECTOR_DRAPE_OVERLAP_BUDGET` bounds how many
*terrain-driven* WM tiles are queried, while `VECTOR_DRAPE_MAX_SOURCES` bounds the
*final* source count after each overlap fans out to its rendered descendants — the
one that actually bounds the offscreen bake work.

`collect_drape_sources` covers every case so no sub-region is ever left
un-draped, whether the vector rendered coarser **or** finer than `target_z`:

```mermaid
flowchart TD
  A["requested tile at target_z"] --> B{"tile exists?"}
  B -->|"yes"| C["walk DOWN its subtree<br/>(collect_from_subtree)"]
  C --> D{"self or finer<br/>descendants rendered?"}
  D -->|"yes"| E["use them<br/>(vector rendered = or finer)"]
  D -->|"no"| F{"recorded ancestor<br/>(ready_parent_tile_handle)<br/>still bakeable?"}
  F -->|"yes"| H["use it"]
  F -->|"no / none"| G
  B -->|"no"| G["walk UP to the nearest ancestor<br/>with a bakeable recorded source<br/>(vector rendered coarser)"]
```

- **Rendered self** → the matching tile.
- **Finer descendants** (the vector's SSE subdivided deeper than the
  terrain-driven zoom): `collect_from_subtree` descends to the rendered leaves.
  This is what an up-only walk would miss — the fix for the latitude-row gaps on
  Geographic terrain.
- **Coarser ancestor** (children not ready, or the vector rendered shallower):
  the tile's recorded `ready_parent_tile_handle` — the "show the parent while
  children prepare" fallback.

The recorded field is trusted only as far as it can be: a source is used only
while it still records *itself* as its own source (its features are active); a
stale pointer — the source deactivated or was evicted on a path the traverse
skipped that frame — is rejected. And a node that exists but never recorded a
source at all (an early-returned traverse path, typically tiles past
`overscaled_max_zoom` under deeply upsampled terrain) is climbed *past*, not
stopped at. Both rules keep the walk-up landing on the nearest genuinely
bakeable ancestor; without them such nodes swallowed the fallback and left the
terrain tile blank.

The descendant fan-out is bounded by `VECTOR_DRAPE_MAX_SOURCES` (all sources for a
layer draw into that layer's one bake target, so the bake cost is bounded).

## TypeScript side: per-feature scene cache and bake

`TexturizedSceneByTileCoordinates` (`web/navara_three/src/scene.ts`) holds one
`TileScene` per `(tileHandle, layerId)`, each accumulating that tile+layer's
feature meshes. It is a **per-feature** cache:

- **Insert on create.** A draped feature's mesh is fully built at the end of its
  create event, so `processRenderableFeatureAdded` (`event/feature.ts`) inserts
  it into the cache there (invisible meshes are kept; the bake skips them). This
  is also the point at which Rust learns the feature is rendered, so ECS
  activation and cache membership stay in lockstep.
- **Remove one mesh.** `removeMesh(handle, layerId, mesh)` removes only that
  feature's mesh (on its `removedFromWorld`); the `TileScene`/`SceneGroup` are
  pruned only when empty. Removing one feature no longer blanks its siblings.
- **`markDirty`** on material/visibility changes bumps the scene revision so the
  consuming `TileMesh` re-bakes.

`VectorDrapeResolver.bake` → `TileTextureCompositor.renderVectorScenes`
(`tileTexture/TileTextureCompositor.ts`), run by each composite of the tile,
draws every resolved source's scene into a bake target the compositor shares
between tiles — through its shared MSAA bake target, whose resolved image is
copied into the bake target (pick bakes render directly instead; see
[TILE_TEXTURE_COMPOSITING.md](TILE_TEXTURE_COMPOSITING.md) for the bake
invariants). Each source is framed by a **single fixed** `[-1, 1]` orthographic
camera reframed to the source's Rust-supplied `uvOffset` / `uvScale` sub-rect —
there is no per-tile camera transform or JS-side parent walk anymore, because
the ancestor/descendant fallback is already baked into those affines. The
sources accumulate additively (in a `transparent` layer, each clipped in the
stencil to the part of its own square no finer source took), so the target ends up spanning the terrain tile's
extent. The composite pass then pastes it like a raster layer (identity UV in
longitude, latitude reprojected).

`VectorDrapeResolver.bindSlots` then points the slot's texture at its bake and reads
the layer's settings (water/specular/emissive/effect id, …) from a **representative**
source mesh; the composite pass writes them to the settings texture the main shader
reads. Any source mesh of a layer works as the representative because these attributes are uniform across a
clamp-to-ground layer's tiles. See
[TILE_TEXTURE_COMPOSITING.md](TILE_TEXTURE_COMPOSITING.md) for how the bake and paste
consume this.

### Handing sources over and pacing re-bakes

Every change of a terrain tile's sources re-bakes its drape, and one vector tile
becoming a drape source switches every terrain tile it covers in the same frame.
So Rust does not let the frontend pull the resolve directly: the
`hand_over_vector_drape_sources` system
(`crates/navara_vector_tile/src/drape_sources.rs`) resolves the shown terrain
tiles and keeps the sources it handed over per terrain tile in the
`VectorDrapeSources` resource. A tile's first sources, and a switch away from a
source tile that was evicted (the frontend no longer holds its scene), are
handed over at once. Other switches wait in FIFO order and only
`DRAPE_SOURCE_SWITCHES_PER_FRAME` of them are handed over per frame, while the
frontend keeps showing the last bake; a waiting tile that is hidden or whose
sources switch back leaves the queue. Only clamp-to-ground layers
(`TraversalConfig::has_clamp_to_ground`) take part, and only their source tiles
with a draped feature (`RenderableFeature::is_draped`) are handed over: the
frontend bakes nothing else, so any other source would only take a drape slot.

The system re-resolves only when the outcome can change: when
`VectorResolveRevision` (`crates/navara_vector_tile/src/lib.rs`) moved, which a
traverse bumps when it changes some tile's `ready_parent_tile_handle`, when a
vector tile was destroyed (an evicted source leaves its quadtree without any
traverse recording a new drape source), when terrain meshes were added or
changed, when the layer set or order changed, or while switches are waiting.
Even then it resolves again only the terrain tiles whose resolve can have
changed, and keeps the last resolve of the others. A terrain tile's resolve
walks each draped quadtree up and down from its overlap tiles
(`drape_walk_roots` in `resolve.rs`), so it reads only the nodes at, above or
under them. Each draped source records the tiles whose node changed in what
the walk reads in `TileCacheManager::drape_changes`: a drape source a
traverse changed, and a node created or removed. A terrain tile is resolved
again when one of those is at, above or under one of its overlap tiles, when
it was not shown at the last resolve, or when the draped layers or their order
changed. Whether a source tile has a draped feature, and whether the frontend
still holds its scene, are read again for every shown terrain tile.
The terrain tiles whose handed sources changed are listed in the
`vector_drape_changed` event, and only those re-read them through
`getVectorTileStates`, so a static or merely moving view costs no per-tile
WASM-boundary call.

Re-bakes also follow scene content: `markDirty` bumps a scene's revision on
every change event of a draped feature. So the vector traverse flips `active`
without marking a change when the frontend draws the feature the same either
way (`activate_if_changed`, `is_drawn_regardless_of_activation`: draped, and
not a polygon with an outline, which follows `active`), and the `is_rendered`
report from the frontend is not echoed back as a change either.

A drape with lines bakes again also when a line's width in drape texels
changes: when the view's quantized zoom moves to another step
(`drapeLineScale.ts`), which changes it on every visible tile at once, or when
the terrain tile's level, unreadable at its first bake, becomes readable (a
tile looks it up again each frame until then). These re-bakes take
turns (`DrapeLineRebakeTurns`): each frame grants
`DRAPE_LINE_REBAKES_PER_FRAME` of the tiles that asked in the frame before,
the largest on screen first, and the others keep their last bake while the
view asks for another frame. A content change still bakes at once, and so
does any other composite of the tile (a hillshade arriving, a raster
re-resolve), at the current width: the bake targets are shared, so every
composite bakes again (see
[TILE_TEXTURE_COMPOSITING.md](TILE_TEXTURE_COMPOSITING.md#1-preparing-inputs)).

The zoom a line's width refers to is `getSurfaceZoomLevel`, not the camera's
zoom: it is measured to where the view ray meets the drawn terrain
(`ViewSurface`, `crates/navara_tile/src/terrain/view_surface.rs`), so a line
on a sea floor far below the camera, or seen from below the ellipsoid, keeps
its width. The distance is at most the camera's height above the drawn ground
under it (or above the surface met, where that is greater) over the sine of
15 degrees: a view near the horizon would otherwise measure to ground tens of
kilometers away, and bake lines so wide that the ground near the camera, a
few hundred meters away, drowns in them. Once the view ray lies within that
angle of the horizon, the zoom stays as the camera tilts further, as
MapLibre's stays at any tilt, and lines on the ground under the camera are
drawn at most about four times their width. While a user's drag or
tilt moves the camera
(`CameraController::gesture_moving`: from its first move, through its
inertia, to the frame the camera comes to rest), the zoom is measured to the
height of the surface the motion started on instead. A pan in a valley would
otherwise carry the view ray back and forth between the near floor and the
far slopes, and re-bake the lines each time the zoom crossed a step. That
height rises and falls as the collision lift moves the camera
(`CameraController::lifted`), so a drag the lift carries over the slopes
keeps its zoom too; a lift committed into the camera's pose moves no camera
and changes nothing. The frame the camera comes to rest measures the drawn
terrain again, and the view re-bakes once. That frame moves no camera when
the inertia is shorter than a frame, so `isSurfaceZoomSettled` is false for
the whole motion, and the view asks for another frame. A wheel zoom or a
programmatic move ends the hold, and a pinch keeps it.

The march that finds where the view ray meets the terrain steps by a growing
fraction of the distance, so it can pass over a ridge narrower than a step.
A wheel zoom moves the camera along its view ray, and with it every sample:
the march would step onto the ridge in one frame and over it in the next,
and the zoom would swing between the ridge and the ground behind it. So
while the camera moves only along the ray of a settled measurement that met
the terrain, and the tiles it read are unchanged, the march ends at the
crossing that measurement found.

## Scheme cases

The vector data is always WebMercator; only the **terrain** scheme varies. The WM
terrain case is the degenerate one the Geographic path subsumes:

| | WM terrain + WM vector | Geographic / quantized-mesh terrain + WM vector |
| --- | --- | --- |
| Schemes | same | differ (terrain 2 roots, vector 1 root) |
| `target_z` | = terrain `z` | = terrain `z` **+ 1** (a Geographic tile spans half a WM tile's longitude at the same `z`) |
| Relationship | **1:1 identity** — one vector tile per terrain tile | **N:M** — one terrain tile overlaps several WM vector tiles (a longitude column × latitude rows via Mercator) |
| Reprojection | none (identity UV) | WM→Geographic latitude reproject in the composite paste |

Because they share the same `wm_zoom_for_lng_span` mapping and the terrain's
geometric error is now **scheme-aware** (a Geographic level-zero error is halved
for its 2 root tiles — Cesium's `getNumberOfXTilesAtLevel(0)`, in
`crates/navara_core/src/terrain/geometric_error.rs` /
`terrain_tile.rs`), a Geographic terrain tile and a WM terrain tile at the same
on-screen LOD select the **same** draped WM zoom. Without that scheme-awareness
the Geographic drape came out one level finer than WM.

## Layer ordering

Vector layers stack by declaration order (lower = bottom, later = on top), matching the
composite's last-writer-wins blend. `hand_over_vector_drape_sources`
(`crates/navara_vector_tile/src/drape_sources.rs`) sorts the layers by
`LayerDescStore::get_order` before resolving — the vector `LayerResources` carry no
`Order` component, so without this sort the composite would stack them in arbitrary ECS
query order.

## Key files

| File | Role |
| --- | --- |
| `crates/navara_vector_tile/src/tile/traverse.rs` | SSE traverse; sets `ready_parent_tile_handle` (self-inclusive drape source) |
| `crates/navara_vector_tile/src/resolve.rs` | `resolve_vector_tile_states` / `collect_drape_sources` — overlap + walk-up/down, dedup, cap |
| `crates/navara_tile_component/src/vector_tile.rs` | `VectorTile.ready_parent_tile_handle` |
| `crates/navara_vector_tile/src/lib.rs` | `VectorResolveRevision` (re-resolve gate, bumped when a drape source changes) |
| `crates/navara_vector_tile/src/drape_sources.rs` | `VectorDrapeSources` / `hand_over_vector_drape_sources` — layer-order sort, kept resolves, hand-over and switch pacing, `vector_drape_changed` |
| `crates/navara_vector_tile/src/layer/tile_cache_manager.rs` | `DrapeChanges` — the tiles whose node changed for the drape resolve |
| `crates/navara_ecs/src/lib.rs` | `get_vector_tiles` (the handed-over sources) |
| `crates/navara_wasm/src/lib.rs` | `getVectorTileStates` binding |
| `crates/navara_core/src/terrain/geometric_error.rs` | scheme-aware level-zero geometric error (keeps drape zoom consistent across schemes) |
| `web/navara_three/src/scene.ts` | `TexturizedSceneByTileCoordinates` — per-feature scene cache |
| `web/navara_three/src/event/feature.ts` | draped feature lifecycle: insert on create, `removeMesh`, `markDirty` |
| `web/navara_three/src/event/tile.ts` | `processVectorDrapeChanged` — marks the listed terrain tiles to re-read their sources |
| `web/navara_three/src/mesh/tile/vectorDrapeResolver.ts` | `VectorDrapeResolver` — `refreshSlots`, `bakeInputsChanged` re-bake gate, `bindSlots` (identity UV + representative mesh attrs), `setPickBake` (pick bakes skip MSAA), bake driver |
| `web/navara_three/src/mesh/tile/drapeResolver.ts` | `DrapeResolver` interface shared with the raster drape resolvers |
| `web/navara_three/src/tileTexture/TileTextureCompositor.ts` | `renderVectorScenes` offscreen bake |
| `material/enhancer/tileComposite/tileCompositeBaseEnhancer/` | composite paste + WM→Geographic reproject (shared with raster) |
