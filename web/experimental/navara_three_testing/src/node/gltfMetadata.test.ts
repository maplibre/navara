// Faults: `pnpm mutants --ts --files web/experimental/navara_three_testing/src/node/gltfMetadata.ts`
// (StrykerJS, with gltfMetadata.reference.test.ts), whole file at 9c973ab47
// (the line numbers below are of that commit): 264 killed, 4 timed out,
// 54 survived, 4 without coverage. Equivalent on valid glTF: the optional
// chaining and `?? default` on fields the spec requires (lines 84, 160-164,
// 183, 230-240, 308, 314, 352-353). Missing assertions, open: malformed or
// incomplete input (a failed external fetch, absent buffer, bufferView,
// offsets, texture or image: lines 29, 31, 87, 157-158, 171, 232, 351-361,
// 373), GLB detection of a short or non-GLB input (16-20), a second BIN
// chunk and the chunk loop bound (51, 56), EXT_instance_features on nodes
// (311-314), the kind label of implicit feature ID sets (285-293), a
// feature ID texture image in a bufferView (356-358).
// `accessorScalars`, `labeledFeatureRows` and `declaredFeatureIdLabels`
// (`--base 9c973ab47`, their lines only): every mutant killed but these,
// equivalent on valid glTF: optional chaining on required fields and the
// guard of an accessor without a buffer view, which bufferViewBytes also
// rejects (`accessorScalars`), and the missing `_FEATURE_ID_n` guard,
// which `accessorScalars` repeats; `?? []` on absent meshes or primitives;
// `Math.min` of the columns' lengths, equal in valid glTF (all attributes
// have the vertex count).
import { describe, expect, it } from "vitest";

import {
  accessorScalars,
  declaredFeatureIdLabels,
  decodePropertyTables,
  featureIdsOfTexels,
  labeledFeatureRows,
  listFeatureIdSets,
  loadGltf,
} from "./gltfMetadata.js";

/** A GLB whose BIN chunk holds `views` back to back, one buffer view each. */
function glb(json: Record<string, unknown>, views: Uint8Array[]) {
  const pad4 = (n: number) => (n + 3) & ~3;
  const offsets: number[] = [];
  let len = 0;
  for (const v of views) {
    offsets.push(len);
    len = pad4(len + v.length);
  }
  const bin = new Uint8Array(len);
  views.forEach((v, i) => bin.set(v, offsets[i]));
  const full = {
    ...json,
    buffers: [{ byteLength: len }],
    bufferViews: views.map((v, i) => ({
      buffer: 0,
      byteOffset: offsets[i],
      byteLength: v.length,
    })),
  };
  let text = JSON.stringify(full);
  text += " ".repeat(pad4(text.length) - text.length);
  const jsonBytes = new TextEncoder().encode(text);
  const out = new Uint8Array(12 + 8 + jsonBytes.length + 8 + bin.length);
  const dv = new DataView(out.buffer);
  out.set(new TextEncoder().encode("glTF"));
  dv.setUint32(4, 2, true);
  dv.setUint32(8, out.length, true);
  dv.setUint32(12, jsonBytes.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  const b = 20 + jsonBytes.length;
  dv.setUint32(b, bin.length, true);
  dv.setUint32(b + 4, 0x004e4942, true);
  out.set(bin, b + 8);
  return out;
}

const u8 = (...xs: number[]) => new Uint8Array(xs);
const typed = (a: ArrayBufferView) =>
  new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

describe("decodePropertyTables", () => {
  const schema = {
    enums: {
      kind: {
        valueType: "UINT8",
        values: [
          { name: "house", value: 0 },
          { name: "shop", value: 1 },
        ],
      },
    },
    classes: {
      building: {
        properties: {
          temp: {
            type: "SCALAR",
            componentType: "UINT8",
            normalized: true,
            scale: 100,
          },
          staff: { type: "SCALAR", componentType: "INT16", noData: -1 },
          year: { type: "STRING", default: "2022" },
          name: { type: "STRING" },
          open: { type: "BOOLEAN" },
          kind: { type: "ENUM", enumType: "kind" },
          floors: { type: "SCALAR", componentType: "UINT8", array: true },
          pos: {
            type: "VEC2",
            componentType: "FLOAT32",
            array: true,
            count: 1,
          },
        },
      },
    },
  };
  const views = [
    u8(0, 255), // 0 temp
    typed(new Int16Array([5, -1])), // 1 staff
    new TextEncoder().encode("ab"), // 2 name values
    typed(new Uint16Array([0, 1, 2])), // 3 name string offsets
    u8(0b10), // 4 open
    u8(1, 0), // 5 kind
    u8(3, 4, 5), // 6 floors values
    u8(0, 1, 3), // 7 floors array offsets
    typed(new Float32Array([1, 2, 3, 4])), // 8 pos
  ];
  const json = {
    asset: { version: "2.0" },
    extensions: {
      EXT_structural_metadata: {
        schema,
        propertyTables: [
          {
            class: "building",
            count: 2,
            properties: {
              temp: { values: 0, offset: 18, scale: 6 },
              staff: { values: 1 },
              name: { values: 2, stringOffsets: 3, stringOffsetType: "UINT16" },
              open: { values: 4 },
              kind: { values: 5 },
              floors: {
                values: 6,
                arrayOffsets: 7,
                arrayOffsetType: "UINT8",
              },
              pos: { values: 8 },
            },
          },
        ],
      },
    },
    meshes: [
      {
        primitives: [
          {
            extensions: {
              EXT_mesh_features: {
                featureIds: [
                  { featureCount: 2, attribute: 0, propertyTable: 0 },
                  {
                    featureCount: 4,
                    nullFeatureId: 0,
                    texture: { index: 0, channels: [1, 0] },
                  },
                ],
              },
            },
          },
        ],
      },
    ],
  };

  it("decodes and resolves every row per the class and table", async () => {
    const doc = await loadGltf(glb(json, views), "https://x.test/a.glb");
    const [t] = decodePropertyTables(doc);
    expect(t.undecoded).toEqual([]);
    expect(t.rows[0]).toEqual({
      temp: 18,
      staff: 5,
      year: "2022",
      name: "a",
      open: false,
      kind: "shop",
      floors: [3],
      pos: [[1, 2]],
    });
    expect(t.rows[1].temp).toBeCloseTo(24, 10);
    expect(t.rows[1].staff).toBeNull();
    expect(t.rows[1]).toMatchObject({
      name: "b",
      open: true,
      kind: "house",
      floors: [4, 5],
      pos: [[3, 4]],
    });
  });

  it("lists feature ID sets by kind", async () => {
    const doc = await loadGltf(glb(json, views), "https://x.test/a.glb");
    const sets = listFeatureIdSets(doc);
    expect(sets.map((s) => s.kind)).toEqual(["attribute", "texture"]);
    expect(sets[1].texture).toEqual({
      index: 0,
      texCoord: 0,
      channels: [1, 0],
    });
  });

  it("skips meshopt-compressed buffer views", async () => {
    const doc = await loadGltf(glb(json, views), "https://x.test/a.glb");
    doc.json.bufferViews[1].extensions = { EXT_meshopt_compression: {} };
    expect(decodePropertyTables(doc)[0].undecoded).toEqual(["staff"]);
  });
});

describe("featureIdsOfTexels", () => {
  it("combines channels least significant first and drops the null ID", () => {
    const rgba = u8(1, 2, 0, 255, 0, 0, 0, 255, 3, 0, 0, 255);
    const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);
    // Texel (R=1, G=2) with channels [G, R]: 2 + 1 * 256.
    expect(sorted(featureIdsOfTexels(rgba, [1, 0]))).toEqual([0, 258, 768]);
    expect(sorted(featureIdsOfTexels(rgba, [0], 0))).toEqual([1, 3]);
  });
});

describe("labeledFeatureRows", () => {
  /**
   * Four vertices: "building" IDs 0, 0, 1 and the null ID 9 over a 2-row
   * table, an unlabeled set 0..3 over a 4-row table, and a texture set.
   */
  const json = {
    accessors: [
      { bufferView: 0, componentType: 5121, count: 4, type: "SCALAR" },
      { bufferView: 1, componentType: 5121, count: 4, type: "SCALAR" },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { _FEATURE_ID_0: 0, _FEATURE_ID_1: 1 },
            extensions: {
              EXT_mesh_features: {
                featureIds: [
                  {
                    label: "building",
                    attribute: 0,
                    propertyTable: 0,
                    nullFeatureId: 9,
                    featureCount: 2,
                  },
                  { attribute: 1, propertyTable: 1, featureCount: 4 },
                  { label: "facade", texture: { index: 0 }, featureCount: 2 },
                ],
              },
            },
          },
        ],
      },
    ],
    extensions: {
      EXT_structural_metadata: {
        schema: {
          classes: {
            a: {
              properties: { h: { type: "SCALAR", componentType: "FLOAT32" } },
            },
            b: {
              properties: { k: { type: "SCALAR", componentType: "UINT8" } },
            },
          },
        },
        propertyTables: [
          { class: "a", count: 2, properties: { h: { values: 2 } } },
          { class: "b", count: 4, properties: { k: { values: 3 } } },
        ],
      },
    },
  };
  const views = [
    u8(0, 0, 1, 9),
    u8(0, 1, 2, 3),
    typed(new Float32Array([10, 20])),
    u8(5, 6, 7, 8),
  ];
  const decode = async () => {
    const doc = await loadGltf(glb(json, views), "https://x.test/a.glb");
    return { doc, tables: decodePropertyTables(doc) };
  };

  it("nests each named set's row per vertex, without a null ID or a texture set", async () => {
    const { doc, tables } = await decode();

    expect(labeledFeatureRows(doc, tables, "all")).toStrictEqual({
      rows: [
        { building: { h: 10 }, featureId_1: { k: 5 } },
        { building: { h: 10 }, featureId_1: { k: 6 } },
        { building: { h: 20 }, featureId_1: { k: 7 } },
        { featureId_1: { k: 8 } },
      ],
      undecoded: [],
    });
  });

  it("keeps only the named sets, one row per distinct combination", async () => {
    const { doc, tables } = await decode();

    expect(labeledFeatureRows(doc, tables, ["building"]).rows).toEqual([
      { building: { h: 10 } },
      { building: { h: 20 } },
      {},
    ]);
  });

  it("reads nothing of a primitive without a named set", async () => {
    const { doc, tables } = await decode();

    expect(labeledFeatureRows(doc, tables, ["roof"])).toStrictEqual({
      rows: [],
      undecoded: [],
    });
  });

  it("leaves out a null ID within the table and a set without a table", async () => {
    const { doc, tables } = await decode();
    const [building, part] =
      doc.json.meshes[0].primitives[0].extensions.EXT_mesh_features.featureIds;
    building.nullFeatureId = 1;
    delete part.propertyTable;

    expect(
      labeledFeatureRows(doc, tables, ["building", "featureId_1"]).rows,
    ).toStrictEqual([{ building: { h: 10 } }, {}]);
  });

  it("reads a label only where it indexes the table of its first declaration", async () => {
    const { doc, tables } = await decode();
    // A second primitive whose unlabeled set indexes table 0, while
    // featureId_1 first indexes table 1.
    const [first] = doc.json.meshes[0].primitives;
    doc.json.meshes[0].primitives.push({
      attributes: first.attributes,
      extensions: {
        EXT_mesh_features: {
          featureIds: [
            first.extensions.EXT_mesh_features.featureIds[0],
            { attribute: 1, propertyTable: 0 },
          ],
        },
      },
    });

    expect(labeledFeatureRows(doc, tables, ["featureId_1"]).rows).toStrictEqual(
      [
        { featureId_1: { k: 5 } },
        { featureId_1: { k: 6 } },
        { featureId_1: { k: 7 } },
        { featureId_1: { k: 8 } },
      ],
    );
  });

  it("lists a primitive whose IDs it cannot read", async () => {
    const { doc, tables } = await decode();
    const texture = labeledFeatureRows(doc, tables, ["facade"]);
    // A Draco primitive's accessors have no buffer view.
    delete doc.json.accessors[1].bufferView;
    const draco = labeledFeatureRows(doc, tables, ["building", "featureId_1"]);

    for (const { rows, undecoded } of [texture, draco]) {
      expect(rows).toEqual([]);
      expect(undecoded).toEqual(["meshes[0].primitives[0]"]);
    }
  });
});

describe("accessorScalars", () => {
  const doc = (
    componentType: number,
    bytes: Uint8Array,
    byteStride?: number,
  ) => ({
    json: {
      accessors: [{ bufferView: 0, componentType, count: 2, type: "SCALAR" }],
      bufferViews: [{ buffer: 0, byteLength: bytes.length, byteStride }],
    },
    buffers: [bytes],
  });

  it.each([
    [5120, typed(new Int8Array([-2, 3])), [-2, 3]],
    [5121, typed(new Uint8Array([2, 3])), [2, 3]],
    [5122, typed(new Int16Array([-2, 300])), [-2, 300]],
    [5123, typed(new Uint16Array([2, 300])), [2, 300]],
    [5125, typed(new Uint32Array([2, 70000])), [2, 70000]],
    [5126, typed(new Float32Array([2.5, 3])), [2.5, 3]],
  ])("reads componentType %i", (componentType, bytes, values) => {
    expect(accessorScalars(doc(componentType, bytes), 0)).toEqual(values);
  });

  it("steps by the buffer view's byteStride", () => {
    expect(
      accessorScalars(doc(5121, u8(7, 0, 0, 0, 9, 0, 0, 0), 4), 0),
    ).toEqual([7, 9]);
  });

  it("gives nothing for a sparse accessor, a missing view or component type", () => {
    const sparse = doc(5121, u8(1, 2));
    sparse.json.accessors[0] = {
      ...sparse.json.accessors[0],
      sparse: {},
    } as never;
    const unknownType = doc(5124, u8(1, 2, 3, 4, 5, 6, 7, 8));
    expect(accessorScalars(sparse, 0)).toBeUndefined();
    expect(accessorScalars(unknownType, 0)).toBeUndefined();
    expect(accessorScalars(doc(5121, u8(1, 2)), 1)).toBeUndefined();
  });
});

describe("declaredFeatureIdLabels", () => {
  it("names each set once, unlabeled ones by their index", () => {
    const doc = {
      json: {
        meshes: [
          {
            primitives: [
              {
                extensions: {
                  EXT_mesh_features: { featureIds: [{ label: "a" }, {}] },
                },
              },
              {
                extensions: {
                  EXT_mesh_features: {
                    featureIds: [{ label: "a" }, { label: "b" }],
                  },
                },
              },
              {},
            ],
          },
        ],
      },
      buffers: [],
    };

    expect(declaredFeatureIdLabels(doc)).toEqual(["a", "featureId_1", "b"]);
    expect(declaredFeatureIdLabels({ json: {}, buffers: [] })).toEqual([]);
  });
});
