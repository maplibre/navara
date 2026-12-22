// Pinned, so a change upstream cannot change what a run sees.
const CESIUM =
  "https://raw.githubusercontent.com/CesiumGS/cesium/49f9cfe7c2c06a853748df48f7dd11e240e541cc";
const CESIUM_SPECS = `${CESIUM}/Specs/Data/Cesium3DTiles`;
const CESIUM_MODELS = `${CESIUM}/Specs/Data/Models/glTF-2.0`;
const SAMPLES =
  "https://raw.githubusercontent.com/CesiumGS/3d-tiles-samples/a30bfdf2d6cc55f4c3078e8aea3a793af6ebfd56";

/**
 * What the docs support table (three/Source/3d-tiles-source.md) says a
 * dataset does: `renders` (features appear), or `unsupported:<row>` (the
 * content is skipped without errors), naming the table row.
 */
export type DatasetExpect = "renders" | `unsupported:${string}`;

export type Dataset = {
  group: string;
  name: string;
  url: string;
  expect: DatasetExpect;
  /** What to look for. */
  note?: string;
  /** The source's `featureIdLabels` the dataset loads with. */
  featureIdLabels?: string[] | "all";
};

const specs = (
  group: string,
  names: string[],
  note?: string,
  expect: DatasetExpect = "renders",
): Dataset[] =>
  names.map((name) => ({
    group,
    name,
    url: `${CESIUM_SPECS}/${group}/${name}/tileset.json`,
    expect,
    note,
  }));

/**
 * Wraps a tileset or glTF without a transform, which would sit at the Earth's
 * center, as the content of a root placed by `transform`.
 */
const placed = (url: string, transform: number[], box: number[]) =>
  `data:application/json,${encodeURIComponent(
    JSON.stringify({
      asset: { version: "1.1" },
      geometricError: 2,
      root: {
        transform,
        boundingVolume: { box },
        geometricError: 2,
        content: { uri: url },
      },
    }),
  )}`;

/**
 * The ENU frame at (-75.152408, 39.9471, 1 m), scaled 15x: the Sandcastle
 * placement of the 3d-tiles-samples.
 */
const PHILADELPHIA_15X = [
  14.499163085582246, 3.8437312364015646, 0, 0, -2.4679831941768637,
  9.309623546506499, 11.499563834145725, 0, 2.9467488476199777,
  -11.115603429622823, 9.631200944036403, 0, 1254717.3449038235,
  -4732992.577051421, 4073484.9527697754, 1,
];

/**
 * A 3d-tiles-samples `glTF/` sample: one unit quad, placed upright. With
 * `featureIdLabels`, its glTF is the content itself instead of its
 * tileset.json, since pick-oracle does not follow an external tileset.
 */
const gltfSample = (
  path: string,
  note: string,
  featureIdLabels?: Dataset["featureIdLabels"],
): Dataset => ({
  group: "3d-tiles-samples glTF",
  name: path.split("/")[1],
  url: placed(
    featureIdLabels
      ? `${SAMPLES}/glTF/${path}/${path.split("/")[1]}.gltf`
      : `${SAMPLES}/glTF/${path}/tileset.json`,
    PHILADELPHIA_15X,
    [0.5, 0, 0.5, 0.5, 0, 0, 0, 0.1, 0, 0, 0, 0.5],
  ),
  note,
  expect: "renders",
  featureIdLabels,
});

/** Notes by dataset name, the 1.0 variant under `<name> (1.0)`. */
const IMPLICIT_NOTES: Record<string, string> = {
  ImplicitTilesetWithJsonSubtree:
    "Implicit tiling with a JSON subtree: two levels of b3dm",
  ImplicitMultipleContents:
    "Implicit tiling with `contents` and a subtree whose external buffer holds the second content's availability",
};

/**
 * A REPLACE root over two children: BatchedColors, explicit, and the root
 * of ImplicitTileset (1.1) with its URIs made absolute.
 */
const implicitBesideExplicit = `data:application/json,${encodeURIComponent(
  JSON.stringify({
    asset: { version: "1.1" },
    geometricError: 1000,
    root: {
      boundingVolume: {
        region: [-1.31973, 0.69883, -1.31963, 0.69892, 0, 88],
      },
      geometricError: 500,
      refine: "REPLACE",
      children: [
        {
          boundingVolume: {
            region: [
              -1.3197004795898053, 0.6988582109, -1.3196595204101946,
              0.6988897891, 0, 20,
            ],
          },
          geometricError: 70,
          content: {
            uri: `${CESIUM_SPECS}/Batched/BatchedColors/tileset.json`,
          },
        },
        {
          boundingVolume: {
            region: [
              -1.3197209591796106, 0.6988424218, -1.3196390408203893,
              0.6989055782, 0, 88,
            ],
          },
          geometricError: 70,
          refine: "ADD",
          content: {
            uri: `${CESIUM_SPECS}/Implicit/ImplicitTileset/content/{level}/{x}/{y}.b3dm`,
          },
          implicitTiling: {
            subdivisionScheme: "QUADTREE",
            subtreeLevels: 2,
            availableLevels: 2,
            subtrees: {
              uri: `${CESIUM_SPECS}/Implicit/ImplicitTileset/subtrees/{level}.{x}.{y}.subtree`,
            },
          },
        },
      ],
    },
  }),
)}`;

/**
 * Two tiles, BatchedColors and one whose region is on the other side of the
 * globe, across the antimeridian, so out of view.
 */
const antimeridianRegion = `data:application/json,${encodeURIComponent(
  JSON.stringify({
    asset: { version: "1.1" },
    geometricError: 1000,
    root: {
      boundingVolume: {
        region: [-1.31973, 0.69883, -1.31963, 0.69892, 0, 88],
      },
      geometricError: 500,
      refine: "ADD",
      children: [
        {
          boundingVolume: {
            region: [
              -1.3197004795898053, 0.6988582109, -1.3196595204101946,
              0.6988897891, 0, 20,
            ],
          },
          geometricError: 0,
          content: {
            uri: `${CESIUM_SPECS}/Batched/BatchedColors/batchedColors.b3dm`,
          },
        },
        {
          boundingVolume: { region: [3.1, 0.6, -3.1, 0.8, 0, 88] },
          geometricError: 0,
          content: {
            uri: `${CESIUM_SPECS}/Batched/BatchedWithBatchTable/batchedWithBatchTable.b3dm`,
          },
        },
      ],
    },
  }),
)}`;

/**
 * ImplicitTileset (1.1) with its URIs made absolute and a subtree whose tile
 * metadata gives every tile a geometric error of 0, so that the root's
 * children are not needed.
 */
const implicitWithTileMetadata = `data:application/json,${encodeURIComponent(
  JSON.stringify({
    asset: { version: "1.1" },
    schema: {
      id: "errors",
      classes: {
        tile: {
          properties: {
            error: {
              type: "SCALAR",
              componentType: "UINT8",
              semantic: "TILE_GEOMETRIC_ERROR",
            },
          },
        },
      },
    },
    geometricError: 240,
    root: {
      boundingVolume: {
        region: [
          -1.3197209591796106, 0.6988424218, -1.3196390408203893, 0.6989055782,
          0, 88,
        ],
      },
      geometricError: 70,
      refine: "ADD",
      content: {
        uri: `${CESIUM_SPECS}/Implicit/ImplicitTileset/content/{level}/{x}/{y}.b3dm`,
      },
      implicitTiling: {
        subdivisionScheme: "QUADTREE",
        subtreeLevels: 2,
        availableLevels: 2,
        subtrees: {
          uri: `data:application/json,${encodeURIComponent(
            JSON.stringify({
              buffers: [
                {
                  uri: "data:application/octet-stream;base64,AAAAAAA=",
                  byteLength: 5,
                },
              ],
              bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 5 }],
              tileAvailability: { constant: 1 },
              contentAvailability: [{ constant: 1 }],
              childSubtreeAvailability: { constant: 0 },
              propertyTables: [
                {
                  class: "tile",
                  count: 5,
                  properties: { error: { values: 0 } },
                },
              ],
              tileMetadata: 0,
            }),
          )}`,
        },
      },
    },
  }),
)}`;

export const DATASETS: Dataset[] = [
  ...specs("Batched", [
    "BatchedColors",
    "BatchedColorsMix",
    "BatchedColorsTranslucent",
    "BatchedTextured",
    "BatchedTranslucent",
    "BatchedTranslucentOpaqueMix",
    "BatchedWithVertexColors",
    "BatchedNoBatchIds",
    "BatchedWithBatchTable",
    "BatchedWithBatchTableBinary",
    "BatchedWithoutBatchTable",
    "BatchedWithRtcCenter",
    "BatchedWithTransformBox",
    "BatchedWithTransformRegion",
    "BatchedWithTransformSphere",
    "BatchedWithBoundingSphere",
    "BatchedWGS84",
    "BatchedWithCopyright",
    "BatchedAnimated",
    "BatchedExpiration",
  ]),
  ...specs("Batched", ["BatchedWithContentDataUri"], "data: URI content"),
  ...specs(
    "Batched",
    ["BatchedDeprecated1", "BatchedDeprecated2"],
    "Legacy B3DM header",
  ),
  ...specs(
    "Hierarchy",
    ["BatchTableHierarchy"],
    "Batch table with top-level extensions; 3DTILES_batch_table_hierarchy is not read",
  ),
  ...specs("Tilesets", [
    "Tileset",
    "TilesetOfTilesets",
    "TilesetEmptyRoot",
    "TilesetEmptyExternal",
    "TilesetPoints",
    "TilesetRefinementMix",
    "TilesetReplacement1",
    "TilesetReplacement2",
    "TilesetReplacement3",
    "TilesetUniform",
    "TilesetWithExternalResources",
    "TilesetWithTransforms",
    "TilesetWithViewerRequestVolume",
    "TilesetReplacementWithViewerRequestVolume",
  ]),
  ...specs("PointCloud", [
    "PointCloudRGB",
    "PointCloudRGBA",
    "PointCloudRGB565",
    "PointCloudNoColor",
    "PointCloudConstantColor",
    "PointCloudNormals",
    "PointCloudNormalsOctEncoded",
    "PointCloudDraco",
    "PointCloudDracoPartial",
    "PointCloudDracoBatched",
    "PointCloudBatched",
    "PointCloudWithPerPointProperties",
    "PointCloudWithTransform",
    "PointCloudWGS84",
  ]),
  ...specs(
    "PointCloud",
    ["PointCloudQuantized", "PointCloudQuantizedOctEncoded"],
    "POSITION_QUANTIZED; normals are not read",
  ),
  ...specs("GltfContent", ["glb"], "3D Tiles 1.1 glTF content"),
  ...specs("GltfContent", ["glTF"], "Plain .gltf content"),
  ...specs(
    "Metadata",
    ["StructuralMetadata"],
    "Plain .gltf with EXT_structural_metadata",
  ),
  ...[
    "TileMetadata",
    "ContentMetadata",
    "GroupMetadata",
    "TilesetMetadata",
    "ExternalSchema",
  ].flatMap((name) => [
    {
      group: "Metadata",
      name,
      url: `${CESIUM_SPECS}/Metadata/${name}/tileset_1.1.json`,
      expect: "renders" as const,
      note: "3D Tiles 1.1 metadata over B3DM content: see the pane on load and click",
    },
    {
      group: "Metadata",
      name: `${name} (1.0)`,
      url: `${CESIUM_SPECS}/Metadata/${name}/tileset_1.0.json`,
      expect: "renders" as const,
      note: "The same metadata in the 1.0 `3DTILES_metadata` extension",
    },
  ]),
  {
    group: "MultipleContents",
    name: "MultipleContents",
    url: `${CESIUM_SPECS}/MultipleContents/MultipleContents/tileset_1.1.json`,
    expect: "renders",
    note: "Tile `contents`: a B3DM and an I3DM render together",
  },
  ...specs("Instanced", [
    "InstancedOrientation",
    "InstancedOct32POrientation",
    "InstancedQuantized",
    "InstancedQuantizedOct32POrientation",
    "InstancedRTC",
    "InstancedZeroRTC",
    "InstancedScale",
    "InstancedScaleNonUniform",
    "InstancedWithBatchIds",
    "InstancedWithBatchTable",
    "InstancedWithBatchTableBinary",
    "InstancedWithoutBatchTable",
    "InstancedWithTransform",
    "InstancedTextured",
    "InstancedRedMaterial",
    "InstancedWithCopyright",
  ]),
  ...specs(
    "Instanced",
    ["InstancedGltfExternal", "InstancedWithoutNormals"],
    "I3DM with a glTF referenced by URI (gltfFormat 0)",
  ),
  {
    group: "Instanced",
    name: "BoxInstanced (EXT_mesh_gpu_instancing)",
    url: placed(
      `${CESIUM_MODELS}/BoxInstanced/glTF/box-instanced.gltf`,
      // ENU at (-75.152408, 39.9471, 13 m), scaled 5x: the instances span
      // ±10 m vertically.
      [
        4.833054361860749, 1.281243745467188, 0, 0, -0.8226610647256213,
        3.1032078488354995, 3.8331879447152417, 0, 0.9822496158733259,
        -3.7052011432076077, 3.2104003146788007, 0, 1254719.7023, -4733001.4696,
        4073492.6578, 1,
      ],
      [0, 0, 0, 3, 0, 0, 0, 3, 0, 0, 0, 3],
    ),
    expect: "renders",
    note: "glTF instancing with EXT_instance_features: click an instance for its `box` row",
  },
  ...[
    {
      name: "FeatureIdTextureWithTextureTransform",
      file: "FeatureIdTextureWithTextureTransform/glTF/FeatureIdTextureWithTextureTransform.gltf",
    },
    {
      name: "LargeFeatureIdTexture",
      file: "LargeFeatureIdTexture/glTF/LargeFeatureIdTexture.gltf",
    },
  ].map(({ name, file }) => ({
    group: "MeshFeatures",
    name,
    url: placed(
      `${CESIUM_MODELS}/${file}`,
      // ENU at (-75.152408, 39.9471, 13 m), scaled 20x: the unit quad
      // stands upright, facing south.
      [
        19.332217447442996, 5.124974981868752, 0, 0, -3.290644258902485,
        12.412831395341998, 15.332751778860967, 0, 3.9289984634933037,
        -14.820804572830431, 12.841601258715203, 0, 1254719.7023, -4733001.4696,
        4073492.6578, 1,
      ],
      [0.5, 0, 0.5, 0.5, 0, 0, 0, 0.1, 0, 0, 0, 0.5],
    ),
    expect: "renders" as const,
    note: "EXT_mesh_features feature IDs in a texture: click a texel region",
  })),
  ...specs(
    "Composite",
    ["Composite", "CompositeOfComposite"],
    "CMPT: skipped",
    "unsupported:cmpt (Composite)",
  ),
  // ImplicitRootTile and ImplicitChildTile are left out: they have no
  // subtree or content files, as CesiumJS reads them in unit tests only.
  ...["ImplicitTileset", "ImplicitTilesetWithJsonSubtree"].flatMap((name) =>
    (["1.1", "1.0"] as const).map((version): Dataset => ({
      group: "Implicit",
      name: version === "1.1" ? name : `${name} (1.0)`,
      url: `${CESIUM_SPECS}/Implicit/${name}/tileset_${version}.json`,
      expect: "renders",
      note:
        IMPLICIT_NOTES[name] ??
        "Implicit tiling: two levels of b3dm from a binary subtree",
    })),
  ),
  {
    group: "Implicit",
    name: "ImplicitMultipleContents",
    url: `${CESIUM_SPECS}/Implicit/ImplicitMultipleContents/tileset_1.1.json`,
    expect: "renders",
    note: IMPLICIT_NOTES.ImplicitMultipleContents,
  },
  ...(
    [
      ["ImplicitMultipleContents (1.0)", "tileset_1.0.json"],
      ["ImplicitMultipleContents (1.0 content)", "tileset_1.0_content.json"],
    ] as const
  ).map(([name, file]): Dataset => ({
    group: "Implicit",
    name,
    url: `${CESIUM_SPECS}/Implicit/ImplicitMultipleContents/${file}`,
    expect: "unsupported:3DTILES_multiple_contents",
    note: "Contents in `3DTILES_multiple_contents`, which Navara does not read: only the subtree is fetched",
  })),
  {
    group: "Implicit",
    name: "Implicit beside explicit",
    url: implicitBesideExplicit,
    expect: "renders",
    note: "An implicit tile beside an explicit one: both render",
  },
  {
    group: "Implicit",
    name: "Implicit with tile metadata",
    url: implicitWithTileMetadata,
    expect: "renders",
    note: "Subtree metadata gives a geometric error of 0: only the root's content loads, 1 feature set where ImplicitTileset has 5",
  },
  {
    group: "Bounding volumes",
    name: "Region across the antimeridian",
    url: antimeridianRegion,
    expect: "renders",
    note: "The second tile's region is across the antimeridian, out of view: only batchedColors.b3dm loads, 1 feature set",
  },
  ...(["SparseImplicitQuadtree", "SparseImplicitOctree"] as const).map(
    (name): Dataset => ({
      group: "3d-tiles-samples 1.1",
      name,
      url: placed(
        `${SAMPLES}/1.1/${name}/tileset.json`,
        PHILADELPHIA_15X,
        [0.5, 0.5, 0.5, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5],
      ),
      expect: "renders",
      note: "A sparse implicit tree with child subtrees at level 3",
    }),
  ),
  {
    group: "3d-tiles-samples 1.0",
    name: "TilesetWithDiscreteLOD",
    url: `${SAMPLES}/1.0/TilesetWithDiscreteLOD/tileset.json`,
    expect: "renders",
    note: "Root transform + B3DM without RTC",
  },
  {
    group: "3d-tiles-samples 1.0",
    name: "TilesetWithRequestVolume",
    url: `${SAMPLES}/1.0/TilesetWithRequestVolume/tileset.json`,
    expect: "renders",
  },
  {
    group: "3d-tiles-samples 1.0",
    name: "TilesetWithTreeBillboards",
    url: `${SAMPLES}/1.0/TilesetWithTreeBillboards/tileset.json`,
    expect: "renders",
    note: "I3DM trees over a B3DM",
  },
  {
    group: "3d-tiles-samples 1.1",
    name: "MultipleContents",
    url: placed(
      `${SAMPLES}/1.1/MultipleContents/tileset.json`,
      PHILADELPHIA_15X,
      [0.5, -0.5, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.1],
    ),
    expect: "renders",
    note: "Tile `contents`: two GLBs (triangles and points) render together",
  },
  gltfSample(
    "EXT_mesh_features/FeatureIdAttribute",
    "Feature IDs per vertex, no property table: the picked feature highlights",
  ),
  gltfSample(
    "EXT_mesh_features/FeatureIdTexture",
    "Feature IDs per texel, no property table: the picked feature highlights",
  ),
  gltfSample(
    "EXT_structural_metadata/FeatureIdAttributeAndPropertyTable",
    "Feature IDs per vertex: click a feature for its row",
  ),
  gltfSample(
    "EXT_structural_metadata/FeatureIdTextureAndPropertyTable",
    "Feature IDs per texel: click a region for its row",
  ),
  gltfSample(
    "EXT_structural_metadata/MultipleFeatureIdsAndProperties",
    "Two feature ID sets over one table, the second in reverse: a click shows featureId_0 and featureId_1 rows (3 - n)",
    "all",
  ),
  gltfSample(
    "EXT_structural_metadata/MultipleClasses",
    "Two feature ID sets, one table each: a click shows a featureId_0 row of class A and a featureId_1 row of class B",
    "all",
  ),
  gltfSample(
    "EXT_structural_metadata/SimplePropertyTexture",
    "Property textures: not supported, renders without features",
  ),
];
