import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { decodeBatchTable } from "./batchTable.js";
import { arrayBufferOf, Cesium, cesiumValues } from "./cesium.test-helper.js";

// standard: 3D Tiles 1.0 Batch Table of B3DM, I3DM and PNTS. Cross-checked
// against CesiumJS (@cesium/engine), run on the same tiles.
// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification/TileFormats/BatchTable

// The camelCase tiles are from CesiumJS Specs/Data/Cesium3DTiles; the
// kebab-case ones are synthetic, covering every componentType and type, JSON
// nulls, objects, `extras`, `extensions`, and each form of a
// GlobalPropertyScalar length.
const DIR = fileURLToPath(
  new URL("../../fixtures/batch-table/", import.meta.url),
);

// CesiumJS's loaders pass a `[number]` or binary (typed array) length on as
// is; the spec defines both as the scalar they hold.
const scalar = (v: unknown) =>
  typeof v === "object" && v !== null ? (v as number[])[0] : (v as number);

/**
 * CesiumJS's decoding of a tile's batch table: its parser, the feature count
 * read the way B3dmLoader, I3dmLoader and PntsLoader read it, then
 * parseBatchTable and PropertyTable.getProperty for every property.
 */
function cesiumBatchTable(bytes: Uint8Array): Record<string, unknown>[] {
  const buffer = arrayBufferOf(bytes);
  const magic = new TextDecoder().decode(bytes.subarray(0, 4));
  let parsed;
  let count;
  if (magic === "pnts") {
    parsed = Cesium.PntsParser.parse(buffer);
    count = scalar(parsed.batchLength ?? parsed.pointsLength);
  } else {
    parsed = (magic === "b3dm" ? Cesium.B3dmParser : Cesium.I3dmParser).parse(
      buffer,
    );
    const ft = new Cesium.Cesium3DTileFeatureTable(
      parsed.featureTableJson,
      parsed.featureTableBinary,
    );
    count = scalar(
      ft.getGlobalProperty(
        magic === "b3dm" ? "BATCH_LENGTH" : "INSTANCES_LENGTH",
      ),
    );
  }
  if (!parsed.batchTableJson) return [];
  const table = Cesium.parseBatchTable({
    count,
    batchTable: parsed.batchTableJson,
    binaryBody: parsed.batchTableBinary,
  }).getPropertyTable(0);
  if (!table) return [];
  const rows = [];
  for (let i = 0; i < count; i++) {
    rows.push(
      cesiumValues(table.getPropertyIds(i), (id) => table.getProperty(i, id)),
    );
  }
  return rows;
}

/**
 * A tile whose batch table has only binary properties, so its feature count
 * comes from the feature table alone (`BATCH_LENGTH`, `INSTANCES_LENGTH` or
 * `POINTS_LENGTH`).
 */
function binaryOnlyTile(magic: "b3dm" | "i3dm" | "pnts"): Uint8Array {
  const enc = new TextEncoder();
  const header = magic === "i3dm" ? 32 : 28;
  // JSON padded so the section after it starts 8-byte aligned.
  const json = (value: unknown, start: number) => {
    const bytes = enc.encode(JSON.stringify(value));
    const out = new Uint8Array(((start + bytes.length + 7) & ~7) - start);
    out.fill(0x20).set(bytes);
    return out;
  };
  const ftJson = json(
    magic === "b3dm"
      ? { BATCH_LENGTH: 3 }
      : {
          [magic === "i3dm" ? "INSTANCES_LENGTH" : "POINTS_LENGTH"]: 3,
          POSITION: { byteOffset: 0 },
        },
    header,
  );
  const ftBin = new Uint8Array(magic === "b3dm" ? 0 : 40);
  const btJson = json(
    {
      v: { byteOffset: 0, componentType: "SHORT", type: "VEC2" },
      w: { byteOffset: 16, componentType: "DOUBLE", type: "SCALAR" },
    },
    header + ftJson.length + ftBin.length,
  );
  const btBin = new Uint8Array(40);
  const bt = new DataView(btBin.buffer);
  [-1, 2, 300, -32768, 32767, 0].forEach((x, i) => bt.setInt16(i * 2, x, true));
  [0.5, -1e300, 7].forEach((x, i) => bt.setFloat64(16 + i * 8, x, true));
  // A placeholder glTF the parsers require and never decode.
  const gltf = new Uint8Array(magic === "pnts" ? 0 : 8);
  const parts = [ftJson, ftBin, btJson, btBin, gltf];
  const out = new Uint8Array(header + parts.reduce((n, p) => n + p.length, 0));
  const dv = new DataView(out.buffer);
  out.set(enc.encode(magic));
  dv.setUint32(4, 1, true);
  dv.setUint32(8, out.length, true);
  [ftJson, ftBin, btJson, btBin].forEach((p, i) =>
    dv.setUint32(12 + i * 4, p.length, true),
  );
  if (magic === "i3dm") dv.setUint32(28, 1, true);
  let o = header;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// CesiumJS reads a null element of a JSON property as no value; the Batch
// Table spec allows null elements ("Elements may be null"), so the oracle
// keeps them.
const dropNulls = (rows: Record<string, unknown>[]) =>
  rows.map((r) =>
    Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)),
  );

describe("decodeBatchTable against CesiumJS", () => {
  const tiles = readdirSync(DIR).filter((f) => /\.(b3dm|i3dm|pnts)$/.test(f));

  it.each(tiles)("decodes %s", (file) => {
    const bytes = new Uint8Array(readFileSync(DIR + file));
    expect(dropNulls(decodeBatchTable(bytes))).toEqual(cesiumBatchTable(bytes));
  });

  it.each(["b3dm", "i3dm", "pnts"] as const)(
    "decodes a binary-only batch table (%s)",
    (magic) => {
      const bytes = binaryOnlyTile(magic);
      const rows = decodeBatchTable(bytes);
      expect(rows.length).toBe(3);
      expect(rows).toEqual(cesiumBatchTable(bytes));
    },
  );

  it("keeps null JSON elements", () => {
    const rows = decodeBatchTable(
      new Uint8Array(readFileSync(`${DIR}array-batch-length.b3dm`)),
    );
    expect(rows.map((r) => r.name)).toEqual(["a", null, { k: [1, 2] }]);
  });
});
