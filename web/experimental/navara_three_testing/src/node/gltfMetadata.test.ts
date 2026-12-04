// Faults: `pnpm mutants --ts --files web/experimental/navara_three_testing/src/node/gltfMetadata.ts`
// (StrykerJS, with gltfMetadata.reference.test.ts): 264 killed, 4 timed out,
// 54 survived, 4 without coverage. Equivalent on valid glTF: the optional
// chaining and `?? default` on fields the spec requires (lines 84, 160-164,
// 183, 230-240, 308, 314, 352-353). Missing assertions, open: malformed or
// incomplete input (a failed external fetch, absent buffer, bufferView,
// offsets, texture or image: lines 29, 31, 87, 157-158, 171, 232, 351-361,
// 373), GLB detection of a short or non-GLB input (16-20), a second BIN
// chunk and the chunk loop bound (51, 56), EXT_instance_features on nodes
// (311-314), the kind label of implicit feature ID sets (285-293), a
// feature ID texture image in a bufferView (356-358).
import { describe, expect, it } from "vitest";

import {
  decodePropertyTables,
  featureIdsOfTexels,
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
