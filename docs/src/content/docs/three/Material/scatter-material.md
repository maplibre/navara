---
title: ScatterMaterial
description: Scatter material for navara_three
sidebar:
  order: 605
since: 0.3.2
---

`ScatterMaterial` draws glTF models instanced over a `vector` layer: scattered inside its polygons, and one model at each point. Rocks, bushes, lamp posts, benches or any other prop work the same way. It is set with the `scatter` key of a [vector layer](../../../three/layer/vector-layer/) over a `vector-tile` source.

For forests, use the `trees` key: it takes the same fields with tree defaults (see [TreesMaterial](../../../three/material/trees-material/)).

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
  sourceLayers: ["parks"],
  scatter: {
    url: "https://example.com/models/lamp-post.glb",
    density: 3,
  },
});
```

## How instances are placed

Each instance has a position, a heading and a height of its own that stay the same on every tile, every zoom level and every reload. Instances follow the terrain, and a click picks the polygon or point feature an instance belongs to. Lines draw no instances.

A tile draws at most [`maxPerTile`](#maxpertile) instances: an even share of the instances of the finer tiles, so zooming in only adds instances. A layer whose only material is `scatter` (or `trees`), on a `vector-tile` source with a URL, keeps loading finer tiles past the source's `maxZoom` until it draws every instance (zoom 17 at 300 per hectare). A layer that mixes `scatter` with other materials, or a PMTiles source, stops at `maxZoom`.

Instances thin out with distance: each one dithers out once the instances of its level come closer than 8 pixels on screen. Without an [`impostor`](#impostor), an instance shorter than 2 pixels on screen also fades out, and so does its shadow when it is off screen.

Polygons have no filter of their own. To place instances in some polygons only, use a source layer that holds only them, list the property values each model is placed in with [`modelProperty`](#modelproperty), or hide the others with `show` from a [feature evaluator](../../../three/api/feature-evaluator/). A polygon whose value matches no model is skipped before its instances are placed; a polygon hidden with `show` still has its instances built.

## Levels of detail and impostors

A model file can hold levels of detail as `MSFT_lod`, finest first. A level of `T` triangles is drawn only for instances at least `√(T / 0.25)` pixels tall on screen, so a detailed level costs nothing for small instances. The [`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) command writes such a file from a detailed model.

With [`impostor`](#impostor), instances under 64 pixels tall (or shorter than the coarsest level's height, when that is larger) are drawn as impostors: a flat image of the model, seen from the direction closest to the camera's, lit by the model's normals. The images are made from the finest level when the model loads, two textures of 1024 × 1024 pixels per model. They use each part's base color, color texture, vertex colors and alpha test, so a model whose look depends on other material features differs as an impostor. Neighboring levels and the impostor dither over each other across 1.5 times the switch height.

A detailed model without levels of detail draws all its triangles for every instance on screen. Turn on `impostor` for such a model when many instances are in view: a 5,000-triangle model at 3 per hectare over a city view drew 16 million triangles without impostors and 0.4 million with them.

Shadows come from the coarsest level and the impostor only.

## Properties

### castShadow

**Type:** `boolean | undefined`

**Description:** Whether the instances cast shadows. Shadows come from the coarsest level of detail and the impostor. Requires a view created with `shadow: true` and a light that casts shadows.

**Default:** `false`

**Example:**

```typescript
{
  scatter: {
    url,
    castShadow: true
  }
}
```

### clampToGround

**Type:** `boolean | undefined`

**Description:** Whether the instances stand on the terrain. When `false`, they stand on the ellipsoid.

**Default:** `true`

**Example:**

```typescript
{
  scatter: {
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
  scatter: {
    url,
    color: new Color().setStyle("#c8d8a0")
  }
}
```

### density

**Type:** `number | undefined`

**Description:** Instances per hectare inside polygons. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `300`

**Example:**

```typescript
{
  scatter: {
    url,
    density: 5
  }
}
```

### height

**Type:** `number | undefined`

**Description:** Height of the origin of each instance above the ground, in meters.

**Default:** `0`

**Example:**

```typescript
{
  scatter: {
    url,
    height: 2
  }
}
```

### impostor

**Type:** `boolean | undefined`

**Description:** Draws small instances as an image of the model instead of its triangles (see [Levels of detail and impostors](#levels-of-detail-and-impostors)). Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `false` (`true` for `trees`)

**Example:**

```typescript
{
  scatter: {
    url,
    impostor: true
  }
}
```

### lit

**Type:** `boolean | undefined`

**Description:** Applies the lighting equation to the instances' color output. When `false`, the instances render as plain albedo. Leaving it unset follows the scene default, [`view.lit`](../../../three/api/threeview-properties/#lit).

**Default:** `undefined` (follows `view.lit`)

**Example:**

```typescript
{
  scatter: {
    url,
    lit: false
  }
}
```

### maxPerTile

**Type:** `number | undefined`

**Description:** Most instances one tile draws. A tile far from the camera draws an even share of the instances of the finer tiles. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `4096`

**Example:**

```typescript
{
  scatter: {
    url,
    maxPerTile: 2048
  }
}
```

### modelProperty

**Type:** `string | undefined`

**Description:** Feature property whose value chooses among [`models`](#models). A model is placed in the features whose value is in its `values`, and a model without `values` in every feature. A feature whose value matches no model gets no instances. Numbers match as their shortest decimal text (`3`, `2.5`), and booleans as `true` or `false`. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `undefined` (models by weight alone)

**Example:**

```typescript
{
  scatter: {
    modelProperty: "subclass",
    models: [
      { url: "https://example.com/models/bench.glb", values: ["park"] },
      { url: "https://example.com/models/rock.glb", values: ["scrub", "heath"] }
    ]
  }
}
```

### models

**Type:** `ScatterModel[] | undefined`

**Description:** Models of a mixed scatter, used instead of [`url`](#url). Each instance draws one of them, picked by its own stable random number in proportion to the weights, so a polygon holds a mix and an instance keeps its model on every tile and reload. With [`modelProperty`](#modelproperty), a model is placed only in the features whose value it lists. A model that fails to load drops its instances. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

| Field           | Type                    | Description                                                                                             |
| --------------- | ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `url`           | `string`                | URL of the model, as [`url`](#url).                                                                     |
| `weight`        | `number \| undefined`   | Share of the instances, relative to the other models' weights. Default `1`.                             |
| `values`        | `string[] \| undefined` | Values of [`modelProperty`](#modelproperty) of the features the model is placed in. Every feature when absent. |
| `size`          | `number \| undefined`   | Height in meters for this model, instead of [`size`](#size).                                            |
| `sizeVariation` | `number \| undefined`   | Spread of the heights for this model, instead of [`sizeVariation`](#sizevariation).                     |

**Default:** `undefined`

**Example:**

```typescript
{
  scatter: {
    models: [
      { url: "https://example.com/models/rock-a.glb", weight: 3 },
      { url: "https://example.com/models/rock-b.glb", weight: 1, size: 2 }
    ]
  }
}
```

### receiveShadow

**Type:** `boolean | undefined`

**Description:** Whether the instances receive shadows. Requires a view created with `shadow: true` and a light that casts shadows.

**Default:** `false`

**Example:**

```typescript
{
  scatter: {
    url,
    receiveShadow: true
  }
}
```

### show

**Type:** `boolean | undefined`

**Description:** Whether the instances are drawn.

**Default:** `true`

**Example:**

```typescript
{
  scatter: {
    url,
    show: false
  }
}
```

### size

**Type:** `number | undefined`

**Description:** Height of an instance in meters. The model is scaled to it. When unset, the model keeps its own height. An update with `undefined` or `null` unsets it.

**Default:** `undefined` (the model's own height; `12` for `trees`)

**Example:**

```typescript
{
  scatter: {
    url,
    size: 4
  }
}
```

### sizeVariation

**Type:** `number | undefined`

**Description:** Spread of the heights around [`size`](#size), as a fraction: each instance is `size × (1 ± sizeVariation)`.

**Default:** `0` (`0.3` for `trees`)

**Example:**

```typescript
{
  scatter: {
    url,
    sizeVariation: 0.1
  }
}
```

### url

**Type:** `string | undefined`

**Description:** URL of the model: a glTF or GLB file, Y up, in meters, with its origin at the point that stands on the ground. Required unless [`models`](#models) is set. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `undefined`

**Example:**

```typescript
{
  scatter: {
    url: "https://example.com/models/lamp-post.glb"
  }
}
```

### wind

**Type:** `number | undefined`

**Description:** How far the top of a model sways in the wind, as a fraction of its height. The wind blows east. Models bend more with height and sway around that lean. They sway fully from 96 pixels tall and stand still below 64 pixels. The view renders only when something changes, so models move only while frames render: with `new ThreeView({ animation: true })` or while the camera moves.

**Default:** `0`

**Example:**

```typescript
{
  scatter: {
    url,
    wind: 0.03
  }
}
```

## Related Resources

- [Vector Layer](../../../three/layer/vector-layer/)
- [TreesMaterial](../../../three/material/trees-material/)
- [Levels of detail for models](../../../forest_tiles/levels-of-detail/)
- [MapLibre style: models on fill layers](../../../maplibre_style/maplibre-style-plugin/#models-on-fill-layers)
