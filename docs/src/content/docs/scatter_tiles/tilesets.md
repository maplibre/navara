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
| `lods`            | Whether far tiles draw coarser [levels of detail](#levels-of-detail) of the models: `true`, or `{ "triangles": [finest, …, coarsest] }`. A model of `models` can have its own `lods`. Default `false`. |

A point where no model may be placed (no model lists its `modelProperty` value) draws nothing, and the command prints how many there are. An unknown field is an error.

## Models

A model is a GLB file, Y up, in meters, with its origin at its foot. It keeps its data in the GLB itself (one embedded buffer, embedded images), which rules out meshopt compression and its fallback buffer. Draco-compressed geometry is copied as it is, unless `lods` makes levels of the model. Skinned models are not supported, and animations are dropped. A model with levels of detail (`MSFT_lod`) needs `lods`.

## Levels of Detail

By default every tile draws the model as it is, so a detailed model costs as much for a distant tree as for a near one. With `lods`, far tiles draw a coarser level of the model, and closer tiles replace them with finer ones:

```json
{
  "input": "trees.geojson",
  "output": "forest",
  "url": "oak.glb",
  "lods": true
}
```

- A model that already holds levels, as [`navara-scatter-tiles lods`](../levels-of-detail/) writes them, keeps them.
- Any other model gets levels of about 150000, 30000, 6000 and 1000 triangles, or of the numbers in `{ "triangles": [12000, 3000, 800] }`, made [as the `lods` command makes them](../levels-of-detail/#how-the-levels-are-made). The finest level is the model as it is, unless it has more triangles than the first number or a sheared part (rotated under an uneven scale). Materials are not changed. The whole scene of the file is one model. Points and lines are drawn only by a finest level that is the model as it is. A Draco-compressed model that gets levels is written uncompressed, its finest level included.
- A model with no more triangles than the coarsest level is written as without `lods`.

The command prints the triangles of each level:

```
oak.glb: 20000 instances, 739 tiles, 7 levels, levels of detail of 11991, 2970, 758 triangles (oak/)
```

A level of `T` triangles takes over in a tile whose nearest instances may be `√(T / 0.25)` pixels tall, and at least 1.6 times as tall as where the next coarser level takes over (64 pixels for the coarsest). This is the rule of a [`scatter`](../../three/material/scatter-material/#levels-of-detail-and-impostors) layer, at the default [`maxSse`](../../three/material/model-material/#maxsse) of `8`. A higher `maxSse` on the layer keeps the coarser levels longer.

The levels change with the tiles, at once and without a fade. The same instance lies in a tile of each level with its own `batchId`, so recognize an instance, for example to keep it highlighted, by one of its `properties`.

## Output

```
forest/tileset.json                root: one child per model
forest/<model>/tileset.json        that model's tiles (an external tileset)
forest/<model>/<level>/<x>_<y>.glb
forest/<model>/lod<n>.bin          with lods: the geometry of each level of detail, 0 the finest
forest/<model>/textures.bin        with lods: the images of the model
```

`<model>` is the model's file name without its extension (`broadleaf`), or `model-<index>` when it holds other characters than letters, digits, `_` and `-`. A name already taken, in any letter case, gets `-2`, `-3` and so on.

Without `lods`, each model is a quadtree with `ADD` refinement. A tile draws at most `maxPerTile` instances: the ones with the lowest rank, a stable hash of the position, that its ancestors do not draw. Every level is therefore an even sample of the instances, and a closer level only adds instances. A tile's geometric error is the spacing of the instances drawn so far, and at least the size of the largest instance it leaves to its children. Points closer than about 2 cm to each other cannot be split into more tiles, so one tile may draw more than `maxPerTile` of them.

With `lods`, the quadtree has `REPLACE` refinement: the children of a tile draw its instances again and add more, still with the coarsest level of detail, until every instance is drawn. Closer tiles then draw the same instances with finer levels, in tiles of at most a million triangles. A tile holds more only when one instance does, or when it is already about 1 m wide. All tiles read the model from the shared `.bin` files next to them, so keep the directory as it is written.

## Limits

- Instances stand at their input height. Nothing places them on terrain, so with terrain the input needs ellipsoidal heights of the ground.
- Without `lods`, every tile carries its own copy of the model, so a large textured model grows every tile.
- With `lods`, the model's files are downloaded once, but each tile in view still takes its own GPU memory for the model and its textures, and there are more tiles.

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

From a script, `lods` is `true` or `false`, and draws the levels the models hold. `addModelLods(glb, triangles?)` returns a model's GLB with levels, made as the command makes them:

```typescript
import { addModelLods, buildScatterTiles } from "@navaramap/scatter-tiles";

const oak = await addModelLods(oakGlb, [12000, 3000, 800]);
const { files } = buildScatterTiles(geojson, [oak], { url: "oak.glb", lods: true });
```
