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

At the default [`quality`](../../three/material/scatter-material/#quality), a `scatter` layer draws the coarsest level for trees from 64 pixels tall on screen, and smaller trees as impostors. A finer level of `T` triangles is drawn only for trees at least `√(T / 0.25)` pixels tall, so the triangle counts set where the finer levels switch. With the defaults the levels switch at 64, about 345 and about 775 pixels; a lower `quality` moves them up. A tileset built with [`navara-scatter-tiles`](../tilesets/#levels-of-detail) draws the levels of such a file when its configuration sets `lods`, which also makes the levels of a model that holds none.

## How the Levels Are Made

- **Leaves**: the separate pieces of a primitive that have at most 64 triangles each. With an alpha material (`MASK` or `BLEND`), any number of them are leaves, and so are heavier pieces of at most 1/200 of the primitive's triangles. Without one, there must be at least 200 (such as needles modeled as geometry). A piece more than 3 times as long as the typical one is a branch or a trunk, not a leaf. Each leaf is first simplified inside its outline. Then an even share of the leaves is kept, and each kept leaf grows around its center by `1 / √share`, at most 4 times and only inside the box around all the leaves, so the crown keeps about its cover and its size.
- **Branches and trunk**: everything else, simplified by edge collapse. Small detached pieces are dropped. A surface moves by at most 5% of its size, and a primitive never loses all its pieces, so a level can have more triangles than asked.

## Materials

- `BLEND` materials become alpha-tested (`MASK`, cutoff `0.5`), because blended surfaces cannot draw into Navara's G-buffer.
- `KHR_materials_*` extensions (specular, IOR, clearcoat, and the like) are dropped: on bark and leaves they cost a heavier material for no visible change.
- Textures, texture coordinates and vertex colors are kept as they are.

## Model Requirements

The model is a glTF or GLB file, Y up, in meters, with its origin at the foot of the trunk. Only triangles are kept (lists, strips and fans), not points and lines. Draco-compressed geometry is read, and the output is written uncompressed.
