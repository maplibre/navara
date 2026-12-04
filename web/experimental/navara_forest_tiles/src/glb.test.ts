import { describe, expect, it } from "vitest";

import { BinWriter, parseGlb, writeGlb } from "./glb";

describe("glb", () => {
  it("reads back what it writes, padding chunks to 4 bytes", () => {
    const bytes = writeGlb(
      { asset: { version: "2.0" } },
      new Uint8Array([1, 2, 3]),
    );
    expect(bytes.byteLength % 4).toBe(0);
    const { json, bin } = parseGlb(bytes);
    expect(json).toEqual({ asset: { version: "2.0" } });
    expect([...bin]).toEqual([1, 2, 3, 0]);
  });

  it("aligns appended blocks", () => {
    const writer = new BinWriter(new Uint8Array(5));
    expect(writer.push(new Uint8Array(1), 4)).toBe(8);
    expect(writer.push(new Uint8Array(1), 8)).toBe(16);
    expect(writer.bytes().byteLength).toBe(17);
  });
});
