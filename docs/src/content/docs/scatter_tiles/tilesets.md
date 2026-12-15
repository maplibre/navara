---
title: Tilesets
description: Writing a 3D Tiles tileset of instanced glTF models from the points of a GeoJSON file.
sidebar:
  order: 2
since: 0.3.2
---

`navara-scatter-tiles <config.json | config.mjs>` writes a [3D Tiles 1.1](https://docs.ogc.org/cs/22-025r4/22-025r4.html) tileset of instanced glTF models from the `Point` and `MultiPoint` features of a GeoJSON file. Every tile draws each of its models once, with `EXT_mesh_gpu_instancing`, and each instance is a feature (`EXT_instance_features`) with its own properties (`EXT_structural_metadata`), so a click picks one instance.

Navara renders the result as any 3D Tiles source:

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const forest = view.addSource({ type: "3d-tiles", url: "forest/tileset.json" });
view.addLayer({ type: "3d-tiles", source: forest, model: {} });
```

## Configuration

The fields after `input` and `output` have the names and meanings of the [`scatter`](../../three/material/scatter-material/) material. Paths are relative to the configuration file, and `output` must not exist or must be empty.

```json
{
  "input": "trees.geojson",
  "output": "forest",
  "models": [
    { "url": "broadleaf.glb", "weight": 3 },
    { "url": "conifer.glb", "values": ["needleleaved"] }
  ],
  "modelProperty": "leaf_type",
  "sizeProperty": "height",
  "headingProperty": "heading",
  "properties": ["species", "height"],
  "maxPerTile": 4096
}
```

| Field             | Description                                                                                                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`           | GeoJSON file. Coordinates are `[lng, lat, height]`, the height ellipsoidal in meters, 0 when absent.                                                                                                                                                                        |
| `output`          | Directory of the tileset.                                                                                                                                                                                                                                                   |
| `url`             | The model of every instance, when `models` is not given. One of `url` and `models` is needed.                                                                                                                                                                                                           |
| `models`          | Models of a mix: `{ url, weight?, values?, size?, sizeVariation? }`, as [`models`](../../three/material/scatter-material/#models) of the `scatter` material. Each point draws one, picked by its position in proportion to the weights, among the models whose `values` hold its `modelProperty`. |
| `modelProperty`   | The property whose value chooses among `models`: a key, or a path of keys such as `["attrs", "leaf"]` that also reads into nested objects stored as JSON text. Default: by weight alone.                                                                                       |
| `size`            | Height of an instance in meters. Default: the model's own.                                                                                                                                                                                                                  |
| `sizeVariation`   | Spread of heights around `size`: each instance is `size * (1 ± sizeVariation)`. Default `0`.                                                                                                                                                                               |
| `sizeProperty`    | The property with an instance's height in meters, a key or a path. A point that has it keeps that height, without `size` and `sizeVariation`.                                                                                                                              |
| `heading`         | Heading of every instance in degrees clockwise from north. Default: a random heading that is stable for the position.                                                                                                                                                      |
| `headingProperty` | The property with an instance's heading in degrees clockwise from north, a key or a path. A point that has it uses it instead of `heading`.                                                                                                                                |
| `properties`      | Properties kept per instance: top-level keys, or `{ "id": key or path }`. Default: every top-level key. Keys that are not valid metadata ids (`[a-zA-Z_][a-zA-Z0-9_]*`) are renamed, and the command prints the new ids.                                                     |
| `maxPerTile`      | Most instances drawn by one tile. Default `4096`.                                                                                                                                                                                                                           |

A point where no model may be placed (no model lists its `modelProperty` value) draws nothing, and the command prints how many there are. An unknown field is an error.

## Models

A model is a GLB file, Y up, in meters, with its origin at its foot. It keeps its data in the GLB itself (one embedded buffer, embedded images), which rules out meshopt compression and its fallback buffer. Draco-compressed geometry is copied as it is. Skinned models and models with levels of detail (`MSFT_lod`) are not supported, and animations are dropped.

## Output

```
forest/tileset.json                root: one child per model
forest/<model>/tileset.json        that model's tiles (an external tileset)
forest/<model>/<level>/<x>_<y>.glb
```

`<model>` is the model's file name without its extension (`broadleaf`), or `model-<index>` when it holds other characters than letters, digits, `_` and `-`. A name already taken, in any letter case, gets `-2`, `-3` and so on.

Each model is a quadtree with `ADD` refinement. A tile draws at most `maxPerTile` instances: the ones with the lowest rank, a stable hash of the position, that its ancestors do not draw. Every level is therefore an even sample of the instances, and a closer level only adds instances. A tile's geometric error is the spacing of the instances drawn so far, and at least the size of the largest instance it leaves to its children. Points closer than about 2 cm to each other cannot be split into more tiles, so one tile may draw more than `maxPerTile` of them.

## Limits

- Instances stand at their input height. Nothing places them on terrain, so with terrain the input needs ellipsoidal heights of the ground.
- Every tile carries its own copy of the model, so a large textured model grows every tile.

## From a Script

`buildScatterTiles(geojson, models, options)` takes the GeoJSON text, the GLB bytes of the models in the order of `url` or `models`, and the configuration without `input` and `output`. It returns the files as a `Map` of paths to bytes, so the tileset can be written anywhere. It runs in Node, which reads the package's WASM module from its files.

```typescript
import { buildScatterTiles } from "@navaramap/scatter-tiles";

const { files } = buildScatterTiles(geojson, [broadleafGlb, coniferGlb], {
  models: [{ url: "broadleaf.glb", weight: 3 }, { url: "conifer.glb", values: ["needleleaved"] }],
  modelProperty: "leaf_type",
  sizeProperty: "height",
});
for (const [path, bytes] of files) {
  // Write `bytes` to `forest/${path}`.
}
```
