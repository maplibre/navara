---
title: GeoJSON Source
description: A geojson source (from a URL or inline)
sidebar:
  order: 310
---

A `geojson` source provides vector data from a GeoJSON document, either fetched from a URL or given inline. Render it with a [`vector`](../../../three/layer/vector-layer/) layer.

## Properties

| Property | Type                                          | Default    | Description                                                                 |
| -------- | --------------------------------------------- | ---------- | -------------------------------------------------------------------------- |
| `type`   | `"geojson"`                                   | (required) | Source type.                                                               |
| `url`    | `string`                                      | —          | URL to fetch the GeoJSON from. Mutually exclusive with `data`. Takes precedence when both are given. |
| `data`   | `FeatureCollection \| Feature \| Geometry`    | —          | Inline GeoJSON document. Used when `url` is not given.                     |
| `crs`    | `string`                                      | —          | Coordinate reference system of the data.                                   |
| `tiled`  | `boolean`                                     | `false`    | Build a tiled spatial index (GeoJSON-VT) for large datasets.              |
| `lineMetrics` :since[0.3.2] | `boolean`                      | `false`    | Measure where each point of a line lies along the whole line, which a polyline [`gradient`](../../../three/material/polyline-material/#gradient) needs. Without it, the lines draw with `color` instead of a gradient. Leave it off when no layer of the source has a gradient: it adds work and memory for every line. |
| `maxZoom` :since[0.3.2] | `number`                      | `18`       | Zoom level down to which lines and polygons drawn as tiles (a `polygon` or `polyline` with `clampToGround` or `tiled`) are split into tiles, as MapLibre's `maxzoom`. Closer in, the tiles of this level are drawn. Shapes keep every vertex of the data at this level and closer in, so the value sets how many tiles are built and how large they are, not the detail drawn. A fraction is rounded down, and values outside `0` to `24` are clamped. The source reads it when its layers are built: [`update()`](../../../three/source/about/#update) with another value reloads them. |
| `buffer` :since[0.3.2] | `number`                      | —          | Width of the strip around each tile that also keeps the shapes of its neighbors, in pixels of a 512-pixel tile, as MapLibre's `buffer`. A draped line that ends or runs closer to a tile edge than half its width keeps its whole cap and sides only where the strip reaches it: a strip of `b` keeps those of lines up to `2b` pixels wide when the view's zoom is the tile's level. It applies to a layer whose `polygon` and `polyline` drawn as tiles all drape (`clampToGround`). A layer that also draws one as tiles in 3D (`tiled` without `clampToGround`) always takes `8`, as each of its tiles draws the whole strip where the neighboring tile draws too. Without `buffer`, a layer with a draped `polyline` takes `128`, a quarter of a tile, as MapLibre's default, and other layers take `8`. A wider strip copies more of each shape into the neighboring tiles: `128` takes about twice the tile geometry and memory of `8`, for lines and polygons alike. A source of thin lines only can use a small value, such as `16`. Values outside `0` to `512` are clamped. The source reads it when its layers are built: [`update()`](../../../three/source/about/#update) with another value reloads them. An update without `buffer`, or with `null` or `NaN`, keeps the current value; to go back to the default, add a new source without it. |

## Examples

```typescript
import ThreeView from "@navaramap/three";

// From a URL
const roads = view.addSource({
  type: "geojson",
  url: "https://example.com/roads.geojson",
});
view.addLayer({ type: "vector", source: roads, polyline: { color: 0xffffff } });

// Inline
const pins = view.addSource({
  type: "geojson",
  data: {
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "Point", coordinates: [139.767, 35.681] }, properties: {} },
    ],
  },
});
view.addLayer({ type: "vector", source: pins, point: { color: 0xff0000, size: 8 } });
```

### A gradient along lines :since[0.3.2]

A polyline [`gradient`](../../../three/material/polyline-material/#gradient) needs `lineMetrics: true` on the source. The source reads it when its layers are built: [`update()`](../../../three/source/about/#update) with another value reloads them.

```typescript
import ThreeView, { Color } from "@navaramap/three";

const route = view.addSource({
  type: "geojson",
  url: "https://example.com/route.geojson",
  lineMetrics: true,
});
view.addLayer({
  type: "vector",
  source: route,
  polyline: {
    width: 6,
    gradient: [
      { progress: 0, color: new Color().setStyle("#2979ff") },
      { progress: 1, color: new Color().setStyle("#d50000") },
    ],
  },
});
```

## Related Resources

- [About Source](../../../three/source/about/)
- [Vector Layer](../../../three/layer/vector-layer/): `point`, `polyline`, `polygon`, `text`, `billboard`
