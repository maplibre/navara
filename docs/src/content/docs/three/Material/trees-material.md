---
title: TreesMaterial
description: Trees material for navara_three
sidebar:
  order: 610
since: 0.3.2
---

`TreesMaterial` draws forests and street trees: glTF tree models instanced over a `vector` layer, scattered inside its polygons, in rows along its lines and one tree at each point. It is set with the `trees` key of a [vector layer](../../../three/layer/vector-layer/) over a `vector-tile` source.

`trees` is [`scatter`](../../../three/material/scatter-material/) with tree defaults. It takes the same fields, places trees the same way, and only these defaults differ:

| Field                                                                      | `trees`                       | `scatter`             |
| -------------------------------------------------------------------------- | ----------------------------- | --------------------- |
| [`size`](../../../three/material/scatter-material/#size)                   | `12` (meters)                 | the model's own height |
| [`sizeVariation`](../../../three/material/scatter-material/#sizevariation) | `0.3`                         | `0`                   |
| [`impostor`](../../../three/material/scatter-material/#impostor)           | `true`                        | `false`               |

See [ScatterMaterial](../../../three/material/scatter-material/#properties) for every field.

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  trees: {
    url: "https://example.com/models/oak.glb",
    density: 300,
    size: 14,
  },
});
```

A tree model is a glTF or GLB file, Y up, in meters, with its origin at the foot of the trunk.

## Mixed forests

List several models in [`models`](../../../three/material/scatter-material/#models) to mix them, and choose them by a feature property with [`modelProperty`](../../../three/material/scatter-material/#modelproperty). OpenMapTiles `landcover` tells managed forests (`subclass` `forest`) from natural woods (`wood`):

```typescript
{
  trees: {
    modelProperty: "subclass",
    models: [
      { url: "https://example.com/models/pine.glb", weight: 3, size: 16, values: ["forest"] },
      { url: "https://example.com/models/oak.glb", weight: 1, size: 14, values: ["wood"] }
    ]
  }
}
```

## Far forests

Far trees are drawn as impostors (see [Levels of detail and impostors](../../../three/material/scatter-material/#levels-of-detail-and-impostors)). A detailed tree model also needs levels of detail; the [`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) command writes them. A dense forest of detailed models draws millions of triangles near the camera; a lower [`quality`](../../../three/material/scatter-material/#quality) draws fewer of them.

In a forest seen at a grazing angle, trees under 48 pixels tall thin out to about six layers of crowns on each pixel, which still hides what lies behind them.

Trees thin out with distance, so far away a forest is mostly the ground under it. Draw a forest fill under the trees (next section).

## Forest fill

Draw the forest's polygons as a draped fill in a second `vector` layer over the same source layer. A forest far away then reads as forest and not as dots on the base map. [`treeCanopyColor()`](../../../three/api/tree-canopy-color/) returns the color of a model seen from above.

```typescript
import ThreeView, { Color, treeCanopyColor } from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});
const url = "https://example.com/models/oak.glb";

// The fill, under the trees.
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  polygon: {
    clampToGround: true,
    color: (await treeCanopyColor(url)) ?? new Color().setStyle("#3f6b3a"),
  },
});
// The trees, in a layer of their own.
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  trees: { url },
});
```

The fill must be its own layer: a layer whose only material is `trees` is the one that loads tiles past `maxZoom`.

## Street trees

Trees along streets are rows along lines: set [`spacing`](../../../three/material/scatter-material/#spacing) and [`offsets`](../../../three/material/scatter-material/#offsets) (see [Along lines](../../../three/material/scatter-material/#along-lines)).

```typescript
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["transportation"],
  trees: { url, spacing: 12, offsets: [-8, 8], density: 0 },
});
```

## Wind

[`wind`](../../../three/material/scatter-material/#wind) sways the tree tops, as a fraction of a tree's height. Trees move only while frames render, so create the view with `animation: true`:

```typescript
const view = new ThreeView({ container, animation: true });

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  trees: { url, wind: 0.03 },
});
```

## Related Resources

- [ScatterMaterial](../../../three/material/scatter-material/)
- [Vector Layer](../../../three/layer/vector-layer/)
- [treeCanopyColor()](../../../three/api/tree-canopy-color/)
- [Levels of detail for models](../../../forest_tiles/levels-of-detail/)
- [MapLibre style: models on fill and line layers](../../../maplibre_style/maplibre-style-plugin/#models-on-fill-and-line-layers)
