# Fixtures

Inputs of the `*.reference.test.ts` cross-checks.

- `cesium-specs-data/`: a subset of CesiumJS
  [`Specs/Data`](https://github.com/CesiumGS/cesium/tree/main/Specs/Data)
  (Apache-2.0, commit `49f9cfe7`) at its original paths: glTF samples with
  `EXT_structural_metadata` / `EXT_mesh_features` (their metadata buffers
  and feature ID image only) and 3D Tiles tilesets with metadata (tileset
  JSON and schemas only, no tile contents). JSON is reformatted by
  Prettier.
- `batch-table/`: the camelCase tiles are from CesiumJS
  `Specs/Data/Cesium3DTiles` (Apache-2.0); the kebab-case ones are
  synthetic.
