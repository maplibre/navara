---
title: Scatter Model Top Color
description: API Reference for the color of a scatter model seen from above
sidebar:
  order: 1025
since: 0.3.2
---

`scatterModelTopColor()` returns the color of a [scatter](../../../three/material/scatter-material/) model seen from above. Use it to paint the polygons a scatter covers with a draped fill under the models, which carries them far away, where a tile draws few instances. [TreesPlugin](../../../three_plugins/treesplugin/#canopy-fill) uses it for the canopy fill of a forest.

## Basic Usage

```typescript
import ThreeView, { Color, scatterModelTopColor } from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});
const url = "https://example.com/models/oak.glb";

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  polygon: {
    clampToGround: true,
    color: (await scatterModelTopColor(url)) ?? new Color().setStyle("#3f6b3a"),
  },
});
```

## Functions

### scatterModelTopColor()

```typescript
scatterModelTopColor(url: string): Promise<Color | undefined>
```

**Description:** Loads the model at `url` (the same model the scatter layers load, fetched once) and returns the average base color of its surfaces that face up, from its finest level of detail. Each surface counts by the area it shows from above and darkens with its tilt, so the sides and undersides of the model count for nothing. Color textures and vertex colors are averaged in.

The color matches the model's hue, not its lit brightness. Tree crowns seen from the side render darker than flat ground under most lights: in one measured scene, the fill matching the lit trees was about 0.45 times this color in linear light.

#### Parameters

| Parameter | Type     | Description                                          |
| --------- | -------- | ---------------------------------------------------- |
| `url`     | `string` | URL of the model, as `ScatterMaterial.url`.          |

#### Returns

`Promise<Color | undefined>`: the color, or `undefined` when the model cannot be loaded or shows nothing from above.

## Related Resources

- [ScatterMaterial](../../../three/material/scatter-material/)
- [TreesPlugin](../../../three_plugins/treesplugin/)
- [Color](../../../three/api/color/)
