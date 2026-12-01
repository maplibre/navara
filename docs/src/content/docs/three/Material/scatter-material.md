---
title: ScatterMaterial
description: Scatter material for navara_three
sidebar:
  order: 605
since: 0.3.2
---

`ScatterMaterial` draws glTF models instanced over a `vector` layer: scattered inside its polygons, in rows along its lines, and one model at each point. Rocks, bushes, lamp posts, benches, parked cars or any other prop work the same way, and models along lines can drive along them (see [Moving along lines](#moving-along-lines)). It is set with the `scatter` key of a [vector layer](../../../three/layer/vector-layer/) over a `vector-tile` source.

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

Each instance has a position, a heading and a height of its own that stay the same on every tile, every zoom level and every reload. Instances follow the terrain, and a click picks the feature an instance belongs to. Lines draw instances only when [`spacing`](#spacing) is set (see [Along lines](#along-lines)).

A tile draws at most [`maxPerTile`](#maxpertile) instances: an even share of the instances of the finer tiles, so zooming in only adds instances. A layer whose only material is `scatter` (or `trees`), on a `vector-tile` source with a URL, keeps loading finer tiles past the source's `maxZoom` until it draws every instance (zoom 17 at 300 per hectare). A layer that mixes `scatter` with other materials, or a PMTiles source, stops at `maxZoom`.

Instances thin out with distance: each one dithers out once the instances of its level come closer than 8 pixels on screen. Without an [`impostor`](#impostor), an instance shorter than 2 pixels on screen also fades out. An instance out of view casts its shadow only while it is at least 2 pixels tall and close enough to the view for its shadow to fall in it (within 6 times its height, the shadow of a sun 10° above the horizon).

Polygons have no filter of their own. To place instances in some polygons only, use a source layer that holds only them, list the property values each model is placed in with [`modelProperty`](#modelproperty), or hide the others with `show` from a [feature evaluator](../../../three/api/feature-evaluator/). A polygon whose value matches no model is skipped before its instances are placed; a polygon hidden with `show` still has its instances built.

## Along lines

With [`spacing`](#spacing), each line holds rows of instances `spacing` meters apart, [`offsets`](#offsets) meters beside the line. A row on the right of the line's direction has a positive offset, a row on the left a negative one. This example puts a tree every 12 meters on both sides of the streets of OpenMapTiles `transportation`:

```typescript
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["transportation"],
  trees: {
    modelProperty: "class",
    models: [{ url: "https://example.com/models/oak.glb", values: ["minor", "tertiary"] }],
    spacing: 12,
    offsets: [-8, 8],
    // The transportation layer also holds polygons (squares, piers): leave them empty.
    density: 0,
  },
});
```

```
  north ↑
  ─┼────┼────┼────┼────┼─   a grid of lines fixed on the ground,
   │    │    │    │    │    `spacing` meters apart
 ━━●━━━━●━━━━●━━━━●━━━━●━━  the line: one instance where it crosses the grid
   │    │    │    │    │
  zoomed out: ●─────────●─────────●   every 2nd one stays, then every 4th…
```

An instance stands where the line crosses a grid of parallels and meridians `spacing` meters apart. A line running more north–south than east–west crosses the parallels, the others cross the meridians. Instances therefore stay in place however tiles cut the line, and a coarser tile keeps every second instance of its children, then every fourth, so zooming in only adds instances. On a straight line the instances are `spacing` apart when the line runs along a parallel or a meridian, and up to 1.4 times that on a diagonal. Where a line bends from one direction to the other, of two instances closer than half of `spacing` only one is kept.

Along a line, [`heading`](#heading) is measured from the line's direction. A row left of the line is turned half a turn, so a model faces the line the same way on both sides: with `heading: 0`, parked cars on both sides of a two-way street face the way their lane goes.

## Moving along lines

With [`speed`](#speed), the instances along lines drive along their row, in meters per second. A row right of the line (or on it) drives in the line's direction, a row left of it drives against it, so `offsets: [-2, 2]` gives two-way traffic. Each instance keeps its model and size, and faces the way it drives, turned by [`heading`](#heading).

```typescript
const view = new ThreeView({ container, animation: true });

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["transportation"],
  scatter: {
    url: "https://example.com/models/car.glb",
    spacing: 30,
    offsets: [-2, 2],
    heading: 0,
    speed: 12,
    density: 0,
  },
});
```

```
 one row, in one tile:   P0 ──── P1 ──── P2 ──── P3
                          🚗A     🚙B     🚕C      ·     each instance drives through
 a moment later:            🚗A     🚙B     🚕C          the places after its own
 past the last place:    🚕C ···  the instance leaves the row and comes back in at P0
```

An instance drives through the places of the instances after it in its row, following the terrain between them. Past the last place it leaves the row for one gap and comes back in at the first place. A row ends where the tile ends and where the line's feature ends, so instances leave and enter there: at a tile's edge the traffic of the two tiles is not joined. A coarser tile far from the camera has fewer instances in each row, which drive the same way.

The view renders only when something changes, so the instances move only while frames render: create the view with `animation: true`. A moving instance under 2 pixels tall is not drawn, impostor or not.

## Levels of detail and impostors

A model file can hold levels of detail as `MSFT_lod`, finest first. A level of `T` triangles finer than the coarsest is drawn only for instances at least `√(T / 0.25)` pixels tall on screen, so a detailed level costs nothing for small instances. The [`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) command writes such a file from a detailed model.

With [`impostor`](#impostor), instances under 64 pixels tall are drawn as impostors, and taller ones as the model's coarsest level, however many triangles it has: a flat image of the model, seen from the direction closest to the camera's, lit by the model's normals. The images are made from the finest level when the model loads, two textures of 1024 × 1024 pixels per model. They use each part's base color, color texture, vertex colors and alpha test, and the parts' roughness and metalness averaged over their surfaces, so a model whose look depends on other material features differs as an impostor. Neighboring levels and the impostor dither over each other across 1.5 times the switch height.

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

### geometryTypes

**Type:** `("point" | "line" | "polygon")[] | undefined`

**Description:** Source geometry the instances come from: `"point"` puts one instance at each point feature, `"line"` puts rows along lines (needs [`spacing`](#spacing)), and `"polygon"` scatters instances inside polygons (by [`density`](#density)). Leave a type out to place nothing on that geometry, for example when a source layer mixes points and lines. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `["point", "line", "polygon"]`

**Example:**

```typescript
{
  scatter: {
    url,
    geometryTypes: ["line"],
    spacing: 25
  }
}
```

### heading

**Type:** `number | undefined`

**Description:** Heading of every instance in degrees clockwise. In polygons and at points it is measured from north, along lines from the line's direction (see [Along lines](#along-lines)). A glTF model faces +Z, so with `heading: 0` its +Z axis points north, or along the line. When unset, each instance gets a stable random heading. An update with `undefined` or `null` unsets it. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `undefined` (a random heading per instance)

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 25,
    offsets: [5],
    heading: 90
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

### offsets

**Type:** `number[] | undefined`

**Description:** Rows of instances along lines, each the given number of meters beside the line: right of the line's direction when positive, left when negative. Every row holds an instance at each place along the line. Used with [`spacing`](#spacing). Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `[0]` (one row on the line)

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 10,
    offsets: [-6, 6]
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

### spacing

**Type:** `number | undefined`

**Description:** Meters between neighbouring instances along lines (see [Along lines](#along-lines)). When unset, lines draw no instances. An update with `undefined` or `null` unsets it. Applies to tiles loaded after [`layer.update()`](../../../three/layer/about/#updating-and-deleting).

**Default:** `undefined`

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 25
  }
}
```

### speed

**Type:** `number | undefined`

**Description:** Meters per second the instances along lines drive along their row: forward on rows right of the line (and on it), backward on rows left of it (see [Moving along lines](#moving-along-lines)). Needs a view created with `animation: true`. Applies at once.

**Default:** `0` (they stand still)

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 30,
    offsets: [-2, 2],
    speed: 12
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
- [MapLibre style: models on fill and line layers](../../../maplibre_style/maplibre-style-plugin/#models-on-fill-and-line-layers)
