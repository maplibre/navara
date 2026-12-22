# Declarative API — Sources, Layers, Materials

The core design: a **Source** describes _where and how data is fetched_; a **Layer** describes _how it renders_. One source can feed many layers — tile fetches and caches are deduplicated, and you can restyle without refetching.

## Source ↔ Layer ↔ Material compatibility

| Layer type | Accepts sources                | Material blocks                                     |
| ---------- | ------------------------------ | --------------------------------------------------- |
| `vector`   | `geojson`, `vector-tile`       | `point`, `billboard`, `text`, `polyline`, `polygon` |
| `raster`   | `raster-tile`, `raster-dem`    | `raster`, `hillshade`, `elevationHeatmap`           |
| `terrain`  | `raster-dem`, `quantized-mesh` | `terrain`                                           |
| `3d-tiles` | `3d-tiles`                     | `model`                                             |

## Basic pattern

```typescript
import { Color } from "@navaramap/three";

const imagery = view.addSource({
  type: "raster-tile",
  url: "https://example.com/{z}/{x}/{y}.png",
  maxZoom: 19,
});
view.addLayer({ type: "raster", source: imagery });

// Vector layer with multiple materials — each block styles one geometry kind:
view.addLayer({
  type: "vector",
  source: vectorSource,
  point: { color: new Color().setHex(0xff0000), size: 10 },
  polyline: { color: new Color().setHex(0x00ff00), width: 2 },
  polygon: { color: new Color().setHex(0x0000ff), opacity: 0.5 },
});
```

Layer material `color` fields take the `Color` class from `@navaramap/three` (`new Color().setHex(...)` / `.setStyle("#00aaff")`), not raw hex numbers — raw numbers only work in mesh Descriptor configs. The constructor takes the same forms, `new Color(r, g, b)` (sRGB, 0–1, unlike three's `Color`, which reads linear values) / `new Color(0xff0000)` (an integer in 0..0xffffff) / `new Color("#00aaff")`; no arguments is white, and any other form, a non-finite component or an out-of-range hex throws a `TypeError` (the setters do not validate). For one-off inline data, a `geojson` **source** accepts a `data` field (a GeoJSON object) instead of a URL; layers themselves always reference a source.

Vector material options and gotchas (sizes, `clampToGround`, `geometryTypes`, dashes): [vector-styling.md](vector-styling.md). Labels and icons: [labels-and-sprites.md](labels-and-sprites.md).

## Terrain

```typescript
const dem = view.addSource({
  type: "raster-dem",
  url: DEM_URL,
  maxZoom: 14 /*, elevationDecoder */,
});
view.addLayer({ type: "terrain", source: dem }); // add BEFORE the raster basemap draped over it
view.addLayer({ type: "raster", source: imagery });
```

Quantized-mesh terrain uses `type: "quantized-mesh"` sources (or `CesiumIonPlugin` for Cesium Ion assets). DEM sources can also feed `raster` layers with `hillshade` or `elevationHeatmap` materials.

- **`terrain: { show: false }` hides the globe surface, not the heights.** The tile meshes stop drawing, and with them the raster layers, hillshade and draped (`clampToGround`) polygons/polylines rendered onto them. Terrain data keeps loading, so `clampToGround` points/billboards/text and terrain sampling still follow the terrain. To flatten the surface instead, `layer.delete()`: it drops to the ellipsoid and draped raster layers re-drape automatically.
- **Hidden raster layers do not count toward the draped layer limit.** Only a device-dependent number of layers can be draped on the terrain at once; past it the topmost are dropped with a `Too many layers draped on the terrain` console error. A raster layer with `raster: { show: false }` takes no slot, so switch basemaps by toggling `show` on layers kept added. Details and planned changes: https://github.com/maplibre/navara/issues/1039.

## Elevation heatmap

- **`raster` sets visibility and opacity for `hillshade` and `elevationHeatmap` too.** Neither material has an `opacity`: `raster: { opacity: 0.5 }` makes the heatmap semi-transparent and fades the hillshade (0 = shaded as without it), and `raster.show: false` hides either. `raster.color` tints imagery only. A layer with both `hillshade` and `elevationHeatmap` draws only the hillshade.
- **`elevationHeatmap`: colors come from a per-layer RGBA `colorMap`.** The material itself is unlit and needs no terrain layer or lights; each layer's `colorMap` property supplies the colors as a flattened RGBA Float32Array (`ColorMap.flatten()` produces it with alpha 1; a length that is not a multiple of 4, e.g. an old flattened RGB array, is rejected with a warning and the layer falls back to grayscale, but an RGB array whose length happens to be a multiple of 4 is silently misread). Entries are evenly spaced over `minHeight`..`maxHeight`; for unevenly spaced stops (e.g. a MapLibre-style color ramp) pass `colorStops` (ascending meters, one per entry), which places each color exactly and makes min/max/logarithmic irrelevant to the colors. `layer.update()` and `view.updateLayerById()` both update a colorMap; an update that omits `colorMap`/`colorStops` keeps the current values, and an explicit `colorMap: undefined` switches back to grayscale.

## 3D Tiles feature ID sets

A 3D Tiles 1.1 tile can identify geometry at several levels at once (`EXT_mesh_features` sets, e.g. buildings + their parts), each set with its own property table. **By default each primitive reads only its first set**, with flat properties (CesiumJS's default). To read more, name them on the source:

```typescript
view.addSource({
  type: "3d-tiles",
  url,
  featureIdLabels: ["building", "part"],
}); // or "all"
```

- A set is named by `label`, or `featureId_N` (index in the primitive's `featureIds`) when unlabeled. The labels live only in each tile's glTF (not `tileset.json`): read them from `featureCreated`'s `content.featureIdSets` (`{ label, featureCount }[]`, every declared set whatever is selected).
- With `featureIdLabels`, properties are **nested per label even for one set** (`properties.building.height`); `readFilteredFeatureProperties` keys are `"<label>"` (the set's row) or `"<label>.<property>"`.
- Features are those of the set with the most features; the other sets' rows ride along. Sets must nest (crossing sets warn and read the first vertex's row); a feature ID _texture_ set works only alone.
- `EXT_instance_features` is not read while `featureIdLabels` is set. A label means the set indexing its first declaration's table; a primitive whose same-label set indexes another table lacks it. `source.update({ featureIdLabels })` reloads the tiles; `[]` = the default (first set per primitive, flat), so `update({ featureIdLabels: [] })` returns to it, while omitting the key keeps the value.

## Update / delete semantics (easy to get wrong)

- **Updates are partial merges:** `Layer.update()`, `Source.update()` and mesh/effect/light handle `.update()` all merge into the current config — omitted materials and omitted fields within a material are preserved (verified: `layer.update({ point: { color } })` keeps `size`/`clampToGround`). Note: `Layer.update()`'s JSDoc says "the entire configuration is replaced" — that text is outdated; trust the merge behavior shown in its own `@example`.
- `source.update(config)` — **partial merge**: omitted fields are preserved. Updating a source **resets and reloads every layer** referencing it (terrain re-meshes).
- `source.delete()` — reference-counted: returns `false` and removes nothing while any layer references the source. Delete referencing layers first, or `update()` the source to swap data in place.
- Handles expose `id`; `view.deleteLayerById(id)` / `updateLayerById` variants exist for id-based management.
- Render order = the order layers were added.
- **Inline GeoJSON `data` does not reload via `source.update()`** (verified 2026-08: readouts driven from the same code ran, but the rendered features never changed; URL-based sources do reload). Re-pointing the existing layer at a fresh source also failed to render. The working pattern for dynamic inline data is rebuild both: `layer.delete(); source.delete(); source = view.addSource({ type: "geojson", data }); layer = view.addLayer({...})`. For measurement-style dynamic overlays (a handful of markers + a line), mesh descs are the simpler tool: add/delete `SphereMeshDesc` markers and a `TubeMeshDesc` arc via handles — see `example/pages/examples/api/measure-geodesic`.

## Layer data hierarchy & events

Layer → FeatureSet → Feature → Batch. Feature events fire per FeatureSet, despite the `feature*` names. Which id to key on:

- `featureSetId` (`evaluator.featureSetId`, event params, picks; `bigint`): one rendering unit (e.g. one tile's features of one geometry kind). A reloaded tile gets a new one.
- `featureId` (`FeatureInfo`/picks, `string | number`): the source feature's top-level GeoJSON `id` / MVT id. Stable, shared by every tile piece of the feature, not checked for uniqueness. Always `undefined` for 3D Tiles — use a stable property (e.g. `gml_id`).
- `batchId` (24-bit): the picking id of one rendered piece. Always present and unique among what is rendered, so fine for a transient (hover) highlight. Freed and reused when its feature set is removed, so never keep a selection keyed by it.

```typescript
layer.on("featureUpdated", ({ evaluator }) => {
  /* see feature-evaluator.md */
});
```

Layer events: `featureCreated` / `featureUpdated` / `featureVisibilityChanged` / `featureRemoved` / `tilesetLoaded` / `deleted`. There is no per-layer "loaded" event — `tilesetLoaded` (3d-tiles only) means the root tileset JSON arrived, not its content. To know when everything has finished loading, use the view-level `idle` event (fires after `idleThreshold` ms without tile/data activity).

Feature-set source info: `featureCreated`, picks (`PickedFeature`) and `layer.getFeatureSetContent(featureSetId)` give `content?: FeatureSetContent`, discriminated by `type`; narrow with `content?.type === "3d-tiles"` to read `credit` (glTF copyright) and 3D Tiles metadata `metadata?: { tile?, content?, group? }` (1.1 core or 1.0 `3DTILES_metadata`). Tileset metadata and `schema` in `tilesetLoaded` / `layer.tileset` (`undefined` while a source update reloads). Only the root tileset's `schema`/`groups` are read, as in CesiumJS. `PickedFeature.featureSetId` is a `bigint`, so `JSON.stringify` of a whole pick payload throws: pick the fields to serialize.

**A `Layer` handle does not expose its description.** To know a layer's config, keep it yourself: `layerAdded` passes `(layer, description)` (as given to `addLayer`, a `Source` handle not yet turned into its id) and the layer's `updated` event passes each partial update, which the engine deep-merges into the current config (see "Updates are partial merges" above). `view.layers` iterates the resource layers in add order; `layerAdded` / `layerRemoved` / `sourceAdded` view events track them. A plugin that needs every layer subscribes in its `init()`, which runs before the app can add one. `MaterialSchemaPlugin` (`@navaramap/three-plugins`) does this tracking: `description(layer)` returns the merged config, `describeLayer(layer)` the per-field JSON.

## Mesh / Effect / Light descriptors (the other half of the declarative API)

Layers need no registration, but mesh/effect/light **Descriptors must be registered before use** — the key of the config object selects the descriptor class:

```typescript
import {
  BoxMeshDesc,
  FXAAEffectDesc,
  SunLightDesc,
} from "@navaramap/three-default-descs";

view.registerMesh("box", BoxMeshDesc); // DefaultPlugin does this for ~40 built-ins
const box = view.addMesh<BoxMeshDesc>({ box: { width: 100, height: 100 } });
const fxaa = view.addEffect<FXAAEffectDesc>({ fxaa: {} });
const sun = view.addLight<SunLightDesc>({
  sun: { intensity: 1.0, castShadow: true },
});

box.update({ box: { width: 200 } }); // partial merge, same as Layer.update()
box.visible = false;
box.delete();
```

With `DefaultPlugin` all built-ins are pre-registered; call `addMesh`/`addEffect`/`addLight` directly.

- **`view.effects` iterates the effect handles the app and its plugins added and have not deleted, in add order.** Meshes and lights have no such list: keep their handles.
- **A per-instance `color` on the instanced shapes (`InstancedBoxMeshDesc`, `InstancedCylinderMeshDesc`, `InstancedSphereMeshDesc`, `InstancedPlaneMeshDesc`) multiplies the shared `color`, it does not replace it** (three's `instanceColor`): a shared red makes a green instance black. Leave the shared `color` at its white default when the instances carry their own.
- **Handle events vs desc events:** mesh/light/effect handles (`BaseHandle`) only emit `deleted` — desc-specific events (`load` / `error` / `animationReady` on GLTF, instanced-GLTF, splat and 3D text descs) live on the desc, so subscribe via `handle.ref.on("load", ...)`.
- **A fade or color ramp along a `PolylineMeshDesc` is `gradient`, MapLibre `line-gradient` stops — not several meshes with stepped opacity.** `gradient: [{ progress: 0, color, opacity: 0 }, { progress: 0.02, color }, { progress: 1, color }]`: `progress` runs 0 → 1 by length from the first position, linear between stops and clamped outside them. It replaces `color`, multiplies `opacity`, blends on its own when a stop is below opacity 1, and also colors `dashArray` dashes, as MapLibre does. Progress is a fraction of the current line: for a fade of fixed meters (ahead of a moving vehicle), set the stop at `meters / handle.ref.lineLength`, read after the change, and recompute it after every change that can change the length: new positions, or a transform change (`geodetic`/`position`/`rotation`/`scale`, or the terrain under a `heightReference: "terrain"` placement, which re-bakes the line on its own). `lineLength` is exactly what progress is measured on (straight segments between the positions at height 0 on the ellipsoid, split every ~10 km along the geodesic; heights and terrain ignored; `0` when empty), so don't estimate it yourself. Ascending stops (out of order or outside [0, 1] throws), drawn from a ramp like MapLibre's, 256 colors widened up to 4096 (and the device's texture size) when stops lie close, so a stop lands within one texel (≈12 m on a 50 km line); `[]` removes it; where opacity reaches 0 the line draws nothing (no depth either) but still picks, like a dash gap. A layer `polyline` material takes `gradient` too (same stop shape, one per layer): progress is MapLibre's `line-progress` (Web Mercator length over the whole source line, continuous across tiles), only for a `geojson` source with `lineMetrics: true` (as MapLibre; off by default, read when the layer is built, so `source.update({ type: "geojson", lineMetrics: true })` reloads its layers) — lines (and outlines) of a `geojson` source without it or of a `vector-tile` source draw `color` with a warning; with it, polygon outlines (`geometryTypes`) take the color at progress 0 — so the same stops fall elsewhere than on a `PolylineMeshDesc` (meters).
- **A `PolylineMeshDesc` with fewer than two positions apart on the ground (`[]`, one point, points differing only in height) is an empty line, not an error.** It draws and picks nothing, keeps its handle and pick state, and shows again on a later `update({ polyline: { positions } })`, so a growing or shrinking line needs no placeholder or delete/re-add.
- **3D text (`text3D`, `Text3DMeshDesc`) takes a font file URL, not a font family.** `font` is a TTF file or a three.js typeface.json hosted by the app (OTF works too); WOFF2 and families registered with `addFontFamily` fail with an `error` event, unlike the `text` material. The mesh appears once the font has loaded; a `font` change through `update()` keeps the current font until the new one loads (last request wins). `size` is in meters, roughly the height of capital letters. The anchor is the bottom center of the text block, the text stands upright with its front facing `geodetic.heading`, and `heading: 180, pitch: 90` lays it flat reading north-up. It is a lit Lambert mesh, so add lights. Docs: `three_default_descs/mesh-desc/text-3d-mesh-desc`.
- **`selectiveOutline` outlines all outlined objects as one shape unless `innerEdges: true`.** By default it draws only the outer contour of every pixel carrying its effect id, so touching or overlapping buildings merge and roofs get no edge over their walls. `innerEdges: true` adds lines where outlined objects meet or overlap and along creases and depth steps. They come from the scene depth, so the flush walls of two touching buildings still get none, and an object without the effect drawn over an outlined one can get lines too. Inner edges are drawn at every distance unless `innerEdgeFadeDistance` (`[start, end]` m from the camera, finite, `start < end`, else `RangeError`) fades them; in a city view set one (e.g. `[700, 1200]`), or far buildings fill with the outline color. Docs: `three_default_descs/effect-desc/selective-outline-effect-desc`.

Full reference: https://navara.world/docs/three/source/about/ · /three/layer/about/ · /three/material/about/
