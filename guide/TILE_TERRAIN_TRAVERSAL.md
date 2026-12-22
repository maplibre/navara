# Tile & Terrain Traversal

How Navara streams a 3D globe: how terrain geometry and raster imagery are
selected per frame, kept at the right level of detail, and stitched together.
This document covers the **Rust engine side** (the `navara_tile` crate and the
quadtrees it walks). For how the resolved textures are then baked onto a single
mesh on the **TypeScript/GPU side**, see
[TILE_TEXTURE_COMPOSITING.md](TILE_TEXTURE_COMPOSITING.md). For the surrounding
architecture see [ARCHITECTURE.md](ARCHITECTURE.md). Clamp-to-ground **vector**
layers run a third quadtree/traversal of the same shape and drape via the raster
composite path — see [VECTOR_TILE_DRAPING.md](VECTOR_TILE_DRAPING.md).

## Overview

A globe is rendered as a pyramid of tiles. As the camera moves, the engine must
decide, every frame:

- which **terrain** tiles to mesh (the 3D surface), and
- which **raster** tiles to drape on them (satellite, OSM, … imagery).

These two questions look similar but pull in different directions:

| | Terrain | Raster imagery |
| --- | --- | --- |
| Provides | 3D geometry (the mesh) | a texture draped on geometry |
| Tiling scheme | WebMercator **or** Geographic | WebMercator only |
| LOD transition | **strict** — swap parent → children only when _all_ children are ready (no holes in the surface) | **lenient** — show the parent immediately, refine children as they load |
| Count | exactly one terrain source | any number of raster layers |

Because the schemes can differ (Cesium quantized-mesh terrain defaults to
**Geographic**, while raster tiles are **WebMercator**), a single tile pyramid
cannot represent both: one Geographic terrain tile overlaps **several**
WebMercator raster tiles (an N:M relationship — the grids do not nest).

So Navara runs **two independent quadtrees with two independent traversals**,
and joins them by geographic extent:

```mermaid
flowchart LR
  subgraph Terrain["Terrain pipeline (WM or Geographic)"]
    TQT["TerrainTileQuadtree<br/>(geometry + mesh)"]
    TT["traverse_terrain()<br/>strict LOD"]
    TQT --- TT
  end
  subgraph Raster["Raster pipeline (WebMercator only)"]
    RQT["RasterTileQuadtree<br/>(textures only)"]
    RT["traverse_raster()<br/>lenient LOD"]
    RQT --- RT
  end
  CAM["Camera / frustum"] --> TT
  CAM --> RT
  TT -->|"pulls textures by extent"| JOIN{{"resolve_raster_texture()<br/>resolve_raster_tile_states()"}}
  RQT --> JOIN
  JOIN --> MAT["update_mesh_material()<br/>drape onto terrain mesh"]
```

The terrain traversal owns the **render unit** (the mesh that actually gets
drawn). The raster traversal only loads and tracks textures; the terrain side
**pulls** the matching raster textures as it builds its material. When the
schemes agree the pull is a single identity tile bound straight to a material
slot; when they differ, the **set** of overlapping WebMercator tiles is
resolved by a separate per-terrain-tile query and baked into one render target
per layer on the web side (see [the pull](#joining-the-two--the-pull)).

## The two tile types

Both quadtrees are instances of the generic `Quadtree<usize, T>`
(`navara_quadtree`), so a second lightweight tile type is cheap to add.

```mermaid
classDiagram
  class TerrainTile {
    coords: TileXYZ
    extent, aabb, bounding_region
    tiling_scheme: WM | Geographic
    terrain_data: Box~dyn TerrainData~
    cached_mesh_handle
    hillshade_entity_ids
    max_height / min_height
    were_children_rendered
  }
  class RasterTile {
    coords: TileXYZ — WM only
    extent, aabb, bounding_region
    texture_fragment_entity_ids
    ready_parent_tile_handle
    were_children_rendered
  }
  class TerrainData {
    <<trait>>
    construct_terrain_mesh()
    upsample()
    compute_height_at_point()
  }
  TerrainTile --> TerrainData
  TerrainData <|.. RasterDEMData
  TerrainData <|.. QuantizedMeshData
```

- **`TerrainTile`** (`crates/navara_tile_component/src/terrain_tile.rs`) carries
  the geometry: a `TerrainData` implementation (raster-DEM, quantized-mesh, or
  ellipsoid), the built GPU mesh handle, terrain heights, and the per-layer
  **hillshade** entities. Hillshade stays on the terrain side because it is
  derived from the terrain DEM and needs neighbour-tile edges.
- **`RasterTile`** (`crates/navara_tile_component/src/raster_tile.rs`) is
  deliberately tiny: it owns only the per-layer texture-fragment entities and a
  parent-fallback handle. It has no mesh, no heights, no terrain data — it is
  never drawn directly.

`TileXYZ` plus the `TilingScheme` fully determine a tile's geographic extent
(`crates/navara_core/src/tiles.rs`):

```mermaid
flowchart TB
  WM["WebMercator { tms }<br/>1 root (0,0,0)<br/>2^z × 2^z tiles<br/>±85°, non-linear in latitude"]
  GEO["Geographic { tms }<br/>2 roots (0,0,0) & (1,0,0)<br/>2^(z+1) × 2^z tiles<br/>±90°, equal-degree"]
```

## Per-frame system pipeline

All of this runs as an ordered chain of Bevy systems registered by `TilePlugin`
(`crates/navara_tile/src/lib.rs`). The raster systems run **before** the terrain
systems so the freshly-requested textures are available to pull from:

```mermaid
flowchart TD
  subgraph Update["Update schedule (TileSet, chained)"]
    direction TB
    UL["update_layer / delete_layer"] --> IGT["init_globe_tiling<br/>(terrain roots, scheme)"]
    IGT --> IRT["init_raster_tiling<br/>(WM root)"]
    IRT --> URT["update_raster_tiles<br/>→ traverse_raster()"]
    URT --> CRC["clear_raster_caches<br/>(prune stale raster tiles)"]
    CRC --> UT["update_terrain<br/>→ traverse_terrain()"]
    UT --> TM["transfer_mesh<br/>(worker → GPU mesh)"]
    TM --> UMM["update_mesh_material<br/>(pull + drape)"]
    UMM --> FILT["filter_requestable_raster_texture_fragment<br/>filter_requestable_*_hillshade / data"]
    FILT --> CC["clear_caches (terrain)"]
  end
```

The `filter_requestable_*` systems are rate limiters: they cap how many texture
/ DEM requests are in flight at once and reject the overflow so it is retried
next frame.

## Terrain traversal — strict LOD

The shared `Tile::calc_sse` scales WebMercator geometric error by the cosine
of the tile latitude nearest the equator. Mercator tiles shrink on the globe
toward the poles; using the equatorial error there selects excessive detail
in all three traversals (terrain, raster, vector). The equatorward edge gives
the largest ground scale across the tile, keeping refinement conservative.
Use the original tile extent, excluding polar caps. Geographic tiles retain
their scheme-aware error without this Mercator correction.

A terrain tile's height range (`TerrainTile::max_height`/`min_height`) is
the span of its mesh's vertex heights, on whichever side of sea level they
lie. Until its own mesh is built, a tile keeps the range it last took from
its parent, which it follows only while it has no terrain data. The SSE
distance is measured to that range, so a camera above deep water refines
for its distance to the sea floor, not to the sea surface. Two consumers
take it higher: the tiles of a vector source without clamped polygons or
polylines reach height 0, where its unclamped features stand above a sea
floor (`vector_tile_height_range`; a draped source keeps the terrain's
range, so its tiles follow the terrain tiles they drape onto), and the
clamped polyline volume reaches the rendered height 0, so that a sea floor
more than about 1.5 km below it counts as relief rather than falling back
to the band around it (`clamp_volume_height_range`).

`traverse_terrain()` (`crates/navara_tile/src/tile/traverse.rs`) walks the terrain
quadtree from each root and decides, recursively, whether a tile renders, its
children render, or nothing renders yet. It is a screen-space-error (SSE)
refinement with a **strict swap**: a parent is only hidden once **all** of its
children have a prepared mesh, so the surface never shows a hole.

```mermaid
flowchart TD
  A["visit tile"] --> B{frustum / horizon culled?}
  B -- yes --> CULL["Culled"]
  B -- no --> C["compute SSE, readiness"]
  C --> D{"SSE ≤ max_sse ?"}
  D -- "yes (tile is detailed enough)" --> E{renderable?}
  E -- "yes (own DEM, or upsampled)" --> R["TileRendered<br/>still upsampled → fetch own DEM after 200 ms as leaf"]
  E -- "no (nothing to upsample from)" --> REQ["request terrain data → NotFound"]
  D -- "no (need more detail)" --> F["recurse into 4 children"]
  F --> G{all children prepared?}
  G -- yes --> CMP["ChildrenMeshesPrepared<br/>record take-over masks, defer"]
  G -- "no" --> H["keep parent visible<br/>apply: hide every finished subtree"]
```

The swap is applied top down, not by the tile whose group completed. A tile
returning `ChildrenMeshesPrepared` only records which children hand off in
turn and which stay hidden (`TerrainTile::children_take_over`); the nearest
ancestor whose own group is still incomplete (or `update_terrain` at the
root) walks those masks with `activate_selected_subtree`. This matters with
upsample-first: grandchildren are upsampled from any ready ancestor and built
nearest-first, so a near child's subtree routinely finishes before its
far-away uncles. Activating it inside its own recursion would draw it on top
of the still-visible grandparent (z-fighting flicker); deferring keeps exactly
one surface per region until the whole group swaps in one frame. The same
invariant holds in the other direction: a tile that comes on screen hides
every rendered descendant in that frame (`show_tile_over_descendants`), so a
zoom-out that makes an ancestor the SSE leaf never draws it over the finer
tiles it replaces — the deeper ones are no longer visited by the traversal and
would otherwise linger until `clear_caches` retires them. And a tile that
cannot render yet while its children are on screen (the zoom-out hold: it
waits for its own DEM rather than upsampling) reports `ChildrenRendered`, so
its shown descendants stay as cover and no coarser ancestor takes over in the
meantime; the take-over masks record such a child as `covered`, and
`activate_selected_subtree` leaves its subtree alone. Likewise a group that is
already on screen is never collapsed back to its parent because a member only
now came into view without a prepared mesh (revealed past the horizon, never
spawned): that member is held hidden until it is prepared while its siblings
keep the screen — otherwise every reveal during a zoom-out would flash the
whole region back to a z2/z3 ancestor for a frame. So that the held member
leaves no hole, the parent is shown in *fill* mode: `Mesh::fill_quadrants`
carries the held children's quadrant bits and the tile shader discards every
fragment outside them (`uFillQuadrants`, quadrant from `vOrigUv`), so the
parent's own mesh covers exactly the missing quadrants without overlapping the
prepared children. The mask is recorded as `ChildrenTakeOver::held` and applied
by `activate_selected_subtree` (`TileCacheManager::fill_rendered_tile`);
`activate_rendered_tile` resets it. Held members only ever appear at the far
edge of the view (they are revealed past the horizon), outside the shadow
cascades, so the shadow/depth materials carry no matching cut — revisit this if
shadows are ever extended to the horizon. The memory budget's
prefetch eviction (`enforce_memory_budget`) respects the same idea from the other
side: a `prefetched` tile is only speculative while the traversal no longer
visits it, and the traversal clears the flag on every non-hidden child it
touches — a hidden group member destroyed under the view comes back as a fresh
node with no mesh and no DEM, and the group collapses to a coarse ancestor.

Three subtleties make terrain + imagery work together:

- **Upsample first, fetch later.** A tile that meets SSE but has no DEM of its
  own does not wait for the network: if any ancestor holds real data it is
  **upsampled** from that ancestor immediately (`UpsampleAncestors::source`
  picks the nearest real-data ancestor, falling back to the nearest upsampled
  one; one task covers every level in between). For raster DEM that is the
  ancestor's own landed DEM, which the worker resamples, so an ancestor counts
  before its mesh is built; quantized mesh clips the ancestor's mesh, so it
  needs one built from its own data.
  The source may sit at most `MAX_UPSAMPLE_DEPTH` (2) levels up: clipping or
  resampling an ancestor many levels up yields a near-flat patch at an
  interpolated height, which a ground-level camera sees as terrain floating
  above (or sunk below) the real surface until the tile's own DEM lands. A
  tile whose nearest real-data ancestor is farther up is not renderable, so
  the ladder below fetches real DEMs on the way down; the bound is lifted
  only where no DEM of the tile's own will ever land — the overscale band and
  a failed DEM request (`TerrainTile::is_upsample_depth_bounded`). Those two
  never fetch a DEM that would replace the mesh they first got, so the tile
  records the level it was built from (`TerrainTile::upsample_source_z`) and,
  while it is on screen, the traversal flags it for a rebuild from a nearer
  real-data ancestor (`TerrainTile::has_stale_upsample_source`; `transfer_mesh`
  picks the flag up and upsamples again). The levels above turn real one at a
  time, so a rebuild is spent only on a source that brings the tile within the
  bound, on a jump of at least `MAX_UPSAMPLE_DEPTH` levels, or on the last
  source the tile will ever get: every tile between it and the tile is in the
  band or failed its request. Without the rebuild the tiles directly under a
  ground-level camera keep a clip of a z12 surface while their parent already
  shows z17 terrain, which reads as a tile-sized plane floating above (or sunk
  below) the ground. The nearest level that can still hold real data for such
  tiles is usually covered by them, and a covered tile is never an SSE leaf or
  activated, so nothing else fetches its DEM: the traversal fetches it for any
  covered tile with a child in the band or with a failed request
  (`prepare_covered_anchor`). A quantized-mesh anchor is also spawned, hidden,
  once its data lands, since its descendants clip its mesh.
  The traversal hands the nearest such ancestors down the recursion
  (`UpsampleAncestors::extend_with`), so readiness costs O(1) per tile;
  only the task dispatch walks the quadtree (`TerrainTile::find_upsample_source`),
  and only it allocates the tile's terrain-data placeholder. A child is spawned
  as soon as *some* ancestor holds real data (not necessarily its parent), so
  one traversal spawns every level below a shown tile and they all build in
  parallel, nearest first; the swap still applies top down, group by group, so
  the coarse ancestor covering a region revealed by a zoom-out is replaced
  after one round trip rather than one per level. Quantized-mesh tiles clip the ancestor's TIN down along the quadrant
  path (an upsampled ancestor works as a source too); raster-DEM tiles instead
  resample the ancestor's DEM pixels bilinearly and mesh them with martini
  at the tile's own level, so the upsampled tile looks like a lower-resolution
  real tile rather than a copy of the ancestor's coarser simplification. A
  rejected DEM request (rate limiter) only drops the requester; the tile keeps
  its terrain data and upsampled mesh and retries next frame. The SSE leaf
  fetches its own DEM without waiting to be activated, in parallel with its
  upsample: the upsampled mesh is only a stand-in, and waiting for every
  group above it to swap in first would just delay the replacement.
  Intermediate levels never meet SSE and fetch only once they are actually
  on screen (activated) with their children still building, so an upsample
  chain does not fetch every level it passes. Both wait out
  `STAND_IN_FETCH_DELAY_MS` (200 ms) of consecutive traversals while their
  stand-in covers them (`TerrainTile::dem_wanted_since`): a camera flight
  drops its transient leaves and briefly shown levels within that time, so
  they never fetch. With a static camera, waiting tiles do not force a
  traversal every frame: they record the earliest due time in
  `TileCacheManager::retraverse_at`, and `update_terrain` traverses once
  when it passes. A leaf with nothing to upsample from fetches at once.
  When the DEM lands, `transfer_mesh` rebuilds the mesh from real data and
  rewrites the tile's `Mesh` in place, reported through the geometry-only
  `mesh_geometry_replaced` event (not `mesh_updated`, whose handler rebinds
  textures and drapes and would blank the tile for a few frames) — the web side
  rebuilds the geometry under the same `TileMesh`, keeping its material and
  handle-keyed drape state. The exception is
  zoom-out: a tile whose children are on screen already shows finer data than
  any ancestor could give, so it waits for its own DEM instead — unless that
  request already failed (a failed request is never retried), in which case it
  upsamples after all. Because the
  terrain reaches its SSE level right away, clamp-to-ground vector layers can
  be baked onto the right-sized terrain tiles from a parent vector tile without
  ever showing a magnified parent.
- **Upsampling to follow imagery.** A terrain tile keeps subdividing past its own
  data's max zoom by **upsampling** (`overscaled_max_zoom`; both bounds are
  inclusive, so `max_zoom` is fetched and the band starts one level below). This
  is what lets fine raster (e.g. OSM z23) sit on coarse terrain (e.g.
  quantized-mesh z18): the terrain geometry is subdivided to z23 so there is a
  surface to drape the z23 texture onto. Keeping the terrain subdivided to the
  finest raster layer's depth also keeps the N:M overlap small (≈1 raster tile
  per terrain tile).
- **Geometry-first rendering.** A terrain tile is "ready" to render as soon as
  its **geometry** is ready — it does not wait for textures. Textures are
  requested lazily and pulled in as they arrive (see below). Terrain-side
  texture readiness (`is_texture_ready`) therefore only gates on **hillshade**,
  which is terrain-owned.

The mesh itself is built off the main thread: `transfer_mesh` spawns a worker
task for every newly selected tile — an upsample from the nearest ready
ancestor when the tile has no DEM yet, a construct from the DEM bytes otherwise
— and moves the result onto a `TileMeshMarker` entity. A `Rendered` tile
re-enters `transfer_mesh` only when flagged `RemeshPending`: by
`mark_landed_dem_for_remesh` when its own DEM lands under an upsampled mesh
(a construct), or by the traversal for a stale upsample source (a fresh
upsample). The result is written into the existing `Mesh` instead of a new
entity, and that rewrite waits until the web side has reported the mesh
prepared: until then its queued `mesh_added` still names the buffers the
rewrite frees. The flag stays exactly while a task it started is in flight.
A lost task leaves a tile that already shows a mesh on that mesh; a lost
upsample also makes the tile fetch its own DEM instead (`upsample_failed`),
except in the overscale band, where it is retried.
A run of `transfer_mesh` visits only the tiles with something to do
(`TerrainMeshVisits`): newly selected, flagged `RemeshPending`, or holding a
task whose result landed or whose failure the platform reported
(`handle_tile_worker_task_failed`; a failure starts a run, as a completion
does). It visits them nearest first by `OrderByDistance`, equal distances in
entity order, so a tile visited after one whose mesh lands in the same run can
be upsampled from it. Tiles waiting on a task in flight cost it nothing.
Horizon-occluded prefetch only meshes tiles whose own DEM has landed (or that
sit in the overscale band): upsampling a hidden tile would cost a second
construct when its `Low`-priority DEM arrives.

```mermaid
sequenceDiagram
  participant T as traverse_terrain
  participant TM as transfer_mesh
  participant W as worker (navara_worker)
  T->>TM: tile selected (no own DEM, ancestor mesh available)
  TM->>W: spawn UpsampleTerrainMesh task (source = ancestor)
  W-->>TM: task completed (geometry)
  TM->>TM: store buffers, spawn TileMeshMarker + Mesh + Material
  T->>T: tile stays the SSE leaf for 200 ms → request_terrain_data() (no wait for activation)
  T->>TM: DEM landed on an upsampled tile
  TM->>W: spawn ConstructTerrainMesh task
  W-->>TM: task completed (geometry)
  TM->>TM: free old buffers, rewrite Mesh + transform in place, re-cost
```

## Raster traversal — lenient LOD

`traverse_raster()` (`crates/navara_tile/src/raster/traverse.rs`) is much
simpler than the terrain traversal because raster tiles own no mesh and are never
drawn directly. Its only jobs are to **select** the right LOD by SSE, **request**
the textures along the path, and keep visited tiles alive so the terrain can fall
back to a parent while children load.

```mermaid
flowchart TD
  A["visit raster tile"] --> M["mark visited<br/>(RasterTileCacheManager)"]
  M --> B{culled?}
  B -- yes --> STOP1["return"]
  B -- no --> RQ["request_raster_texture_fragment()<br/>(idempotent, per regular layer)"]
  RQ --> D{"SSE ≤ max_sse<br/>or beyond max zoom?"}
  D -- yes --> STOP2["stop — detailed enough"]
  D -- "no" --> CH["recurse into 4 children"]
```

There is no "swap" logic and no "all children ready" barrier: the lenient
behaviour ("show the parent while waiting for children") is handled entirely at
**pull time** by walking up to the nearest ready ancestor.

Stale raster tiles (not visited recently) are pruned by `clear_raster_caches`,
which keeps the live set bounded. Visited ancestors stay alive, so a fallback
texture is always available while zooming.

**Borrowing terrain height.** A raster tile owns no geometry, so on its own it
sits flat at sea level. But SSE depends on the camera-to-tile distance, so a
flat tile over elevated terrain measures itself as farther away than it really
is and stops subdividing too early — leaving coarse imagery on a detailed
(upsampled) surface. To avoid this, the raster traversal looks up the tile's
elevation with `terrain_height_for_tile(terrain_qt, exaggeration, coords)` and
calls `update_heights` before computing SSE, horizon culling and frustum
culling, so the imagery refines in step with the terrain. A terrain-mesh change therefore also re-triggers the raster traversal
even when the camera is still.

`terrain_height_for_tile` reads the **`TerrainTileQuadtree`** tiles of the
raster tile's size, directly by coordinates (`encode_quadleaf_handle`, O(1)),
and takes the min/max of their heights, mapped through the
[terrain exaggeration](#terrain-exaggeration). A tile without a mesh is replaced
by its nearest ancestor with one (deeper tiles are never searched), so a
fallback only widens the range. On WebMercator terrain that is the raster
tile's own `x/y/z`; on **Geographic** (quantized-mesh) terrain it is the level
`z - 1` tiles, which share the raster tile's columns and cover it with one or
two rows. Covering the whole raster tile, rather than a point in it, keeps the
range from missing relief the tile spans.

## Min zoom descent

A source has no tiles below its `minZoom`, so a tile below it never counts as
detailed enough: the traversal keeps subdividing it whatever its screen-space
error, and the view shows the source from its first level. The terrain and
raster traversals apply this below the lowest min zoom among the regular
(non-hillshade) raster layers, the vector traversal below its own source's.

Each level of that descent quadruples the tiles under the view, so it is
bounded. `MinZoomDescentBudget` (one per tile cache manager, refilled per
traversal) counts the in-frustum tiles subdivided this way, up to
`DEFAULT_LIMIT`. Once it is spent a tile stays undivided: a terrain tile
renders as the leaf without the source's drape, a raster tile ends the
descent, and a vector tile reports `Culled`. The traversals are depth-first,
so the tiles reached first show the source and the rest of the view goes
without it.

## A layer joining a vector source

Vector layers with the same source share one quadtree, one cache manager and
one rendered tile per handle, which holds the features of all of them. A
tile's data is freed once its features are built, so a layer added later needs
it fetched again.

The tiles already in use stay as they are, drawn and draped, while each gets a
**supplement** (`TileSupplement`): a rendered-tile entity of its own that
fetches the tile's data, builds only the added layers, and hands their features
to the tile once the frontend has rendered every one of them. The traversal
does not see a supplement; `supplement_source_tiles` starts them and
`advance_supplements` moves them on, before `update_tiles`:

```mermaid
stateDiagram-v2
  state "Waiting for the data" as Requested
  state "Building the added layers" as Building
  state "Left without them" as Failed
  [*] --> Requested: a layer joins the source
  Requested --> Building: the data arrives
  Requested --> Failed: the fetch fails
  Building --> [*]: every feature is rendered, they join the tile
```

- Its request takes a slot like a tile's (`filter_requestable_data_requester`)
  and waits while the load gate is closed.
- Layers added before the data arrives share the supplement; one added later
  gets its own.
- Its cost is charged to its own entity and moves to the tile with the
  features.
- Deleting its last layer, or destroying the tile, cancels it.
- A tile with an unfinished or failed supplement is destroyed when it leaves
  the view, never pooled, and the tiles pooled when a layer joins are destroyed
  at once: a revisit builds them with every layer.

## Joining the two — the pull

When `update_mesh_material` (`crates/navara_tile/src/tile/system.rs`) builds a
terrain tile's material, it resolves each layer. Every branch emits **at most
one composite slot per shown layer**, walking `raster::slotted_layers` (the
sorted layers minus those with `show: false`; a hidden layer takes no slot).
The slot index is the push order, while the per-layer arrays
(`hillshade_entity_ids`, `layer_parents`, the raster tiles' fragments) stay
indexed by the sorted-layer index:

- **hillshade layers** → from the terrain tile's own `hillshade_entity_ids`
  (with the terrain-side parent fallback),
- **regular raster layers on WebMercator terrain** → **pulled** from the raster
  quadtree by `resolve_raster_texture()`
  (`crates/navara_tile/src/raster/resolve.rs`). The drape is same-scheme, so it
  is 1:1 by construction: the slot binds the terrain tile's own identity WM
  tile, or its nearest loaded ancestor while that loads. Never reprojects.
- **regular raster layers on Geographic terrain** (elevation heatmaps included)
  → a **baked slot**: the material carries no fragment at all
  (`layer_fragments = None`, identity UV, `layer_reproject = true`). The N:M
  overlap is resolved by a separate per-terrain-tile pull
  (`getRasterTileStates` → `resolve_raster_tile_states`) and the overlapping WM
  tiles are baked into **one render target per layer** on the TypeScript side —
  mirroring the texturized-vector drape
  ([VECTOR_TILE_DRAPING.md](VECTOR_TILE_DRAPING.md)).

### WebMercator terrain: the direct resolve

```mermaid
sequenceDiagram
  participant UMM as update_mesh_material
  participant RES as resolve_raster_texture
  participant RQT as RasterTileQuadtree
  participant MAT as RasterTileInternalMaterial
  UMM->>RES: wm_zoom_for_lng_span(extent) → target_z (the tile's own zoom)
  RES->>RQT: nearest loaded tile (self or ancestor)
  RQT-->>RES: (entity, coords)
  RES-->>UMM: Option{ entity, uv_transform, raster_extent }
  UMM->>MAT: one slot: fragment + uv_transform, layer_reproject = false
```

`wm_zoom_for_lng_span(lng_span, max_zoom)` picks the WM zoom whose tiles match
the terrain tile's longitude span (`z ≈ round(log2(2π / span))`) — for
WebMercator terrain that is the tile's own zoom, so this is the historical
identity lookup. A tile whose own texture isn't loaded climbs to its nearest
loaded ancestor, carrying a `uv_transform` sub-rect
(`uv_rect_from_extents`, `navara_geometry::tile`). This ancestor fallback is
why decoupling render-readiness from texture-readiness never produces a blank
tile — there is almost always _some_ ancestor texture to show while the exact
tile loads. `uv_rect_from_extents` is computed in geographic lng/lat, which is
exact when both sides share the scheme, so `layer_reproject` is `false` and the
composite shader's reprojection branch is skipped entirely.

### Geographic terrain: the baked resolve

One Geographic terrain tile overlaps **several** WM raster tiles (N:M, growing
toward the poles). Formerly each overlapping tile consumed one composite
material slot, splitting a fixed slot budget across the draped layers — with
3+ layers each coarsened to a single tile, and the per-tile slot count could
still overflow the GPU sampler budget. Now the overlap never reaches the
material: the web bakes every overlapping tile of a layer into that layer's
**one** render target, so a layer costs one slot no matter its overlap, and the
overlap budget (`RASTER_DRAPE_OVERLAP_BUDGET`, 5) is **per layer** rather than
divided across layers.

The pull is a second, revision-gated WASM boundary:

```mermaid
sequenceDiagram
  participant TS as web (BakedRasterDrapeResolver)
  participant ECS as get_raster_tiles (navara_ecs)
  participant SNAP as RasterBakeSnapshot
  participant RES as resolve_raster_tile_states
  TS->>TS: rasterRevision() changed?
  TS->>ECS: getRasterTileStates(terrain handle)
  ECS->>SNAP: sorted baked layers + loaded-fragment set
  ECS->>RES: resolve per layer (overlap, walk-up, dedup)
  RES-->>TS: flat [{ layer_ordinal, fragment, mercator uv, reproject band }]
```

- **`resolve_raster_tile_states`** (`raster/resolve.rs`) is a pure function
  over the quadtree (unit-testable without an `App`). Per baked layer it picks
  `target_z = wm_zoom_for_lng_span(span, source max_zoom)`, enumerates
  `overlapping_tiles_within_budget` (coarsening the zoom until the count fits
  the per-layer budget), climbs each gap to its nearest loaded ancestor
  (deduplicated — a shared ancestor is baked once), and emits one
  `ResolvedRasterTileState` per source tile. The UV affine is **Mercator**
  (`uv_rect_from_extents_mercator`) because it frames the offscreen **bake**
  camera, not the composite paste.
- **Ordinal pairing.** `layer_ordinal` is the layer's position among the baked
  (shown, non-hillshade) layers in sorted order. `update_mesh_material` emits
  its k-th fragment-less baked slot from the same `slotted_layers` list and
  non-hillshade filter, so the web pairs slot k with ordinal k without any id
  plumbing. `snapshot_raster_bake_inputs` MUST walk the same list. `show` is
  part of the bake fingerprint, so toggling it bumps the revision and both
  sides re-pair in the same frame. An unloaded layer leaves a hole rather than
  shifting the ordinals after it.
- **`RasterResolveRevision`** (mirrors `VectorResolveRevision`) gates the
  per-tile pull: it bumps on fragment load completions, bake-relevant layer
  changes, raster tile destruction (cache prune / memory eviction), and globe
  scheme flips — **not** on camera movement (an existing tile's resolve depends
  only on the loaded-fragment set; bumping per traverse made every visible tile
  re-resolve every frame, an FPS killer). Layer changes are filtered through a
  **bake-config fingerprint** (hillshade/heatmap flags, `show` + source id,
  kept on `RasterTileCacheManager`) so opacity/color mutations — e.g. a
  per-frame opacity animation — don't bump. The web reads `rasterRevision()` once per
  frame and skips `getRasterTileStates` while it is unchanged.
- **`RasterBakeSnapshot`** caches the resolve inputs (the sorted baked-layer
  list + the loaded-fragment set), refreshed by `snapshot_raster_bake_inputs`
  only when the revision changed, registered at the end of the raster chain so
  every same-frame bump (traverse, prune, eviction) is captured.
  `get_raster_tiles` runs per visible terrain tile, so it must only read
  resources and walk the quadtree — re-scanning fragments and re-sorting layers
  per tile per frame was the cost this removes. The snapshot stays empty on
  non-Geographic globes (nothing bakes there).

A baked slot's identity UV plus `layer_reproject = true` and the tile-wide
`terrain_lat_range = [south, north]` (radians) tell the composite shader to
remap the latitude axis through Mercator per fragment — the baked render target
spans the terrain tile's Mercator-projected extent. The bake and paste are
continued in [TILE_TEXTURE_COMPOSITING.md](TILE_TEXTURE_COMPOSITING.md).

## Texture fragment ownership

Both pipelines spawn texture-fragment entities that carry a
`TileTextureFragmentMarker(handle)`. The handle indexes **different quadtrees**
depending on the pipeline, so the two are kept apart by component type rather
than by the marker alone:

| | Component | Marker handle indexes | Rate-limited by |
| --- | --- | --- | --- |
| Raster texture | `TextureFragment` | `RasterTileQuadtree` | `filter_requestable_raster_texture_fragment` |
| Hillshade | `DataRequester` (+ `HillshadeTextureMarker`) | `TerrainTileQuadtree` | `filter_requestable_hillshade_data_requester` |

Each rate limiter clears rejected slots against its **own** quadtree. Mixing them
up (interpreting a raster handle against the terrain quadtree) corrupts unrelated
tiles, so the queries are scoped precisely: the raster filter matches
`With<TextureFragment>`, the hillshade filter matches `With<HillshadeTextureMarker>`.

## Scheme support

Both cases pick their zoom with `wm_zoom_for_lng_span` and fall back through
the same ancestor walk-up, but they drape through different material paths:

```mermaid
flowchart LR
  subgraph Same["WebMercator terrain (1:1, direct)"]
    A["resolve_raster_texture()<br/>single identity/ancestor tile<br/>fragment bound straight to its slot<br/>no reprojection"]
  end
  subgraph Cross["Geographic terrain (N:M, baked)"]
    B["resolve_raster_tile_states()<br/>→ N WM tiles per layer (per-layer budget)"]
    C["web bakes them into ONE render target per layer<br/>(mercator affines frame the bake camera)"]
    D["slot: identity UV + layer_reproject<br/>→ shader reprojects latitude (Mercator)"]
    B --> C --> D
  end
```

- **WebMercator terrain** (including WebMercator quantized-mesh) and
  terrain-less raster maps resolve to the single tile at the terrain tile's own
  coordinates — the historical identity lookup, with ancestor fallback.
  `layer_reproject` is `false`, so the shader's reprojection branch is skipped
  entirely.
- **Geographic terrain** (the quantized-mesh default) overlaps several
  WebMercator raster tiles per layer. The resolved set (capped **per layer** by
  `RASTER_DRAPE_OVERLAP_BUDGET`) is mosaicked into the layer's render target;
  the composite shader corrects the latitude non-linearity per fragment. The
  web picks the baked resolver once at tile-mesh creation from
  `Globe.isGeographicTiling` — a runtime scheme flip drains and rebuilds every
  tile, and bumps `RasterResolveRevision` so a stale snapshot cannot survive
  the flip.

> **Polar caps.** WebMercator imagery stops at ~±85.05° while Geographic terrain
> reaches ±90°. `web_mercator_overlapping_tiles` clamps a polar extent onto the
> band-edge tile row, `uv_rect_from_extents_mercator` clamps the bake framing
> onto the WM band (a fully-polar tile becomes a minimal sliver hugging the
> edge), and the composite shader stretches the band-edge imagery row across
> the cap, so the surface near the poles is covered rather than blank.

## Terrain exaggeration

The terrain layer owns the exaggeration (`TerrainMaterial::exaggeration` /
`exaggeration_relative_height`). `sync_terrain_exaggeration` mirrors it every
frame into the `TerrainExaggeration` resource (`navara_tile_component`), the
single value the engine reads; it is the identity without a terrain layer. A
change, and the first frame, emits `terrain_exaggeration_updated`, on which the
web side sets the shared uniforms (`uTerrainExaggeration`,
`nvrHorizonMinHeight`) and rebuilds the tile bounds; heights the web side needs
exaggerated go through the exported pure function `exaggerateTerrainHeight`
(`navara_wasm/src/terrain.rs`) with that uniform's value, rather than a JS copy
of the formula. It scales the rendered terrain:
`h' = (h - relative_height) * scale + relative_height`, with `scale >= 0`
(a negative input is clamped). It is applied in exactly two places, and
everything else keeps unexaggerated heights:

- **The GPU displaces vertices.** Terrain meshes carry a per-vertex
  `terrainHeight` attribute (`Mesh::heights` plus `Mesh::skirt_heights`; a flat
  tile has no `heights` and the web side uploads zeros). The tile material and
  the shared terrain shadow-depth material move each vertex along the geodetic
  surface normal by `exaggerate(h) - h` from the shared `uTerrainExaggeration`
  uniform, and a quantized-mesh vertex normal gets its tangential part scaled
  by `scale`. A skirt vertex holds its edge vertex's height minus the skirt
  height, so skirts lengthen with the exaggeration and keep covering LOD cracks,
  which grow by the same factor. Changing the exaggeration therefore never
  remeshes, and must reach neither `Globe` nor the live tile materials: either
  change emits `mesh_updated` for every mesh, which rebinds drapes and blanks
  tiles (`update_terrain_layer` only touches a material when one of its render
  fields differs).
- **The CPU maps heights wherever they must agree with the drawn surface.**
  `TerrainTile` builds `bounding_region`, `sse_bounding_region` and `aabb`
  from its raw `max_height`/`min_height` through the exaggeration it last saw
  (`TerrainTile::exaggeration`), and the traversal syncs that copy on every
  visit (`begin_traverse_terrain` → `set_exaggeration`), so frustum and horizon
  culling and the SSE distance follow the raised surface while the geometric
  error stays unscaled. A relative height sinks low terrain below the
  ellipsoid (scale 5 around 2000 m puts the sea at -8000 m), where the
  ellipsoid would hide tiles that are in view, so horizon culling tests each
  tile against the ellipsoid shrunk by its `bounding_region.minimum_height`
  when that is negative (`Tile::is_occluded_by_horizon`, the occludee point
  computed against the same shrunk ellipsoid). The camera's zoom/translate
  floor (`CameraController::minimum_zoom_distance`, a distance from the
  globe center) is lowered so the camera can reach every drawn sea floor:
  with a terrain layer that has data (not the flat ellipsoid layer),
  `sync_camera_surface_floor` sets
  `CameraController::surface_floor` to the deepest ground the terrain can
  draw (`TerrainExaggeration::min_surface_height`), and without one to the
  displaced sea level, when below 0. Reducing the exaggeration raises the floor without moving the
  camera, so translate and follow-zoom keep accepting moves away from the
  globe center below it (`CameraController::sinks_below_floor`), as zoom does.
  The atmosphere's ground (`Atmosphere.ellipsoid`, shared by every takram
  consumer: aerial perspective, sky, stars, sun light, sky light probe,
  clouds) is WGS84 with its radii moved to the exaggerated sea level, so
  sunk terrain stays above it; `Atmosphere._update` changes the radii in
  place, and aerial perspective and clouds reassign it every frame because
  their setters copy it.
  Ground-clamped points, billboards, text and polylines are horizon-culled
  against the ellipsoid shrunk by `TerrainExaggeration::horizon_minimum_height`
  (the exaggerated sea level, when below 0), so features seen across sunk
  ground are kept. The GPU (`nvr_horizon_culled` reading the shared
  `nvrHorizonMinHeight` uniform) tests the drawn position, and scales that
  ellipsoid down further to pass through the point or the camera when either
  lies below it, so features on ground deeper than the sea level (bathymetry,
  or land a relative height sinks) are not hidden by the ellipsoid they are
  under, and a camera below it culls at its own tangent plane, as the CPU
  occluder does. The CPU pre-check for clamped points (`is_point_visible`),
  which runs before their terrain height is known, tests the anchor (without
  the height offset, like the GPU) at the highest possible ground
  (`MAX_TERRAIN_HEIGHT` exaggerated) against the ellipsoid shrunk to the
  lowest (`MIN_TERRAIN_HEIGHT` exaggerated), so it never drops a point the
  GPU would keep. `terrain_height_for_tile` (raster/vector
  SSE, falling back to the exaggerated height 0 where no terrain is rendered),
  `compute_terrain_height_at_point` (`sampleTerrainHeight`, height observers,
  the camera's collision detection and the surface its zoom, tilt and
  rotation fall back to, `sample_camera_ground`),
  `compute_terrain_height_by_tile_handle` (clamped points, text, billboards),
  `terrain_height_range` (`sampleTerrainHeightRange`, range observers) and
  `sample_terrain_height_within_extent` (non-draped clamped polylines,
  whose caller pads the range into the extruded volume) return exaggerated
  heights. On a change the terrain, raster and vector
  traversals rerun, and the observer and clamp systems recompute, from
  `Res<TerrainExaggeration>::is_changed`. The drawn surface at the center of
  the view (`measure_view_surface`) reads heights through
  `compute_terrain_height_by_tile_handle` too, compares them with the tiles'
  height ranges exaggerated, and measures again when the exaggeration
  changes.

Raw everywhere else is the invariant that makes this safe: worker-built
positions, the `heights` buffers upsampling rebuilds positions from,
`TerrainData::current_*_height`, `TerrainTile::max_height`/`min_height` (and so
`Tile::max_height()`, which children inherit) and `Mesh::aabb`. An exaggerated
value in any of them would be exaggerated a second time. The web side widens
the raw `Mesh::aabb` by the largest displacement over the height range the
geometry spans (`Mesh::min_height`/`max_height`, which a pole cap widens to
height 0) for three.js culling (`exaggeratedTerrainBounds`) and redoes it on
every change. `sampleTerrainMostDetailed` decodes tiles in JS, so `ThreeView`
exaggerates its result itself (`getTerrainExaggerationForSource`). With several
terrain layers, the engine and this lookup both use the first `TerrainLayer`
a query yields; a source it does not render is sampled unexaggerated.

## Key files

| Concern | Path |
| --- | --- |
| Terrain tile | `crates/navara_tile_component/src/terrain_tile.rs` |
| Terrain height for a raster/vector tile | `crates/navara_tile_component/src/terrain_tile.rs` (`terrain_height_for_tile`) |
| Raster tile | `crates/navara_tile_component/src/raster_tile.rs` |
| Tiling scheme / extents | `crates/navara_core/src/tiles.rs` |
| Cross-scheme overlap | `crates/navara_core/src/tiles.rs` (`web_mercator_overlapping_tiles`, `web_mercator_lnglat_to_world_pos`) |
| Cross-scheme UV rect | `crates/navara_geometry/src/tile.rs` (`uv_rect_from_extents`) |
| Terrain traversal | `crates/navara_tile/src/tile/traverse.rs` |
| Raster traversal | `crates/navara_tile/src/raster/traverse.rs` |
| Raster texture request | `crates/navara_tile/src/raster/request.rs` |
| Pull / resolve | `crates/navara_tile/src/raster/resolve.rs` (`resolve_raster_texture`, `resolve_raster_tile_states`, `RASTER_DRAPE_OVERLAP_BUDGET`) |
| Baked-resolve gate + snapshot | `crates/navara_tile/src/raster/mod.rs` / `raster/system.rs` (`RasterResolveRevision`, `RasterBakeSnapshot`, `snapshot_raster_bake_inputs`) |
| Baked-resolve wasm boundary | `crates/navara_ecs/src/lib.rs` (`get_raster_tiles`, `raster_revision`), `crates/navara_wasm/src/raster_tile.rs` (`getRasterTileStates`, `rasterRevision`) |
| Mercator bake-camera UV | `crates/navara_geometry/src/tile.rs` (`uv_rect_from_extents_mercator`) |
| Material drape (one slot per shown layer) | `crates/navara_tile/src/tile/system.rs` (`update_mesh_material`) |
| Hillshade request | `crates/navara_tile/src/texture_fragment/helpers.rs` |
| Plugin / system order | `crates/navara_tile/src/lib.rs` |
| Layer joining a vector source | `crates/navara_vector_tile/src/tile/supplement.rs` |
| Terrain exaggeration | `crates/navara_tile_component/src/terrain_exaggeration.rs`, `web/navara_three/src/mesh/tile/terrainExaggeration.ts`, `shaders/glsl/chunks/terrain_exaggeration_pars_vertex.glsl` |

## WebMercator polar geometry

Band-edge WebMercator terrain tiles extend from ±85.05° to the poles through
`add_pole_extension`. Flat tiles, raster-DEM construction and upsampling, and
WebMercator quantized-mesh construction and upsampling all append these caps
after optional skirts. Geographic terrain already reaches ±90°.

The helper shares the main mesh's boundary indices and adds height-zero rows
at 86°, 87°, 88°, 89°, and 89.6°, followed by one pole vertex per cap. Fixed
latitudes keep neighboring tiles' meridian edges aligned across zoom levels.
UVs remain pinned to the tile's north or south texture row, so all draped
textures stretch their existing edge row without shader changes or extra fetches.

Cap data lives in the separate skirt buffers. It is excluded from shadow depth
and `CachedMeshHandle`, so upsampling only processes the original terrain mesh;
each child builds its own extension. Worker task parameters carry the north and
south flags detected on the main thread.
Rendered tiles can retain task handles after a worker failure or cancellation
has despawned the task, so cleanup consumes them through `Commands::get_entity`
plus `try_insert(Deleted)`, which tolerates both an already-removed task and a
despawn queued earlier in the same frame.

Each polar tile builds its full-length wedge in its own RTC frame, and the pole
sits about 553 km from any tile origin at z >= 8, where the f32 ulp is 6.25 cm.
Neighbouring wedges therefore disagree by one to two centimetres along the
shared meridian and at the apex — radial cracks converging on the pole that no
choice of origin removes. `add_pole_extension` closes them geometrically: it
hangs a skirt curtain down the wedge's two meridian edges, found by
`compute_boundary_edges` on the cap indices minus the edges whose endpoints are
both main-grid seam vertices. The apex is where those two edges meet and needs
no separate treatment. The RTC origin itself is derived from the *unextended*
extent, so the terrain grid keeps its precision and only the cap pays the
distance.

The cap is textured by the tile's own compositor atlas
(`compositor.acquireOutputs(handle)`) plus the per-slot hillshade, water, and
effect uniform arrays, so it cannot be moved to a standalone pole-centred mesh
without reimplementing the whole drape and appearance path. Caps stay per-tile
and close their seams geometrically.

Terrain AABBs and bounding regions extend to ±90° and include height zero,
including after DEM height updates. Horizon culling uses this bounding extent.
The screen-space error is the exception: `TerrainTile::calc_distance_from_camera`
measures against `sse_bounding_region`, the *unextended* extent, for polar tiles.
A cap is identical at every zoom, so subdividing adds no cap detail; letting the
pole-reaching bounds drive refinement made a camera near the pole refine the top
tile row to max zoom. The original tile extent still defines mesh UVs and
texture selection. Cap surfaces have no DEM elevation; RTC rounding and
corner-height differences across DEM zoom levels can leave small residual cracks.

Raster DEMs end their polar coverage inside the Mercator band (Mapterhorn at
about 85.02°) and encode the rows beyond it as exact 0 m; the covered row next
to that band is resampled against the fill and holds only a fraction of the
true height. Every WebMercator DEM tile whose polar edge lies within the outer
0.15° of the band (`polar_nodata_sides`, any zoom, not only the band-edge row)
is corrected when its bytes land: `fill_polar_dem_nodata`
(`crates/navara_tile/src/terrain/nodata_system.rs`) rewrites the shared buffer with the last
fully covered row copied over the zero rows and the blended row, so the terrain
mesh, height sampling, and the hillshade normal map all meet the cap at the real
height instead of a cliff or a ridge line.
A tile that lies entirely past the coverage (deep zoom, last tile row) has no
row to copy and takes a nearest-neighbour copy of the matching region of its
nearest ancestor with covered data, so the fix stays in the bytes and survives
requester re-creation. The correction never touches requester status: failed
requesters are re-created as Success from the shared cache, and a failed
hillshade requester is never "ready".
