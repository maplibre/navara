// Faults planted by hand in this file's deviation cases, each caught: the
// noData case passing CesiumJS the normalized sentinels (binarySentinels),
// the UINT64 case passing CesiumJS UINT32 offsets (withoutUint64Offsets),
// the empty-array case reading through cesiumGet.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ComponentDatatype } from "@cesium/engine";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  cesiumGet,
  cesiumPropertyTables,
  cesiumValues,
  fileFetch,
  mismatches,
  plain,
  present,
} from "./cesium.test-helper.js";
import {
  decodePropertyTables,
  featureIdsOfTexels,
  labeledFeatureRows,
  listFeatureIdSets,
  loadGltf,
  textureFeatureIds,
} from "./gltfMetadata.js";
import {
  encodeGltf,
  syntheticCorpus,
  type Def,
  type Schema,
  type Table,
} from "./metadataCorpus.test-helper.js";

// standard: glTF EXT_structural_metadata property tables (the 3D Metadata
// binary table format) and EXT_mesh_features feature ID textures.
// Cross-checked against CesiumJS (@cesium/engine), run on the same glTF.
// ref: https://github.com/CesiumGS/glTF/tree/3d-tiles-next/extensions/2.0/Vendor/EXT_structural_metadata
// ref: https://github.com/CesiumGS/glTF/tree/3d-tiles-next/extensions/2.0/Vendor/EXT_mesh_features
// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification/Metadata

const DATA = fileURLToPath(
  new URL("../../fixtures/cesium-specs-data/Models/glTF-2.0/", import.meta.url),
);

/**
 * Runs the oracle and CesiumJS on one glTF and returns, per table, each
 * row's resolved values from both (missing values dropped).
 */
async function decodeBoth(bytes: Uint8Array, url: string, refBytes = bytes) {
  const doc = await loadGltf(bytes, url, fileFetch);
  const ours = decodePropertyTables(doc);
  const ref = await cesiumPropertyTables(refBytes, url);
  const schema = doc.json.extensions.EXT_structural_metadata.schema;
  return ours.map((t, i) => {
    const ids = Object.keys(schema.classes[ref.classes[i]].properties);
    const table = ref.tables[i];
    return {
      class: t.class,
      ours: t.rows.map(present),
      cesium: t.rows.map((_, r) =>
        cesiumValues(ids, (id) => cesiumGet(table, r, id)),
      ),
    };
  });
}

describe("decodePropertyTables against CesiumJS: Specs/Data samples", () => {
  it.each([
    ["BuildingsMetadata/glTF/buildings-metadata.gltf", 10],
    ["Weather/glTF/weather.gltf", 1003],
    ["Microcosm/glTF/microcosm.gltf", 256],
  ])("%s", async (file, rows) => {
    const path = DATA + file;
    const tables = await decodeBoth(
      new Uint8Array(readFileSync(path)),
      pathToFileURL(path).href,
    );
    expect(tables.reduce((n, t) => n + t.ours.length, 0)).toBe(rows);
    for (const t of tables) expect(t.ours).toEqual(t.cesium);
  });
});

// standard: EXT_mesh_features "Feature ID by Vertex" (attribute and implicit)
// ref: https://github.com/CesiumGS/glTF/tree/3d-tiles-next/extensions/2.0/Vendor/EXT_mesh_features#feature-id-by-vertex
describe("labeledFeatureRows against CesiumJS: Weather", () => {
  it("gives each vertex the rows of its implicit perPoint ID and its town attribute ID", async () => {
    const path = DATA + "Weather/glTF/weather.gltf";
    const bytes = new Uint8Array(readFileSync(path));
    const url = pathToFileURL(path).href;
    const doc = await loadGltf(bytes, url, fileFetch);
    const ours = labeledFeatureRows(doc, decodePropertyTables(doc), "all");

    // CesiumJS reads the tables and the `_FEATURE_ID_0` accessor.
    const [town, weather] = await decodeBoth(bytes, url);
    expect([town.class, weather.class]).toEqual(["town", "weather"]);
    const { accessors, bufferViews, meshes } = doc.json;
    const accessor =
      accessors[meshes[0].primitives[0].attributes._FEATURE_ID_0];
    const bufferView = bufferViews[accessor.bufferView];
    expect(bufferView.byteStride).toBeUndefined();
    const buffer = doc.buffers[bufferView.buffer];
    if (!buffer) throw new Error("weather.gltf buffer did not load");
    // Missing from the engine's type definitions.
    const { createArrayBufferView } = ComponentDatatype as unknown as {
      createArrayBufferView(
        componentType: number,
        buffer: ArrayBufferLike,
        byteOffset: number,
        length: number,
      ): ArrayLike<number>;
    };
    const townIds = createArrayBufferView(
      accessor.componentType,
      buffer.buffer,
      buffer.byteOffset +
        (bufferView.byteOffset ?? 0) +
        (accessor.byteOffset ?? 0),
      accessor.count,
    );
    const expected = Array.from({ length: accessor.count }, (_, v) => ({
      perPoint: weather.cesium[v],
      town: town.cesium[townIds[v]],
    }));

    expect(ours.undecoded).toEqual([]);
    expect(expected).toHaveLength(1000);
    expect(
      ours.rows.map((row) => ({
        perPoint: present(row.perPoint as Record<string, unknown>),
        town: present(row.town as Record<string, unknown>),
      })),
    ).toEqual(expected);
  });
});

// CesiumJS throws on UINT64 array and string offsets (it mixes the BigInt
// offsets with Numbers), which the spec allows; it decodes the same table
// with UINT32 offsets instead.
const withoutUint64Offsets = (tables: Table[]): Table[] =>
  tables.map((t) => ({
    ...t,
    properties: Object.fromEntries(
      Object.entries(t.properties).map(([k, p]) => [
        k,
        {
          ...p,
          arrayOffsetType:
            p.arrayOffsetType === "UINT64" ? "UINT32" : p.arrayOffsetType,
          stringOffsetType:
            p.stringOffsetType === "UINT64" ? "UINT32" : p.stringOffsetType,
        },
      ]),
    ),
  }));

let docId = 0;
/** Decodes a synthetic glTF with both decoders, at a URL of its own. */
const decodeSynthetic = (schema: Schema, tables: Table[], dataUri = false) =>
  decodeBoth(
    encodeGltf(schema, tables, dataUri),
    `https://synthetic.test/${docId++}.${dataUri ? "gltf" : "glb"}`,
    encodeGltf(schema, withoutUint64Offsets(tables), dataUri),
  );

describe("decodePropertyTables against CesiumJS: synthetic tables", () => {
  it.each([1, 2])("matches on seed %i (GLB)", async (seed) => {
    const { schema, tables } = syntheticCorpus(seed, 5);
    const [t] = await decodeSynthetic(schema, tables);
    expect(t.ours.length).toBe(5);
    expect(mismatches(t)).toEqual([]);
  });

  it("matches with a data: URI buffer", async () => {
    const { schema, tables } = syntheticCorpus(3, 4);
    const [t] = await decodeSynthetic(schema, tables, true);
    expect(mismatches(t)).toEqual([]);
  });

  // The spec gives `default` in its final form, but CesiumJS normalizes the
  // default of a normalized property the table omits (MetadataTable
  // getDefault). When this fails after a version bump, CesiumJS follows the
  // spec and the case belongs in the corpus.
  it("keeps the default of an omitted normalized property (CesiumJS deviates)", async () => {
    const schema: Schema = {
      classes: {
        c: {
          properties: {
            v: { type: "SCALAR", componentType: "UINT8" },
            n: {
              type: "SCALAR",
              componentType: "UINT8",
              normalized: true,
              default: 51,
            },
          },
        },
      },
    };
    const [t] = await decodeSynthetic(schema, [
      { class: "c", count: 1, properties: { v: { rows: [1] } } },
    ]);
    expect(t.ours[0].n).toBe(51);
    expect(t.cesium[0].n).toBe(51 / 255);
  });
});

// The deviations the helpers above normalize, asserted on CesiumJS as is:
// when one of these fails after a version bump, CesiumJS follows the spec
// and its workaround (named in each case) is removed.
describe("CesiumJS deviations the reference tests normalize", () => {
  /**
   * The oracle's rows and CesiumJS's first property table of a glTF, the
   * schema passed to CesiumJS as the spec writes it.
   */
  async function both(schema: Schema, tables: Table[]) {
    const bytes = encodeGltf(schema, tables);
    const url = `https://synthetic.test/${docId++}.glb`;
    const [ours] = decodePropertyTables(await loadGltf(bytes, url, fileFetch));
    const cesium = await cesiumPropertyTables(bytes, url, {
      sentinels: "spec",
    });
    return { ours: ours.rows, cesium: cesium.tables[0] };
  }

  // Worked around by withoutUint64Offsets.
  it.each([
    [
      "array",
      { type: "SCALAR", componentType: "UINT8", array: true },
      { rows: [[1, 2], [3]], arrayOffsetType: "UINT64" },
      /Cannot mix BigInt and other types/,
    ],
    [
      "string",
      { type: "STRING" },
      { rows: ["ab", "c"], stringOffsetType: "UINT64" },
      /Cannot convert a BigInt value to a number/,
    ],
  ])(
    "throws on UINT64 %s offsets, which the spec allows",
    async (_, def, prop, error) => {
      const schema: Schema = { classes: { c: { properties: { v: def } } } };
      const tables = [{ class: "c", count: 2, properties: { v: prop } }];
      const bytes = encodeGltf(schema, tables);
      const url = `https://synthetic.test/${docId++}.glb`;
      const [ours] = decodePropertyTables(
        await loadGltf(bytes, url, fileFetch),
      );
      expect(ours.rows.map((r) => r.v)).toEqual(prop.rows);
      await expect(cesiumPropertyTables(bytes, url)).rejects.toThrow(error);
    },
  );

  // Worked around by cesiumGet.
  it("throws where the spec gives a missing value or an empty array", async () => {
    const { ours, cesium } = await both(
      {
        classes: {
          c: {
            properties: {
              noData: {
                type: "VEC2",
                componentType: "FLOAT32",
                noData: [0, 0],
              },
              empty: { type: "VEC2", componentType: "FLOAT32", array: true },
            },
          },
        },
      },
      [
        {
          class: "c",
          count: 1,
          properties: { noData: { rows: [[0, 0]] }, empty: { rows: [[]] } },
        },
      ],
    );
    expect(ours[0]).toEqual({ noData: null, empty: [] });
    expect(() => cesium.getProperty(0, "noData")).toThrow(
      "array is required, actual value was undefined",
    );
    expect(() => cesium.getProperty(0, "empty")).toThrow(
      /^Expected array\.length to be greater than/,
    );
  });

  // Worked around by binarySentinels.
  it("misses a noData given as the spec writes it: a 64-bit number, an array of vectors", async () => {
    const { ours, cesium } = await both(
      {
        classes: {
          c: {
            properties: {
              big: {
                type: "SCALAR",
                componentType: "INT64",
                noData: -1,
                default: 5,
              },
              vectors: {
                type: "VEC2",
                componentType: "FLOAT32",
                array: true,
                count: 2,
                noData: [
                  [0, 0],
                  [0, 0],
                ],
                default: [
                  [9, 9],
                  [9, 9],
                ],
              },
            },
          },
        },
      },
      [
        {
          class: "c",
          count: 1,
          properties: {
            big: { rows: [-1] },
            vectors: {
              rows: [
                [
                  [0, 0],
                  [0, 0],
                ],
              ],
            },
          },
        },
      ],
    );
    expect(ours[0]).toEqual({
      big: 5,
      vectors: [
        [9, 9],
        [9, 9],
      ],
    });
    expect(cesium.getProperty(0, "big")).toBe(-1n);
    expect(plain(cesium.getProperty(0, "vectors"))).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });
});

// --- CesiumJS's own expectations -----------------------------------------

// ref: https://github.com/CesiumGS/cesium/blob/49f9cfe7c2c06a853748df48f7dd11e240e541cc/packages/engine/Specs/Scene/MetadataTablePropertySpec.js
// Each case is one class property, its rows as MetadataTester encodes them,
// and the values MetadataTableProperty.get must return (vectors and
// matrices as arrays, `undefined` as `null`).
const SPEC_ENUMS: Schema["enums"] = {
  myEnum: {
    values: [
      { value: 0, name: "ValueA" },
      { value: 1, name: "ValueB" },
      { value: 999, name: "Other" },
    ],
  },
};
const chunk = (xs: number[], n: number) =>
  Array.from({ length: xs.length / n }, (_, i) => xs.slice(i * n, i * n + n));
const SPEC_CASES: [string, Def, unknown[], unknown[]?][] = [
  ...(
    [
      ["INT8", [-128, -10, 0, 10, 127]],
      ["UINT8", [0, 10, 20, 30, 255]],
      ["INT16", [-32768, -10, 0, 10, 32767]],
      ["UINT16", [0, 10, 20, 30, 65535]],
      ["INT32", [-2147483648, -10, 0, 10, 2147483647]],
      ["UINT32", [0, 10, 20, 30, 4294967295]],
      ["FLOAT32", [-2.5, -1.0, 0.0, 700.0, Infinity]],
      ["FLOAT64", [-234934.12, -1.0, 0.0, 700.0, Infinity]],
    ] as [string, number[]][]
  ).map(
    ([ct, v]) =>
      [`single ${ct}`, { type: "SCALAR", componentType: ct }, v] as [
        string,
        Def,
        unknown[],
      ],
  ),
  ["single BOOLEAN", { type: "BOOLEAN" }, [false, true, false, true, false]],
  [
    "single STRING",
    { type: "STRING" },
    ["おはようございます。😃", "a", "", "def", "0001"],
  ],
  [
    "single ENUM",
    { type: "ENUM", enumType: "myEnum" },
    ["ValueA", "ValueB", "Other", "ValueA", "ValueA"],
  ],
  ...["INT8", "INT16", "INT32", "FLOAT32", "FLOAT64"].map(
    (ct) =>
      [
        `VEC3 ${ct}`,
        { type: "VEC3", componentType: ct },
        [
          [-2, -1, 0],
          [1, 2, 3],
        ],
      ] as [string, Def, unknown[]],
  ),
  ...["UINT8", "UINT16", "UINT32"].map(
    (ct) =>
      [
        `VEC3 ${ct}`,
        { type: "VEC3", componentType: ct },
        [
          [0, 1, 2],
          [3, 4, 5],
        ],
      ] as [string, Def, unknown[]],
  ),
  [
    "fixed INT64",
    { type: "SCALAR", componentType: "INT64", array: true, count: 3 },
    [
      [-2n, -1n, 0n],
      [1n, 2n, 3n],
    ],
    [
      [-2, -1, 0],
      [1, 2, 3],
    ],
  ],
  [
    "fixed UINT64",
    { type: "SCALAR", componentType: "UINT64", array: true, count: 3 },
    [
      [0n, 1n, 2n],
      [3n, 4n, 5n],
    ],
    [
      [0, 1, 2],
      [3, 4, 5],
    ],
  ],
  [
    "fixed BOOLEAN",
    { type: "BOOLEAN", array: true, count: 3 },
    [
      [false, true, false],
      [true, false, true],
    ],
  ],
  [
    "fixed STRING",
    { type: "STRING", array: true, count: 3 },
    [
      ["a", "bc", "def"],
      ["dog", "cat", "😃😃😃"],
    ],
  ],
  [
    "fixed ENUM",
    { type: "ENUM", enumType: "myEnum", array: true, count: 3 },
    [
      ["ValueA", "ValueB", "Other"],
      ["ValueA", "ValueA", "ValueA"],
    ],
  ],
  [
    "fixed UINT32",
    { type: "SCALAR", componentType: "UINT32", array: true, count: 3 },
    [
      [0, 1, 2],
      [3, 4, 5],
    ],
  ],
  [
    "fixed FLOAT32",
    { type: "SCALAR", componentType: "FLOAT32", array: true, count: 3 },
    [
      [-2, -1, 0],
      [1, 2, 3],
    ],
  ],
  ...["INT8", "INT16", "INT32", "INT64", "FLOAT32", "FLOAT64"].map(
    (ct) =>
      [
        `variable ${ct}`,
        { type: "SCALAR", componentType: ct, array: true },
        [[-2], [-1, 0], [1, 2, 3], []],
      ] as [string, Def, unknown[]],
  ),
  ...["UINT8", "UINT16", "UINT32", "UINT64"].map(
    (ct) =>
      [
        `variable ${ct}`,
        { type: "SCALAR", componentType: ct, array: true },
        [[0], [1, 2], [3, 4, 5], []],
      ] as [string, Def, unknown[]],
  ),
  [
    "variable BOOLEAN",
    { type: "BOOLEAN", array: true },
    [[false], [true, false], [true, false, true], []],
  ],
  [
    "variable STRING",
    { type: "STRING", array: true },
    [["a"], ["bc", "def"], ["dog", "cat", "😃😃😃"], []],
  ],
  [
    "variable ENUM",
    { type: "ENUM", enumType: "myEnum", array: true },
    [["ValueA"], ["ValueB", "Other"], ["ValueA", "ValueA", "ValueA"], []],
  ],
  [
    "fixed VEC4 FLOAT32",
    { type: "VEC4", componentType: "FLOAT32", array: true, count: 2 },
    [chunk([1, 1, 0, 1, 1, 1, 0, 1], 4), chunk([1, 2, 3, 4, 1, 2, 3, 4], 4)],
  ],
  [
    "variable VEC2 FLOAT64",
    { type: "VEC2", componentType: "FLOAT64", array: true },
    [chunk([1, 2, 3, 4, 5, 6], 2), chunk([1, 2], 2)],
  ],
  [
    "fixed MAT3 UINT8",
    { type: "MAT3", componentType: "UINT8", array: true, count: 2 },
    [
      chunk([2, 0, 0, 0, 2, 0, 0, 0, 2, 1, 2, 3, 1, 2, 3, 1, 2, 3], 9),
      chunk(
        [255, 128, 0, 0, 255, 0, 0, 255, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        9,
      ),
    ],
  ],
  [
    "variable MAT2 FLOAT64",
    { type: "MAT2", componentType: "FLOAT64", array: true },
    [
      chunk([1, 2, 3, 4, 1, 0, 0, 1, 0, 0, 0, 1], 4),
      chunk([1, 2, 1, 2, 1, 0, 0, 2], 4),
    ],
  ],
  [
    "normalized INT8",
    { type: "SCALAR", componentType: "INT8", normalized: true },
    [-127],
    [-1],
  ],
  [
    "normalized UINT8",
    { type: "SCALAR", componentType: "UINT8", normalized: true },
    [255],
    [1],
  ],
  [
    "offset/scale INT8",
    {
      type: "SCALAR",
      componentType: "INT8",
      normalized: true,
      offset: 0.5,
      scale: 0.5,
    },
    [-127],
    [0],
  ],
  [
    "offset/scale fixed VEC3 FLOAT32",
    {
      type: "VEC3",
      componentType: "FLOAT32",
      array: true,
      count: 2,
      scale: [
        [2, 2, 2],
        [1, 1, 1],
      ],
    },
    [chunk([1, 1, 1, 1, 2, 3], 3)],
    [
      [
        [2, 2, 2],
        [1, 2, 3],
      ],
    ],
  ],
  [
    "noData without default",
    { type: "SCALAR", componentType: "INT32", noData: -1 },
    [-1, 0],
    [null, 0],
  ],
  [
    "noData with default",
    { type: "SCALAR", componentType: "INT32", noData: -1, default: 100 },
    [-1, 0],
    [100, 0],
  ],
  [
    "noData VEC2 without default",
    { type: "VEC2", componentType: "FLOAT32", noData: [0, 0] },
    [
      [0, 0],
      [0, 1],
    ],
    [null, [0, 1]],
  ],
  [
    "noData VEC2 with default",
    {
      type: "VEC2",
      componentType: "FLOAT32",
      noData: [0, 0],
      default: [100, 100],
    },
    [
      [0, 0],
      [0, 1],
    ],
    [
      [100, 100],
      [0, 1],
    ],
  ],
  [
    "noData fixed array without default",
    {
      type: "SCALAR",
      componentType: "UINT8",
      array: true,
      count: 3,
      noData: [0, 0, 0],
    },
    [
      [0, 0, 0],
      [1, 0, 0],
    ],
    [null, [1, 0, 0]],
  ],
  [
    "noData variable array with default",
    {
      type: "SCALAR",
      componentType: "UINT8",
      array: true,
      noData: [],
      default: [1, 1, 1],
    },
    [[], [1, 2]],
    [
      [1, 1, 1],
      [1, 2],
    ],
  ],
  // The spec's noDefaultArrayOfVector case is left out: its sentinel holds
  // two vectors for a `count` of 3, and its loop never runs (it iterates to
  // `expectedValues.length` of an object).
  [
    "noData variable array of VEC2 with default",
    {
      type: "VEC2",
      componentType: "FLOAT32",
      array: true,
      noData: [],
      default: [
        [1, 1],
        [1, 1],
      ],
    },
    [[], [[1, 0]]],
    [
      [
        [1, 1],
        [1, 1],
      ],
      [[1, 0]],
    ],
  ],
];

describe("decodePropertyTables meets CesiumJS's MetadataTablePropertySpec", () => {
  it.each(SPEC_CASES)("%s", async (_, def, rows, expected = rows) => {
    const schema: Schema = {
      enums: SPEC_ENUMS,
      classes: { c: { properties: { p: def } } },
    };
    const doc = await loadGltf(
      encodeGltf(schema, [
        { class: "c", count: rows.length, properties: { p: { rows } } },
      ]),
      "https://synthetic.test/spec.glb",
    );
    const [t] = decodePropertyTables(doc);
    expect(t.rows.map((r) => r.p ?? null)).toEqual(expected);
  });
});

// --- Feature IDs ----------------------------------------------------------

// CesiumJS reads a feature ID texture in the shader: the listed channels
// (`texture(...).<channels>`) into czm_unpackUint, which weighs them 1, 256,
// 65536 and 16777216.
// ref: https://github.com/CesiumGS/cesium/blob/49f9cfe7c2c06a853748df48f7dd11e240e541cc/packages/engine/Source/Shaders/Builtin/Functions/unpackUint.glsl
// ref: https://github.com/CesiumGS/cesium/blob/49f9cfe7c2c06a853748df48f7dd11e240e541cc/packages/engine/Source/Scene/Model/FeatureIdPipelineStage.js
const unpackUint = (texel: ArrayLike<number>, channels: number[]) =>
  channels.reduce(
    (id, c, i) => id + texel[c] * [1, 256, 65536, 16777216][i],
    0,
  );

describe("featureIdsOfTexels against CesiumJS's czm_unpackUint", () => {
  it("reads every texel's channels the same way", async () => {
    await fc.assert(
      fc.property(
        fc
          .uint8Array({ minLength: 4, maxLength: 64 })
          .map((a) => a.subarray(0, a.length - (a.length % 4))),
        fc.shuffledSubarray([0, 1, 2, 3], { minLength: 1 }),
        fc.option(fc.nat(255)),
        (rgba, channels, nullId) => {
          const want = new Set<number>();
          for (let i = 0; i < rgba.length; i += 4) {
            const id = unpackUint(rgba.subarray(i, i + 4), channels);
            if (id !== nullId) want.add(id);
          }
          const got = featureIdsOfTexels(rgba, channels, nullId ?? undefined);
          expect([...got].sort((a, b) => a - b)).toEqual(
            [...want].sort((a, b) => a - b),
          );
        },
      ),
    );
  });

  it("finds the IDs FeatureIdTextureWithTextureTransform documents", async () => {
    // Its README: 8x8 texels whose red channel is [0, 64) * 3.
    const path = `${DATA}FeatureIdTextureWithTextureTransform/glTF/FeatureIdTextureWithTextureTransform.gltf`;
    const url = pathToFileURL(path).href;
    const doc = await loadGltf(
      new Uint8Array(readFileSync(path)),
      url,
      fileFetch,
    );
    const [set] = listFeatureIdSets(doc);
    expect(set).toMatchObject({ kind: "texture", featureCount: 64 });
    const ids = await textureFeatureIds(doc, set, url, fileFetch);
    expect([...(ids ?? [])].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 64 }, (_, i) => i * 3),
    );
  });
});
