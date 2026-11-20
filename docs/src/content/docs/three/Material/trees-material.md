---
title: TreesMaterial
description: Trees material for navara_three
sidebar:
  order: 610
since: 0.3.2
---

`TreesMaterial` draws a glTF tree model instanced over a `vector` layer: scattered inside its polygons, and one tree at each point. It is set with the `trees` key of a [vector layer](../../../three/layer/vector-layer/) over a `vector-tile` source.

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

## How trees are placed

Each tree has a position, a heading and a height of its own that stay the same on every tile, every zoom level and every reload. Trees follow the terrain, and a click picks the polygon or point feature a tree belongs to.

A tile draws at most [`maxPerTile`](#maxpertile) trees: an even share of the trees of the finer tiles, so zooming in only adds trees. A layer whose only material is `trees`, on a `vector-tile` source with a URL, keeps loading finer tiles past the source's `maxZoom` until it draws every tree (zoom 17 with the defaults). A layer that mixes `trees` with other materials, or a PMTiles source, stops at `maxZoom`.

Trees thin out with distance: each tree dithers out once the trees of its level come closer than 8 pixels on screen. Far away a forest is therefore mostly the ground under it, so draw a forest fill under the trees (see [Forest fill](#forest-fill)).

Polygons have no filter of their own. To keep only forest polygons, use a source layer that holds only them, or hide the others with `show` from a [feature evaluator](../../../three/api/feature-evaluator/). Their trees are still built.

## Levels of detail

A model file can hold levels of detail as `MSFT_lod`, finest first. A level of `T` triangles is drawn only for trees at least `√(T / 0.25)` pixels tall on screen, so a detailed level costs nothing for small trees. The [`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) command writes such a file from a detailed model.

Trees under 64 pixels tall (or shorter than the coarsest level's height, when that is larger) are drawn as impostors: a flat image of the model, seen from the direction closest to the camera's, lit by the model's normals. The images are made from the finest level when the model loads, two textures of 1024 × 1024 pixels per model. They use each part's base color, color texture, vertex colors and alpha test, so a model whose look depends on other material features differs as an impostor. Neighboring levels and the impostor dither over each other across 1.5 times the switch height.

Shadows come from the coarsest level and the impostor only. In a forest seen at a grazing angle, trees under 48 pixels tall thin out to about six layers of crowns on each pixel, which still hides what lies behind them.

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

## Properties

### castShadow

**Type:** `boolean | undefined`

**Description:** Whether the trees cast shadows. Shadows come from the coarsest level of detail and the impostor. Requires a view created with `shadow: true` and a light that casts shadows.

**Default:** `false`

**Example:**

```typescript
{
  trees: {
    url,
    castShadow: true
  }
}
```

### clampToGround

**Type:** `boolean | undefined`

**Description:** Whether the trees stand on the terrain. When `false`, they stand on the ellipsoid.

**Default:** `true`

**Example:**

```typescript
{
  trees: {
    url,
    clampToGround: false
  }
}
```

### color

**Type:** `Color | undefined`

**Description:** Tint multiplied into the model's colors.

**Default:** white

**Example:**

```typescript
{
  trees: {
    url,
    color: new Color().setStyle("#c8d8a0")
  }
}
```

### density

**Type:** `number | undefined`

**Description:** Trees per hectare inside polygons. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `300`

**Example:**

```typescript
{
  trees: {
    url,
    density: 150
  }
}
```

### height

**Type:** `number | undefined`

**Description:** Height of the foot of each tree above the ground, in meters.

**Default:** `0`

**Example:**

```typescript
{
  trees: {
    url,
    height: 2
  }
}
```

### lit

**Type:** `boolean | undefined`

**Description:** Applies the lighting equation to the trees' color output. When `false`, the trees render as plain albedo. Leaving it unset follows the scene default, [`view.lit`](../../../three/api/threeview-properties/#lit).

**Default:** `undefined` (follows `view.lit`)

**Example:**

```typescript
{
  trees: {
    url,
    lit: false
  }
}
```

### maxPerTile

**Type:** `number | undefined`

**Description:** Most trees one tile draws. A tile far from the camera draws an even share of the trees of the finer tiles. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `4096`

**Example:**

```typescript
{
  trees: {
    url,
    maxPerTile: 2048
  }
}
```

### models

**Type:** `TreeSpecies[] | undefined`

**Description:** Models of a mixed forest, used instead of [`url`](#url). Each tree draws one of them, picked by its own stable random number in proportion to the weights, so a polygon holds a mix and a tree keeps its model on every tile and reload. With [`speciesProperty`](#speciesproperty), a model grows only in the features whose value it lists. A model that fails to load drops its trees. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

| Field           | Type                    | Description                                                                                           |
| --------------- | ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `url`           | `string`                | URL of the model, as [`url`](#url).                                                                    |
| `weight`        | `number \| undefined`   | Share of the trees, relative to the other models' weights. Default `1`.                                |
| `values`        | `string[] \| undefined` | Values of [`speciesProperty`](#speciesproperty) of the features the model grows in. Every feature when absent. |
| `size`          | `number \| undefined`   | Tree height in meters for this model, instead of [`size`](#size).                                      |
| `sizeVariation` | `number \| undefined`   | Spread of the heights for this model, instead of [`sizeVariation`](#sizevariation).                    |

**Default:** `undefined`

**Example:**

```typescript
{
  trees: {
    models: [
      { url: "https://example.com/models/oak.glb", weight: 3, size: 18 },
      { url: "https://example.com/models/birch.glb", weight: 1, size: 14 }
    ]
  }
}
```

### receiveShadow

**Type:** `boolean | undefined`

**Description:** Whether the trees receive shadows. Requires a view created with `shadow: true` and a light that casts shadows.

**Default:** `false`

**Example:**

```typescript
{
  trees: {
    url,
    receiveShadow: true
  }
}
```

### show

**Type:** `boolean | undefined`

**Description:** Whether the trees are drawn.

**Default:** `true`

**Example:**

```typescript
{
  trees: {
    url,
    show: false
  }
}
```

### size

**Type:** `number | undefined`

**Description:** Height of a tree in meters. The model is scaled to it.

**Default:** `12`

**Example:**

```typescript
{
  trees: {
    url,
    size: 20
  }
}
```

### sizeVariation

**Type:** `number | undefined`

**Description:** Spread of the tree heights around [`size`](#size), as a fraction: each tree is `size × (1 ± sizeVariation)`.

**Default:** `0.3`

**Example:**

```typescript
{
  trees: {
    url,
    sizeVariation: 0.1
  }
}
```

### speciesProperty

**Type:** `string | undefined`

**Description:** Feature property whose value chooses among [`models`](#models). A model grows in the features whose value is in its `values`, and a model without `values` grows in every feature. A tree whose feature matches no model is not drawn. Numbers match as their shortest decimal text (`3`, `2.5`), and booleans as `true` or `false`. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `undefined` (models by weight alone)

**Example:**

```typescript
{
  trees: {
    speciesProperty: "leaf_type",
    models: [
      { url: "https://example.com/models/oak.glb", values: ["broadleaved", "mixed"] },
      { url: "https://example.com/models/fir.glb", values: ["needleleaved", "mixed"] }
    ]
  }
}
```

### url

**Type:** `string | undefined`

**Description:** URL of the tree model: a glTF or GLB file, Y up, in meters, with its origin at the foot of the trunk. Required unless [`models`](#models) is set. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `undefined`

**Example:**

```typescript
{
  trees: {
    url: "https://example.com/models/oak.glb"
  }
}
```

### wind

**Type:** `number | undefined`

**Description:** How far the top of a tree sways in the wind, as a fraction of its height. The wind blows east. Trees bend more with height and sway around that lean. They sway fully from 96 pixels tall and stand still below 64 pixels. The view renders only when something changes, so trees move only while frames render: with `new ThreeView({ animation: true })` or while the camera moves.

**Default:** `0`

**Example:**

```typescript
{
  trees: {
    url,
    wind: 0.03
  }
}
```

## Related Resources

- [Vector Layer](../../../three/layer/vector-layer/)
- [treeCanopyColor()](../../../three/api/tree-canopy-color/)
- [Levels of detail for tree models](../../../forest_tiles/levels-of-detail/)
- [MapLibre style: trees on fill layers](../../../maplibre_style/maplibre-style-plugin/#trees-on-fill-layers)
