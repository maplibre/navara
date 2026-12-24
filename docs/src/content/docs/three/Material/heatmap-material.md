---
title: HeatmapMaterial
description: Point density heatmap material for navara_three
since: 0.3.2
sidebar:
  order: 595
---

`HeatmapMaterial` draws the points of a [`vector`](../../../three/layer/vector-layer/) layer as a density heatmap, like MapLibre's `heatmap` layer. Each point adds a Gaussian kernel to the layer's density, and the density is colored through a color ramp. Set it via the `heatmap` key.

For a heatmap of elevation from a DEM, use [ElevationHeatmapMaterial](../../../three/material/elevation-heatmap-material/) instead.

## Use Cases

- Showing where events (incidents, sightings, sensor readings) concentrate
- Summarizing many overlapping points that would hide each other as markers

## Properties

### radius

**Type:** `number | undefined`

**Default:** `30`

**Description:** Radius of influence of each point in screen pixels, as MapLibre's `heatmap-radius`: the kernel has faded to about 1% of its peak this far from the point, so one point's blob is about twice this wide. As in MapLibre, every kernel lies on the ground and is sized at the ground resolution of the surface at the center of the view: seen from straight above it has this radius, and in a tilted view far kernels are smaller and near ones larger, up to twice this radius. That surface is the drawn terrain at the center of the view, taken no farther than the camera's height above the ground over the sine of 15 degrees, so in a view near the horizon kernels do not swell with the distance to the center. While a drag moves the camera the size holds; a tilt keeps it until the view comes within 15 degrees of the horizon, and from there shrinks it as the camera sinks; a pinch or wheel zoom changes it as it goes, and it is measured again once the camera comes to rest.

### weight

**Type:** `number | undefined`

**Default:** `1`

**Description:** How much one point adds to the density, as `heatmap-weight`. A point with weight `0` adds nothing.

### intensity

**Type:** `number | undefined`

**Default:** `1`

**Description:** Multiplies every kernel, as `heatmap-intensity`. Raise it to reach the top of the ramp with fewer points.

### opacity

**Type:** `number | undefined`

**Default:** `1`

**Description:** Opacity of the colored heatmap, from `0` to `1`.

### colorMap

**Type:** `Float32Array | undefined`

**Default:** MapLibre's default `heatmap-color`: transparent at density 0, then royal blue, cyan, lime, yellow and red at density 1.

**Description:** Color ramp over density 0 to 1, as flattened straight-alpha RGBA (4 numbers per entry, each from `0` to `1`), entries evenly spaced. [`ColorMap.flatten()`](../../../three/api/colormap/) produces this layout with every alpha set to 1. Density above 1 takes the last entry. Give the first entry an alpha of `0`, so the map shows through where there are no points.

### geometryTypes

**Type:** `("point" | "line" | "polygon")[] | undefined`

**Default:** `["point"]`

**Description:** Source geometry whose vertices become kernels. Every position of a polygon ring is a kernel, as in MapLibre: a closed ring repeats its first position (vector tile rings are always closed), which gives that vertex double weight. See [Deriving representations with geometryTypes](../../../three/layer/vector-layer/#deriving-representations-with-geometrytypes).

## Per-feature radius and weight

`radius` and `weight` can be set per feature through [feature evaluation](../../../three/api/feature-evaluator/) by returning `radius` and `weight`. A feature without them uses the material's values, and so does a feature that returns a negative `radius`.

## Limits

- The heatmap is drawn over every other layer except transparent ones, whatever the layer order.
- On terrain, each kernel is a flat disc at its point's ground height; it does not follow the slope.
- A point hidden behind terrain adds nothing to the density.

## Usage Example

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container: document.getElementById("map") });
await view.init();

const points = view.addSource({
  type: "geojson",
  data: "https://example.com/sightings.geojson",
});
view.addLayer({
  type: "vector",
  source: points,
  heatmap: {
    radius: 40,
    intensity: 2,
    opacity: 0.85,
  },
});
```

## Related Resources

- [Vector Layer](../../../three/layer/vector-layer/): how to use this material
- [ElevationHeatmapMaterial](../../../three/material/elevation-heatmap-material/): color a DEM by elevation
- [MapLibre Style support](../../../maplibre_style/supported-features/): how the `heatmap` layer of a MapLibre style maps to this material
