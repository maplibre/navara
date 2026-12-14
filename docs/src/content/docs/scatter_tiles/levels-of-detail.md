---
title: Levels of Detail
description: Turning a detailed model, such as a tree, into one GLB holding its levels of detail for a scatter layer.
sidebar:
  order: 3
since: 0.3.2
---

`navara-scatter-tiles lods` turns a detailed model, such as a tree, into one GLB holding its levels of detail as `MSFT_lod`, finest first. A [`scatter`](../../three/material/scatter-material/#levels-of-detail-and-impostors) layer, such as the trees of [`TreesPlugin`](../../three_plugins/treesplugin/), reads them and draws each tree with the level its height on screen calls for, so a model of a million triangles can stand in a forest.

```bash
npx navara-scatter-tiles lods island_tree/main.gltf island.glb
```

```
LOD0: 146544 triangles
LOD1: 29811 triangles
LOD2: 5459 triangles
```

```typescript
// `trees` is a TreesPlugin added to the view.
trees.addLayer({
  source: tiles,
  sourceLayers: ["forest"],
  trees: { url: "https://example.com/models/island.glb" },
});
```

## Options

```
navara-scatter-tiles lods <model.gltf | model.glb> <out.glb>
                          [--node <name>] [--triangles 150000,30000,6000]
```

| Option        | Description                                                                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--triangles` | Triangles of each level, finest first. Default `150000,30000,6000`. Each part of the model gets its share, so the totals land close to these numbers.                            |
| `--node`      | The model's root node, by name, when the file holds several models side by side (for example three variants of one tree). Its translation is dropped, so the model stands at the origin. |

At the default [`quality`](../../three/material/scatter-material/#quality), a `scatter` layer draws the coarsest level for trees from 64 pixels tall on screen, and smaller trees as impostors. A finer level of `T` triangles is drawn only for trees at least `√(T / 0.25)` pixels tall, so the triangle counts set where the finer levels switch. With the defaults the levels switch at 64, about 345 and about 775 pixels; a lower `quality` moves them up. A tileset built with [`navara-scatter-tiles`](../tilesets/) takes the finest level alone, not a file of levels.

## How the Levels Are Made

- **Leaves**: primitives with an alpha material (`MASK` or `BLEND`), or made of at least 200 separate pieces of at most 64 triangles each (such as leaves or needles modeled as geometry). Each leaf is first simplified inside its outline. Then an even share of the leaves is kept, and each kept leaf grows around its center by `1 / √share`, at most 4 times, so the crown keeps about its cover.
- **Branches and trunk**: simplified by edge collapse. Small detached pieces are dropped.

## Materials

- `BLEND` materials become alpha-tested (`MASK`, cutoff `0.5`), because blended surfaces cannot draw into Navara's G-buffer.
- `KHR_materials_*` extensions (specular, IOR, clearcoat, and the like) are dropped: on bark and leaves they cost a heavier material for no visible change.
- Textures are kept as they are.

## Model Requirements

The model is a glTF or GLB file, Y up, in meters, with its origin at the foot of the trunk. Only triangle primitives are kept.
