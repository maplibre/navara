# @navaramap/scatter-tiles

Prepares instanced models for Navara. It writes a [3D Tiles 1.1](https://docs.ogc.org/cs/22-025r4/22-025r4.html) tileset of glTF models placed at points, such as a city's tree inventory, configured like the `scatter` material. Every tile draws each of its models once, with `EXT_mesh_gpu_instancing`, and each instance is a feature (`EXT_instance_features`) with its own properties (`EXT_structural_metadata`), so a click picks one instance. Navara renders the result as any 3D Tiles source:

```typescript
const forest = view.addSource({ type: "3d-tiles", url: "forest/tileset.json" });
view.addLayer({ type: "3d-tiles", source: forest, model: {} });
```

The tileset is built in Rust (`crates/navara_scatter_tiles`), compiled to the WASM module in `wasm/`.

## Command

`navara-scatter-tiles <config.json | config.mjs>` reads the `Point` and `MultiPoint` features of a GeoJSON file. Paths are relative to the configuration, and `output` must not exist or be empty. The other fields have the names and meanings of the `scatter` material:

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

| Field             | Meaning                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`           | GeoJSON file. Coordinates are `[lng, lat, height]`, the height ellipsoidal in meters, 0 when absent.                                                                |
| `output`          | Directory of the tileset.                                                                                                                                           |
| `url` / `models`  | One model for every instance, or a mix (which wins when both are given): `{ url, weight?, values?, size?, sizeVariation? }`, as `models` of the `scatter` material. |
| `modelProperty`   | The property whose value chooses among `models`: a key, or a path of keys into nested objects (also when stored as JSON text).                                      |
| `size`            | Height of an instance in meters. Default: the model's own.                                                                                                          |
| `sizeVariation`   | Spread of heights around `size`: `size * (1 ± sizeVariation)`. Default 0.                                                                                           |
| `sizeProperty`    | The property with an instance's height in meters (key or path). It replaces `size` and `sizeVariation` where a point has it.                                        |
| `heading`         | Heading of every instance in degrees clockwise from north. Default: a random heading that is stable for the position.                                               |
| `headingProperty` | The property with an instance's heading (key or path). It replaces `heading` where a point has it.                                                                  |
| `properties`      | Properties kept per instance: top-level keys, or `{ "id": key or path }`. Default: every top-level key. Invalid metadata ids are renamed.                           |
| `maxPerTile`      | Most instances drawn by one tile. Default 4096.                                                                                                                     |
| `lods`            | Whether far tiles draw coarser levels of detail: `true`, or `{ "triangles": [finest, …, coarsest] }`. Also per model of `models`. Default `false`.                  |

### Models

A model is a GLB file, Y up, in meters, with its origin at its foot. It keeps its data in the GLB itself (one embedded buffer, embedded images), which rules out meshopt compression and its fallback buffer; Draco-compressed geometry is copied as it is, unless `lods` makes levels of the model. Skinned models are not supported, and animations are dropped. A model with levels of detail (`MSFT_lod`, as the `lods` command writes) needs `lods`.

### `lods`

With `"lods": true`, far tiles draw a coarser level of the model and closer tiles replace them (`REPLACE` refinement). A model that holds levels keeps them; any other gets levels of about 150000, 30000, 6000 and 1000 triangles (or of `triangles`), made as [below](#levels-of-detail) but with its materials unchanged, and with the model as it is for the finest level unless it has more triangles than the first number or a sheared part; one with no more triangles than the coarsest is written as without `lods`. A Draco-compressed model that gets levels is written uncompressed, its finest level included. A level of `T` triangles takes over where an instance may be `√(T / 0.25)` pixels tall, and at least 1.6 times as tall as for the next coarser level (64 for the coarsest), as in a `scatter` layer, at the default `maxSse` of 8. An instance lies in a tile of each level with its own `batchId`: recognize it by its properties.

## Output

```
forest/tileset.json                root: one child per model
forest/<model>/tileset.json        that model's tiles (an external tileset)
forest/<model>/<level>/<x>_<y>.glb
forest/<model>/lod<n>.bin          with lods: the geometry of each level of detail, 0 the finest
forest/<model>/textures.bin        with lods: the images of the model
```

`<model>` is the model's file name without its extension, or `model-<index>`, with `-2`, `-3`… when the name is already taken in any letter case. Without `lods`, each model is a quadtree with `ADD` refinement. A tile draws at most `maxPerTile` instances: the ones with the lowest rank, a stable hash of the position, that its ancestors do not draw. Every level is therefore an even sample of the instances, and a closer level only adds instances. A tile's geometric error is the spacing of the instances drawn so far, and at least the size of the largest instance it leaves to its children. Points closer than about 2 cm to each other cannot be split into more tiles, so one tile may draw more than `maxPerTile` of them.

With `lods`, the children of a tile draw its instances again and add more, with the coarsest level of detail, until every instance is drawn; closer tiles then draw them with finer levels, at most a million triangles a tile, unless one instance has more or the tile is already about 1 m wide. The tiles read the model from the shared `.bin` files.

## Limits

- Instances stand at their input height. Nothing places them on terrain, so with terrain the input needs ellipsoidal heights of the ground.
- Without `lods`, every tile carries its own copy of the model, so a large textured model grows every tile.
- With `lods`, each tile in view still takes its own GPU memory for the model and its textures, and there are more tiles.

## Levels of detail

`navara-scatter-tiles lods <model.gltf | model.glb> <out.glb> [--node <name>] [--triangles 150000,30000,6000]` turns a detailed model, such as a tree, into one GLB holding its levels of detail as `MSFT_lod`, finest first, for a `scatter` layer of Navara, such as the trees of `TreesPlugin`. It prints the triangles of each level.

- Leaves (separate pieces of at most 64 triangles in an alpha material, or at least 200 of them in any other, such as needles modeled as geometry; in an alpha material also heavier pieces of at most 1/200 of the triangles; never a piece over 3 times as long as the typical one) are simplified inside each leaf's outline, then thinned: an even share of the leaves is kept, each grown around its center by `1 / √share` (at most 4×, inside the box around all the leaves), so the crown keeps about its cover and size. The rest is simplified by edge collapse, moving a surface by at most 5% of its size; small detached pieces are dropped, but never all of a primitive. A level may therefore be heavier than asked.
- `BLEND` materials become `MASK` (cutoff 0.5), and `KHR_materials_*` extensions are dropped. Texture coordinates and vertex colors are kept.
- `--node` picks the model by its root node's name when the file holds several side by side. Its translation is dropped, so the model stands at the origin.
- Draco-compressed geometry is read, and the output is written uncompressed.

## API

`buildScatterTiles(geojson, models, options)` takes the GeoJSON text, the GLB bytes of the models in the order of `url` or `models`, and the configuration without `input` and `output`, and returns the files as a `Map` of paths to bytes, so the tileset can be written anywhere. It runs in Node. Its `lods` is a boolean and draws the levels the models hold; `addModelLods(glb, triangles?)` returns a GLB with levels, made as the command makes them.
