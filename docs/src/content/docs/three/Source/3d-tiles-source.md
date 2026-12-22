---
title: 3D Tiles Source
description: A 3d-tiles (3D Tiles tileset) source
sidebar:
  order: 360
---

A `3d-tiles` source points at a 3D Tiles tileset (a `tileset.json` hierarchy). Render it with a [`3d-tiles`](../../../three/layer/3d-tiles-layer/) layer.

## Properties

| Property          | Type                | Default    | Description                                                                          |
| ----------------- | ------------------- | ---------- | ------------------------------------------------------------------------------------ |
| `type`            | `"3d-tiles"`        | (required) | Source type.                                                                         |
| `url`             | `string`            | (required) | URL of the `tileset.json`.                                                           |
| `crs`             | `string`            | —          | Coordinate reference system of the content.                                          |
| `featureIdLabels` :since[0.3.2] | `string[] \| "all"` | —          | Feature ID sets to read (3D Tiles 1.1), see [Feature ID sets](#feature-id-sets). |

## Supported Specifications

### 3D Tiles 1.0

Google Photorealistic 3D Tiles from Google Maps Platform are supported. A tile whose content format is not supported is skipped, and the rest of the tileset still renders.

| Tile Format                                  | Support                                                               |
| -------------------------------------------- | --------------------------------------------------------------------- |
| b3dm (Batched 3D Model)                      | ⚠️ glTF 2.0 payloads only                                             |
| pnts (Point Cloud)                           | ⚠️ Part of the feature table, see [PNTS attributes](#pnts-attributes) |
| i3dm (Instanced 3D Model)                    | ⚠️ Triangle meshes only                                               |
| cmpt (Composite)                             | ❌                                                                    |
| External tileset (`tileset.json` as content) | ✅                                                                    |

### PNTS attributes

Navara reads only part of the pnts feature table. Point colors are interpreted as sRGB. A tile without colors is drawn in the layer color. Point alpha (from `RGBA` or `CONSTANT_RGBA`) applies only when the layer material sets `transparent: true`; otherwise points are drawn opaque. Translucent points blend without being sorted, so where they overlap, the result can depend on the drawing order.

| Semantic                          | Support                               |
| --------------------------------- | ------------------------------------- |
| `POSITION`                        | ✅                                    |
| `POSITION_QUANTIZED`              | ✅                                    |
| `RTC_CENTER`                      | ✅                                    |
| `RGB`                             | ✅                                    |
| `RGBA`                            | ✅                                    |
| `RGB565`                          | ✅                                    |
| `CONSTANT_RGBA`                   | ✅                                    |
| `NORMAL` / `NORMAL_OCT16P`        | ❌                                    |
| `BATCH_ID` and the batch table    | ❌                                    |
| `3DTILES_draco_point_compression` | ⚠️ `POSITION`, `RGB`, and `RGBA` only |

### 3D Tiles 1.1

| Feature                      | Description                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GLB content                  | Tiles using GLB (binary glTF) as the content format.                                                                                                   |
| glTF content                 | Tiles using glTF (JSON, `.gltf`) as the content format.                                                                                                |
| GLB POINTS primitive         | Point cloud rendering for glTF meshes with `mode: POINTS` (3D Tiles 1.1 point cloud).                                                                  |
| `EXT_mesh_features`          | Feature identification via the first FeatureId set of each glTF primitive, or the sets named by [`featureIdLabels`](#feature-id-sets), per vertex (attribute or implicit index) or per texel (feature ID texture). |
| `EXT_structural_metadata`    | Access to per-feature metadata via property tables embedded in glTF assets. Property textures and property attributes are not read.                    |
| `EXT_mesh_gpu_instancing`    | Instanced triangle meshes, drawn in one draw call per mesh. Points and lines draw once.                                                                |
| `EXT_instance_features`      | Feature identification per instance, for picking and styling each instance.                                                                            |
| Tileset metadata             | Tileset, tile, content and group `metadata`, see [Metadata](#metadata).                                                                                |
| `KHR_draco_mesh_compression` | Decoding of Draco-compressed mesh data.                                                                                                                |
| `KHR_mesh_quantization`      | Quantized vertex attributes for compact glTF assets.                                                                                                   |
| `EXT_meshopt_compression`    | Decoding of meshopt-compressed buffers.                                                                                                                |

:::note
A feature ID texture is read only on primitives with a lit material (not `KHR_materials_unlit`) and the `TEXCOORD_n` set it names; other primitives of the tile have no features. A tile has at most as many features as its property table's `count`, as in CesiumJS.
:::

:::note
A tile with `implicitTiling`, or with the 3D Tiles 1.0 `3DTILES_implicit_tiling` extension, is subdivided as its subtrees say, in the binary or the JSON format, with their external buffers. As in CesiumJS, each tile's bounding volume is the root's `region` or `box` divided for its level, its geometric error is the root's halved at each level, and its contents are the root's template URIs filled with its coordinates. The tile metadata of a subtree replaces the computed values, see [Subtree metadata](#subtree-metadata). A subtree that fails to load or parse leaves nothing under its tile, and the rest of the tileset still renders. A tile whose `3DTILES_implicit_tiling` cannot be read, or whose bounding volume is a `sphere` or an S2 cell, which cannot be subdivided here, is drawn without content or tiles under it. A malformed `implicitTiling` fails the whole tileset, as any malformed tile field does.
:::

### Tileset features

| Feature                                               | Support                   |
| ----------------------------------------------------- | ------------------------- |
| `refine` (`ADD` / `REPLACE`)                          | ✅                        |
| Tile `transform`                                      | ⚠️ not composed right when a parent's scale differs per axis and its child is rotated |
| b3dm `RTC_CENTER` and glTF `CESIUM_RTC`               | ✅                        |
| `data:` URI content                                   | ✅                        |
| Multiple contents per tile (`contents`)               | ✅                        |
| Pre-1.0 tilesets (`content.url`, legacy b3dm headers) | ✅                        |
| `viewerRequestVolume`                                 | ❌                        |
| Implicit tiling (`implicitTiling`, `3DTILES_implicit_tiling`) | ✅ see [Subtree metadata](#subtree-metadata) for the semantics |
| `3DTILES_bounding_volume_S2`                          | ❌                        |
| 1.0 `3DTILES_multiple_contents`                       | ❌                        |
| `asset.gltfUpAxis`                                    | ⚠️ `Y` (the default) only |

### Subtree metadata :since[0.4.1]

The tile property table of a subtree (`tileMetadata`, or the `3DTILES_metadata` extension in 3D Tiles 1.0) can give each tile a tighter bounding volume and its own geometric error. Navara uses them in place of the computed ones when it chooses which tiles to load and draw. The classes are read from the root tileset's `schema`.

| Semantic                                                                | Support                                                                 |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `TILE_BOUNDING_BOX`, `TILE_BOUNDING_REGION`, `TILE_BOUNDING_SPHERE`     | ✅ the first of them that a tile has, in this order                     |
| `TILE_MINIMUM_HEIGHT`, `TILE_MAXIMUM_HEIGHT`                            | ✅ when the implicit root's volume or the tile's metadata volume is a `region` |
| `TILE_GEOMETRIC_ERROR`                                                  | ✅                                                                      |
| `TILE_BOUNDING_S2_CELL`, `TILE_REFINE`, `TILE_TRANSFORM`, `TILE_*_HORIZON_OCCLUSION_POINT` | ❌                                                   |
| `CONTENT_*`                                                             | ❌                                                                      |

When the implicit root's volume is a `region` and a tile has a height, its `TILE_BOUNDING_BOX` or `TILE_BOUNDING_SPHERE` is not used: the heights apply to the computed region, as in CesiumJS. A tile without a value gets the property's `default`, and keeps the computed value when there is none, as it does when the property's type does not fit its semantic.

## Feature ID sets :since[0.3.2]

A 3D Tiles 1.1 tile can identify the same geometry at several levels at once, for example buildings and the parts they are made of. Each level is a feature ID set of `EXT_mesh_features`, usually with its own property table. Without `featureIdLabels`, each glTF primitive uses its first set, as CesiumJS does by default.

`featureIdLabels` names the sets to read by their `label`. A set without a `label` is named `featureId_N`, where `N` is its position in the primitive's `featureIds`. `"all"` reads every set.

```typescript
const tileset = view.addSource({
  type: "3d-tiles",
  url: "https://example.com/tileset.json",
  featureIdLabels: ["building", "part"],
});
```

The sets a tile declares are not in `tileset.json`, only in its glTF. Each loaded tile lists them in the `featureCreated` event as `content.featureIdSets`, whatever `featureIdLabels` selects, so an application can offer them for choosing. :since[0.3.2]

```typescript
layer.on("featureCreated", ({ content }) => {
  content?.featureIdSets; // [{ label: "building", featureCount: 3 }, { label: "part", featureCount: 10 }]
});
```

With `featureIdLabels`, the properties of a feature are nested under the label of each set, even when only one set is read. Filtered reads take `"<label>"` for the row of a set and `"<label>.<property>"` for one of its properties.

```typescript
view.on("featureClick", (info) => {
  info?.properties?.building; // { height: 12.5 }
  info?.properties?.part; // { material: "glass" }
});

layer.on("featureCreated", ({ evaluator }) => {
  evaluator.readFilteredFeatureProperties(["building.height", "part"], ({ properties }) => {
    console.log(properties?.["building.height"]); // 12.5
    console.log(properties?.part); // { material: "glass" }
  });
});
```

Features are those of the set with the most features, so picking and styling act on the finest level, and each feature reads the row of every other set its vertices carry.

- Sets combine only when they nest: every feature of the finest set lies within one feature of each other set. Otherwise a warning is logged, and a feature reads the row of the first vertex it has.
- A set read from a feature ID texture can be read alone, but is skipped with a warning when several sets are named.
- A label names the set that indexes the property table of its first declaration in the tile. A primitive whose set of that label indexes another table does not have the set.
- A primitive without the set that gives the features has no features, and neither do the vertices whose ID in it is its `nullFeatureId`. `EXT_instance_features` is not read while `featureIdLabels` is set.
- `source.update({ featureIdLabels })` reloads the tiles. `[]` reads the first set of each primitive, as omitting `featureIdLabels` does, so `source.update({ featureIdLabels: [] })` goes back to it. An update that omits `featureIdLabels` keeps the current value.

## Metadata

Navara reads the metadata of the tileset, tiles, contents and groups, written in the 3D Tiles 1.1 core or in the 1.0 `3DTILES_metadata` extension, and resolves each value with the tileset `schema`: `normalized`, `offset` and `scale` are applied, a `noData` value becomes the property's `default` (or `null`), and an omitted property gets its `default`. The per-feature values of `EXT_structural_metadata` property tables resolve with their class the same way: a class property that a table omits reads as its `default` in every row, and is left out of the feature's properties when it has none.

- Tile, content and group metadata arrive with each feature set in the layer's `featureCreated` event, as `content.metadata: { tile?, content?, group? }` where `content.type` is `"3d-tiles"`. Each picked feature carries the same `content` in the view's `featureClick` / `featureHover` / `featureEnter` events.
- Tileset metadata and the schema arrive once per load in the layer's `tilesetLoaded` event, and stay readable as `layer.tileset`.

The schema is read from the root tileset JSON, inline or through `schemaUri`. As in CesiumJS, every tile resolves against the root tileset's `schema` and `groups`, and those of an external (nested) tileset are ignored. The metadata of implicit tiling subtrees is used only for [bounding volumes and geometric errors](#subtree-metadata) and does not appear in `content.metadata`.

```typescript
const layer = view.addLayer({ type: "3d-tiles", source: tileset });

layer.on("tilesetLoaded", ({ metadata }) => {
  console.log("Tileset metadata:", metadata?.properties);
});

view.on("featureClick", (info) => {
  const content = info?.content;
  if (content?.type === "3d-tiles") {
    console.log("Tile metadata:", content.metadata?.tile);
  }
});
```

## Example

```typescript
import ThreeView from "@navaramap/three";

const tileset = view.addSource({
  type: "3d-tiles",
  url: "https://example.com/tileset.json",
});
view.addLayer({ type: "3d-tiles", source: tileset, model: { opacity: 1.0 } });
```

## Related Resources

- [About Source](../../../three/source/about/)
- [ModelMaterial](../../../three/material/model-material/): 3D model rendering options
