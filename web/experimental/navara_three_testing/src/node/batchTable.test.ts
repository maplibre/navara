// Faults: `pnpm mutants --ts --files web/experimental/navara_three_testing/src/node/batchTable.ts`
// (StrykerJS): 111 killed, 7 timed out, 11 survived, 3 without coverage.
// Equivalent: the trim() of the feature and batch table JSON (JSON.parse
// accepts the padding). Missing assertions, open: an empty feature table
// JSON (`|| "{}"`), a feature count taken from the longest array without a
// *_LENGTH semantic (line 69), arrays longer than BATCH_LENGTH (the `i < n`
// guard), a batch table holding only `extras` or `extensions`, a
// `{byteOffset}` length with arrays longer than it.
import { describe, expect, it } from "vitest";

import { decodeBatchTable } from "./batchTable.js";

const pad = (s: string) => s + " ".repeat((8 - (s.length % 8)) % 8);

/** A tile of `magic` with the given tables (header 28 bytes, 32 for I3DM). */
function tile(
  magic: string,
  ft: object,
  bt: object | null,
  btBin = new Uint8Array(),
) {
  const enc = new TextEncoder();
  const ftJson = enc.encode(pad(JSON.stringify(ft)));
  const btJson = bt ? enc.encode(pad(JSON.stringify(bt))) : new Uint8Array();
  const header = magic === "i3dm" ? 32 : 28;
  const bytes = new Uint8Array(
    header + ftJson.length + btJson.length + btBin.length,
  );
  bytes.set(enc.encode(magic), 0);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, bytes.length, true);
  dv.setUint32(12, ftJson.length, true);
  dv.setUint32(16, 0, true);
  dv.setUint32(20, btJson.length, true);
  dv.setUint32(24, btBin.length, true);
  bytes.set(ftJson, header);
  bytes.set(btJson, header + ftJson.length);
  bytes.set(btBin, header + ftJson.length + btJson.length);
  return bytes;
}

describe("decodeBatchTable", () => {
  it("gives no rows for a batch table without properties", () => {
    expect(decodeBatchTable(tile("pnts", { POINTS_LENGTH: 3 }, {}))).toEqual(
      [],
    );
  });

  it("decodes JSON and binary B3DM properties", () => {
    const bin = new Uint8Array(16);
    const dv = new DataView(bin.buffer);
    dv.setFloat32(0, 1.5, true);
    dv.setFloat32(4, -2.25, true);
    [1, 2, 3, 4].forEach((v, i) => dv.setUint16(8 + i * 2, v, true));
    const rows = decodeBatchTable(
      tile(
        "b3dm",
        { BATCH_LENGTH: 2 },
        {
          name: ["a", "b"],
          height: { byteOffset: 0, componentType: "FLOAT", type: "SCALAR" },
          uv: { byteOffset: 8, componentType: "UNSIGNED_SHORT", type: "VEC2" },
          extras: { ignored: true },
        },
        bin,
      ),
    );
    expect(rows).toEqual([
      { name: "a", height: 1.5, uv: [1, 2] },
      { name: "b", height: -2.25, uv: [3, 4] },
    ]);
  });

  it("reads the I3DM 32-byte header and batches per instance without BATCH_ID", () => {
    const rows = decodeBatchTable(
      tile(
        "i3dm",
        { INSTANCES_LENGTH: 3, POSITION: { byteOffset: 0 } },
        { id: [7, 8, 9] },
      ),
    );
    expect(rows).toEqual([{ id: 7 }, { id: 8 }, { id: 9 }]);
  });

  it("batches an I3DM with BATCH_ID per instance, as CesiumJS does", () => {
    const bin = new Uint8Array(8);
    new DataView(bin.buffer).setFloat32(4, 2.5, true);
    const rows = decodeBatchTable(
      tile(
        "i3dm",
        {
          INSTANCES_LENGTH: 2,
          POSITION: { byteOffset: 0 },
          BATCH_ID: { byteOffset: 24 },
        },
        { h: { byteOffset: 0, componentType: "FLOAT", type: "SCALAR" } },
        bin,
      ),
    );
    expect(rows).toEqual([{ h: 0 }, { h: 2.5 }]);
  });

  it("uses BATCH_LENGTH over POINTS_LENGTH when PNTS has BATCH_ID", () => {
    const perBatch = decodeBatchTable(
      tile(
        "pnts",
        { POINTS_LENGTH: 4, BATCH_LENGTH: 2, BATCH_ID: { byteOffset: 0 } },
        { c: [1, 2] },
      ),
    );
    expect(perBatch).toEqual([{ c: 1 }, { c: 2 }]);
    const perPoint = decodeBatchTable(
      tile("pnts", { POINTS_LENGTH: 2 }, { c: [5, 6] }),
    );
    expect(perPoint).toEqual([{ c: 5 }, { c: 6 }]);
  });

  it("gives no rows without a batch table or for other payloads", () => {
    expect(decodeBatchTable(tile("b3dm", { BATCH_LENGTH: 0 }, null))).toEqual(
      [],
    );
    expect(
      decodeBatchTable(new TextEncoder().encode("glTF\x02\x00\x00\x00")),
    ).toEqual([]);
  });
});
