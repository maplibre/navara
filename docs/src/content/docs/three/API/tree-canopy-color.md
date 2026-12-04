---
title: Tree Canopy Color
description: API Reference for the color of a tree model seen from above
sidebar:
  order: 1025
since: 0.3.2
---

`treeCanopyColor()` returns the color of a tree model seen from above, to paint the polygons of a forest under its trees with a draped fill (see [TreesMaterial: Forest fill](../../../three/material/trees-material/#forest-fill)). Far away a tile draws few trees, so the fill carries the forest there.

## Basic Usage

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

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  polygon: {
    clampToGround: true,
    color: (await treeCanopyColor(url)) ?? new Color().setStyle("#3f6b3a"),
  },
});
```

## Functions

### treeCanopyColor()

```typescript
treeCanopyColor(url: string): Promise<Color | undefined>
```

**Description:** Loads the model at `url` (the same model the trees load, fetched once) and returns the average base color of its surfaces that face up, from its finest level of detail. Each surface counts by the area it shows from above and darkens with its tilt, so trunk sides and the undersides of crowns count for nothing. Color textures and vertex colors are averaged in.

The color matches the trees' hue, not their lit brightness: crowns seen from the side render darker than flat ground under most lights. In one measured scene, the fill matching the lit trees was about 0.45 times this color in linear light.

#### Parameters

| Parameter | Type     | Description                                    |
| --------- | -------- | ---------------------------------------------- |
| `url`     | `string` | URL of the tree model, as `TreesMaterial.url`. |

#### Returns

`Promise<Color | undefined>`: the color, or `undefined` when the model cannot be loaded or shows nothing from above.

## Related Resources

- [TreesMaterial](../../../three/material/trees-material/)
- [Color](../../../three/api/color/)
