---
title: TreesPlugin
description: Forests and street trees on navara_three, from the scatter material with tree defaults.
sidebar:
  order: 9
since: 0.3.2
---

## Overview

`TreesPlugin` draws forests and street trees: glTF tree models instanced over a `vector-tile` source, scattered inside its polygons, in rows along its lines and one tree at each point. `addLayer()` adds a [vector layer](../../three/layer/vector-layer/) whose [`scatter`](../../three/material/scatter-material/) material starts from tree defaults, and can add a draped fill under the trees.

The plugin uses only the public API. A preset for other models, such as rocks or street lamps, is a plugin of the same shape: defaults under the user's `scatter` fields.

## Usage

```typescript
import ThreeView from "@navaramap/three";
import { TreesPlugin } from "@navaramap/three-plugins";

const view = new ThreeView({ container });
const trees = new TreesPlugin();
view.addPlugin(trees);
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});

trees.addLayer({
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

## Tree defaults

`trees` takes every field of [ScatterMaterial](../../three/material/scatter-material/#properties). The fields it does not set take these values (`TREE_DEFAULTS`):

| Field | Trees | `scatter` default |
| --- | --- | --- |
| [`size`](../../three/material/scatter-material/#size) | `12` (meters) | the model's own height |
| [`sizeVariation`](../../three/material/scatter-material/#sizevariation) | `0.3` | `0` |
| [`impostor`](../../three/material/scatter-material/#impostor) | `true` | `false` |

The layer is a plain `vector` layer with a `scatter` material, so later updates use the `scatter` key, and they keep the fields they do not name:

```typescript
const forest = trees.addLayer({ source: tiles, trees: { url } });
forest.trees.update({ type: "vector", scatter: { quality: "medium" } });
```

## Mixed forests

List several models in [`models`](../../three/material/scatter-material/#models) to mix them, and choose them by a feature property with [`modelProperty`](../../three/material/scatter-material/#modelproperty). OpenMapTiles `landcover` tells managed forests (`subclass` `forest`) from natural woods (`wood`):

```typescript
trees.addLayer({
  source: tiles,
  sourceLayers: ["landcover"],
  trees: {
    modelProperty: "subclass",
    models: [
      { url: "https://example.com/models/pine.glb", weight: 3, size: 16, values: ["forest"] },
      { url: "https://example.com/models/oak.glb", weight: 1, size: 14, values: ["wood"] },
    ],
  },
});
```

## Far forests

Far trees are drawn as impostors (see [Levels of detail and impostors](../../three/material/scatter-material/#levels-of-detail-and-impostors)). A detailed tree model also needs levels of detail, which the [`navara-scatter-tiles lods`](../../scatter_tiles/levels-of-detail/) command writes. A dense forest of detailed models draws millions of triangles near the camera, and a lower [`quality`](../../three/material/scatter-material/#quality) draws fewer of them.

In a forest seen at a grazing angle, trees under 48 pixels tall thin out to about six layers of crowns on each pixel, which still hides what lies behind them.

Trees thin out with distance, so far away a forest is mostly the ground under it. Add a canopy fill under the trees (next section).

## Canopy fill

`canopy` adds a second `vector` layer over the same source layers: a draped polygon fill, so a forest far away reads as forest and not as dots on the base map.

```typescript
const forest = trees.addLayer({
  source: tiles,
  sourceLayers: ["landcover"],
  trees: {
    modelProperty: "class",
    models: [{ url: "https://example.com/models/oak.glb", values: ["wood"] }],
  },
  canopy: true,
});
```

- `canopy: true` colors the fill like the trees seen from above: the [`scatterModelTopColor()`](../../three/api/scatter-model-top-color/) of each model, mixed by their weights. The fill stays hidden until the models load, and is hidden when none can be loaded. Once you set the fill's `show` yourself, the plugin leaves it to you.
- `canopy: { color }` sets the color.
- The fill shows only the polygons the trees grow in: none when `geometryTypes` leaves out `"polygon"` or `density` is 0, and with `modelProperty` only the features a model grows in, nested paths included.
- The fill follows `trees.update()`: a change of where the trees grow updates it, and a change of their models recolors it.

The fill is a layer of its own because a layer whose only material is `scatter` is the one that loads tiles past `maxZoom`.

## Street trees

Trees along streets are rows along lines: set [`spacing`](../../three/material/scatter-material/#spacing) and [`offsets`](../../three/material/scatter-material/#offsets) (see [Along lines](../../three/material/scatter-material/#along-lines)).

```typescript
trees.addLayer({
  source: tiles,
  sourceLayers: ["transportation"],
  trees: { url, spacing: 12, offsets: [-8, 8], density: 0 },
});
```

## Wind

[`wind`](../../three/material/scatter-material/#wind) sways the tree tops, as a fraction of a tree's height. Trees move only while frames render, so create the view with `animation: true`:

```typescript
const view = new ThreeView({ container, animation: true });
// ...
trees.addLayer({ source: tiles, sourceLayers: ["forest"], trees: { url, wind: 0.03 } });
```

## API

### `addLayer(desc)`

```typescript
addLayer(desc: TreesLayerDescription): TreesLayers
```

Adds the trees and, with `canopy`, the fill under them. Call it after `view.init()`.

`TreesLayerDescription` is a `vector` layer description without `type` and without materials, plus:

| Field | Type | Description |
| --- | --- | --- |
| `trees` | `ScatterMaterial` | The `scatter` fields, over the tree defaults. |
| `canopy` | `boolean \| { color?: Color }` | Adds the canopy fill. Default: none. |

It returns `{ trees, canopy }`: the trees layer, and the fill layer when `canopy` is set. Both are plain layers: update or delete each.

### `TREE_DEFAULTS`

The tree defaults of the table above, as a `scatter` material.

### `treesGrowIn(trees, properties)`

```typescript
treesGrowIn(trees: ScatterMaterial, properties: Record<string, unknown> | undefined): boolean
```

Whether the trees grow in a feature with `properties`, as the engine places them. With one model (or `url`) and no `modelProperty`, they grow in every feature. Otherwise they grow in a feature when a model of positive weight lists the feature's value of `modelProperty` in `values`, or has no `values`; without `modelProperty` a feature has no value to list. A `modelProperty` path reads into nested objects, and into JSON text, as the engine does. A number that a vector tile stores as a 32-bit float reaches JavaScript widened (`0.1` as `0.10000000149011612`), so match such a property by text or integer values. Integers past 2^53 lose digits in JavaScript the same way.

## Related Resources

- [ScatterMaterial](../../three/material/scatter-material/)
- [Vector Layer](../../three/layer/vector-layer/)
- [scatterModelTopColor()](../../three/api/scatter-model-top-color/)
- [Levels of detail for models](../../scatter_tiles/levels-of-detail/)
