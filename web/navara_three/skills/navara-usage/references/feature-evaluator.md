# FeatureEvaluator — per-feature (data-driven) styling

Use it when a layer's material config isn't enough: styling each feature from its properties.

Obtained from layer `featureCreated`/`featureUpdated` events. `evaluate()` runs per batch and returns only the properties you want to override (all optional: `color`, `show`, `height`, `extrudedHeight`, `text`, `width`, `size`, `opacity`, `image`, `declutterPriority`, …):

```typescript
import { Color } from "@navaramap/three";

layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => ({
      extrudedHeight: (properties?.["height"] as number) ?? 0,
      color: new Color().setStyle(
        (properties?.["color"] as string) ?? "#ffffff",
      ),
      show: ((properties?.["height"] as number) ?? 0) >= 30,
    }),
    { filters: ["height", "color"] }, // read only these attributes — important for perf on large data
  );
});
```

- Prefer `filters` (or `readFilteredFeatureProperties`) over reading all properties on large datasets.
- **Return a consistent shape:** once the callback styles an attribute for any feature, style it for every feature. Features you skip fall back to a fixed default, not the material value: `opacity` 1, `color` white, `height`/`extrudedHeight` 0 (only `size`, `width` and `emissive` fall back to the material; a feature given only `emissiveIntensity` multiplies black). E.g. styling `opacity` (or `show`) for some features renders the unstyled ones fully opaque regardless of the material's `opacity`. The same applies across attributes of one feature: returning only `height` for a non-clamped polygon leaves `extrudedHeight` at 0, so it renders as a column down to the ellipsoid. Return both (`extrudedHeight: height` for a flat face). For a thin slab, extrude upward (`height: h - 1, extrudedHeight: h`): the cap at `extrudedHeight` carries the upward normal, so a slab extruded below `height` shows its downward-facing cap on top, lit dark along every cell edge. A slab's sides are lit as walls; when the extrusion stands for a surface (e.g. per-cell water levels whose sides fill the steps between cells), set the polygon material's `shadeSidesAsSurface: true` so they shade like the top, and with `transparent` add `depthPrePass: true` so overlapping faces don't stack their opacity.
- `readFeatureProperties(cb)` reads attributes without styling (e.g. build a legend).

- Material-specific per-feature values (`facing`, `rotation`, `anchor`, `offset`, outline, `dashArray`, `image`, `declutterPriority`, …) are described with their materials: [vector-styling.md](vector-styling.md), [labels-and-sprites.md](labels-and-sprites.md).
- **`show` hides single features; the material's `show` hides the whole layer's geometry of that kind.** Every material has `show`, so a runtime toggle needs no evaluator: `layer.update({ polygon: { show: false } })` (partial merge).
- **Skipping repeat evaluations is a static-styling optimization only.** `featureUpdated` fires once per feature set (`evaluator.featureSetId`, a `bigint`), and again for every evaluator of the layer after `layer.forceUpdate()` or `layer.update()`. Some examples keep a `Set<bigint>` of seen ids and return early; that guard swallows exactly those re-emits, so leave it out of any layer you restyle (or clear the set before `forceUpdate()`).

## Restyling interactively (highlight the picked feature)

Change your own state, then call `layer.forceUpdate()`: the next frame re-emits `featureUpdated` and the callback re-runs. A picked feature (`featureClick` / `featureHover` payload) and the `evaluate()` callback argument share `{ batchId, properties, layerId, featureId? }`. Match them by `featureId` (the GeoJSON top-level `id` or MVT feature id, not part of `properties`) when the data has one: it also styles every tile piece of a split feature (vector tiles, and GeoJSON polygons/polylines with `clampToGround` or `tiled`). `filters: []` reads no properties and still passes `featureId`:

```typescript
import { Color } from "@navaramap/three";

let selectedId: string | number | undefined;
view.on("featureClick", (info) => {
  const id = info?.featureId;
  if (id === selectedId) return; // re-evaluate only on change
  selectedId = id;
  layer.forceUpdate();
});
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ featureId }) => ({
      // Style every feature, selected or not (consistent shape, see above).
      color: new Color().setHex(
        selectedId !== undefined && featureId === selectedId
          ? 0xff0000
          : 0xffffff,
      ),
    }),
    { filters: [] },
  );
});
```

**On a large layer, re-evaluate only what changed:** `layer.forceUpdate()` re-runs the callback for every loaded feature (tens of milliseconds for tens of thousands of buildings), too slow to follow the pointer. `layer.forceUpdate({ batchIds: [previous, next] })` fires `featureUpdated` only for the feature sets holding those features, and `evaluate()` calls back only for them (`undefined` entries are skipped). The callback must still style a feature from your state alone, as above. The partial pass reads cached properties, so pass the same `filters` as the full pass, or every feature of the set evaluates. Return every value on every pass rather than only what changed since the last one: writing the value a feature already has uploads nothing, and a listener that remembers per feature set what it returned goes wrong after a partial pass. State a listener must keep goes per feature (by `batchId` or a property), not per feature set.

Without a `featureId` (3D Tiles, id-less GeoJSON/MVT): a transient highlight (hover) can match `batchId`, which every batch has, but for a feature split across tiles it covers only the picked tile's piece and changes when that tile reloads. A kept selection must match a stable property instead: read it in both places (`info.properties?.["gml_id"]`), and include it in `filters`. Never keep a selection keyed by `batchId`: once its feature set is removed, the number is reused by another feature.

Runnable reference: `example/pages/examples/api/picking/main.ts` (Navara repo). Picking events and their cost: [picking-and-events.md](picking-and-events.md).

## Transitions: move to new values on the GPU

Return `transition` next to the values with a timing per property, and those properties blend to their new values over `duration` ms on the GPU: one evaluation per change, however long the blend runs. Do not animate by calling `layer.forceUpdate()` every tick, which re-runs the callback for every feature.

```typescript
let selectedId: string | undefined;
view.on("featureClick", (info) => {
  selectedId = info?.properties?.["id"] as string;
  layer.forceUpdate();
});
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => ({
      extrudedHeight: properties?.["id"] === selectedId ? 200 : 50,
      color: new Color().setStyle(
        properties?.["id"] === selectedId ? "#ff6b2c" : "#cccccc",
      ),
      transition: {
        extrudedHeight: { duration: 300, easing: "cubic-out" },
        color: { duration: 300, easing: "cubic-out" },
      },
    }),
    { filters: ["id"] },
  );
});
```

- Properties: `color`, `opacity`, `show`, `height`, `extrudedHeight`, `width`, `emissive`, `emissiveIntensity`. Easings: `linear`, `quad-in|out|in-out`, `cubic-in|out|in-out` (no custom curves). Types: https://navara.world/docs/three/api/feature-evaluator/#transition-type
- **Which properties blend depends on the feature** (anything else applies at once): polygons `color`, `opacity`, `show`, `height`, `extrudedHeight`, `emissive`, `emissiveIntensity`; polylines `color`, `opacity`, `show`, `height`, `width`; 3D Tiles / glTF model meshes with feature IDs (b3dm `_BATCHID`, EXT_mesh_features attribute or texture) `color`, `opacity`, `show`, `emissive`, `emissiveIntensity`, entering from the layer `color` tint; points and billboards `color`, `opacity`, `emissive`, `emissiveIntensity` only (their `show`, `size`, `height` and layout apply at once since declutter reads them, so fade them with `opacity`; their entering `emissive` starts from the material's emissive color × intensity, without the `color + emissive` glow the material draws); text the same four as points, and a label that draws nothing (font loading, empty or whitespace-only text) holds the transitions started meanwhile and plays them, and fires the layer's events, once it draws. Table: https://navara.world/docs/three/api/feature-evaluator/#transition-type
- **Every feature of one `evaluate()` starts together; stagger with `delay`.** A negative `delay` starts part way through.
- **A value equal to the one a feature already moves to starts nothing**, so `forceUpdate()` leaves running transitions of unchanged features alone. A property without a timing applies at once and cancels its running transition. Give a timing only to the properties that should move: each property with one takes extra batch texture rows and shader reads, and enters from the layer's value, even when it returns the same value every time.
- **A feature enters** when it receives its first value of any property, when its `show` turns true, and when its tile is shown again after another zoom level's tiles hid it. Its properties with a timing then move from `enter`, which defaults to the value the layer draws the feature with (the layer material's `color`, `extrudedHeight`, opacity 1, ...). So `transition: { extrudedHeight: { duration } }` alone raises buildings as their tiles appear, on every zoom level. A color timing meant for a hover highlight also blends on load from the layer's `color`: make the layer's `color` the base color, or pass `enter` equal to the value to apply it at once. A feature entering hidden takes its values at once.
- **A feature that is hidden and stays hidden takes every value at once**, so no transition started while hidden plays when it is shown again. To fade a feature in when it is shown, give `opacity` `enter: 0` (and `show` its own timing); without it, a shown feature enters from the layer's opacity 1.
- `show` stays visible for the whole blend (shown at the start when appearing, hidden at the end when disappearing). Fade out = `show: false` + `opacity: 0` with the same timing on both (the material must be `transparent` for the opacity to show).
- **`from`** (`transition: { extrudedHeight: { duration, from: 0 } }`) starts the transition from it on every evaluation, even towards the value it already has; it takes precedence over `enter`. It is for timelines: compute `delay` from the timeline's time so that every evaluation lands on the same blend. Returned on ordinary re-evaluations without that, every `forceUpdate()` restarts the blend; use `enter` for values that should start the blend only when the feature appears.
- Layer events: `layer.on("transitionStart")` when the layer's features start moving, `layer.on("transitionEnd")` when the last transition ends (e.g. delete a layer after its fade-out).
- An interrupted transition starts from the value in between (computed on the CPU, no read-back stall).
- **Timelines are yours.** The engine has no public clock: keep your own playback position, return each value with `delay = itsStart - position` (and its `from`), and re-evaluate (`forceUpdate()`) on pause, seek and speed change. While paused, return the held values without `transition`; `ease(easing, t)` from `@navaramap/three` gives the same curve the GPU plays. Each such re-evaluation costs one pass over the features (about 2 frames for 21,000 buildings).
- **A `clampToGround` layer re-bakes its tile textures on every frame while a transition runs.** Prefer undraped layers for long or continuous playback.
- Runnable references in the Navara repo: `example/pages/examples/evaluator/transitions` (vector tile buildings rising as their tile loads; hover and click highlights blending by `batchId`, re-evaluated with `forceUpdate({ batchIds })`) and `example/pages/examples/evaluator/animation` (21,000 GeoJSON buildings rising by construction year with delayed `show`, `extrudedHeight` and `emissiveIntensity` transitions under selective bloom; pause and scrub re-evaluate).

- Full API: https://navara.world/docs/three/api/feature-evaluator/ — runnable references in the Navara repo: `example/pages/styling/*` (one per geometry × source type).
