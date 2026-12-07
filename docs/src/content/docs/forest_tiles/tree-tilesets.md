---
title: Tree Tilesets
description: Writing a 3D Tiles tileset of instanced trees from the tree points of a GeoJSON file.
sidebar:
  order: 2
since: nightly
---

`navara-forest-tiles <config.json | config.mjs>` writes a [3D Tiles 1.1](https://docs.ogc.org/cs/22-025r4/22-025r4.html) tileset of instanced trees from the `Point` and `MultiPoint` features of a GeoJSON file. Every tile draws one tree model per species once, with `EXT_mesh_gpu_instancing`, and each tree is a feature (`EXT_instance_features`) with its own properties (`EXT_structural_metadata`), so a click picks one tree.

Navara renders the result as any 3D Tiles source:

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const forest = view.addSource({ type: "3d-tiles", url: "forest/tileset.json" });
view.addLayer({ type: "3d-tiles", source: forest, model: {} });
```

## Configuration

Paths are relative to the configuration file, and `output` must not exist or must be empty.

```json
{
  "input": "trees.geojson",
  "output": "forest",
  "models": { "default": "broadleaf.glb", "needleleaved": "conifer.glb" },
  "species": "leaf_type",
  "size": "height",
  "rotation": "heading",
  "properties": ["species", "height"],
  "maxTreesPerTile": 2000
}
```

| Field              | Description                                                                                                                                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`            | GeoJSON file. Coordinates are `[lng, lat, height]`, the height ellipsoidal in meters, 0 when absent.                                                                                                  |
| `output`           | Directory of the tileset.                                                                                                                                                                             |
| `model` / `models` | One model for every tree, or models by the value of the `species` property. Trees without that property use `"default"`.                                                                              |
| `species`          | Property that picks a tree's model.                                                                                                                                                                   |
| `size`             | Property with the tree's height in meters. A tree without it keeps its model's height.                                                                                                                |
| `rotation`         | Property with the tree's heading in degrees clockwise from north. A tree without it gets a random heading that is stable for its position.                                                            |
| `properties`       | Properties kept per tree: input keys, or `{ "id": "input key" }`. Default: every key. Keys that are not valid metadata ids (`[a-zA-Z_][a-zA-Z0-9_]*`) are renamed, and the command prints the new ids. |
| `maxTreesPerTile`  | Most trees drawn by one tile. Default `2000`.                                                                                                                                                         |

## Models

A model is a GLB file, Y up, in meters, with its origin at the foot of the trunk. It keeps its data in the GLB itself (one embedded buffer, embedded images), which rules out meshopt compression and its fallback buffer. Draco-compressed geometry is copied as it is. Skinned models are not supported, and animations are dropped.

## Output

```
forest/tileset.json            root: one child per species
forest/<species>/tileset.json  that species' tiles (an external tileset)
forest/<species>/<level>/<x>_<y>.glb
```

Each species is a quadtree with `ADD` refinement. A tile draws at most `maxTreesPerTile` trees: the ones with the lowest rank, a stable hash of the tree's position, that its ancestors do not draw. Every level is therefore an even sample of the trees, and a closer level only adds trees. A tile's geometric error is the spacing of the trees drawn so far.

## Limits

- Trees stand at their input height. Nothing places them on terrain, so with terrain the input needs ellipsoidal heights of the ground.
- Every tile carries its own copy of the model, so a large textured model grows every tile.

## From a Script

`treesFromGeoJson(geojson, options)` reads trees as the command does, and `buildTreeTiles(trees, models, options)` returns the files as a `Map` of paths to bytes, so the tileset can be written anywhere.

```typescript
import { buildTreeTiles, treesFromGeoJson } from "@navaramap/forest-tiles";

const { trees } = treesFromGeoJson(geojson, { species: "leaf_type", size: "height" });
const { files } = buildTreeTiles(trees, { default: broadleafGlb, needleleaved: coniferGlb }, {
  maxTreesPerTile: 2000,
});
for (const [path, bytes] of files) {
  // Write `bytes` to `forest/${path}`.
}
```
