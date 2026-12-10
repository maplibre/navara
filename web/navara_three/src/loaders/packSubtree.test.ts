import { afterEach, describe, expect, it, vi } from "vitest";

import { packSubtree } from "./packSubtree";

const encode = (json: unknown) =>
  new TextEncoder().encode(JSON.stringify(json));

/** A binary subtree of `json` and `binary`, as the spec lays it out. */
const binarySubtree = (json: unknown, binary: number[]) => {
  const text = encode(json);
  const jsonLength = (text.byteLength + 7) & ~7;
  const binLength = (binary.length + 7) & ~7;
  const bytes = new Uint8Array(24 + jsonLength + binLength).fill(
    0x20,
    24,
    24 + jsonLength,
  );
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("subt"));
  view.setUint32(4, 1, true);
  view.setBigUint64(8, BigInt(jsonLength), true);
  view.setBigUint64(16, BigInt(binLength), true);
  bytes.set(text, 24);
  bytes.fill(0, 24 + jsonLength);
  bytes.set(binary, 24 + jsonLength);
  return bytes;
};

const readSubtree = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const jsonLength = Number(view.getBigUint64(8, true));
  const binLength = Number(view.getBigUint64(16, true));
  return {
    magic: new TextDecoder().decode(bytes.subarray(0, 4)),
    version: view.getUint32(4, true),
    json: JSON.parse(
      new TextDecoder().decode(bytes.subarray(24, 24 + jsonLength)),
    ),
    bin: bytes.subarray(24 + jsonLength, 24 + jsonLength + binLength),
  };
};

describe("packSubtree", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const stubFiles = (files: Record<string, number[]>) => {
    const fetch = vi.fn(async (url: string) => {
      const data = files[url];
      return data
        ? new Response(new Uint8Array(data))
        : new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  // standard: 3D Tiles 1.1 §Implicit Tiling, Buffers and Buffer Views:
  // relative buffer URIs resolve against the subtree file.
  it("packs the external buffer of a JSON subtree into a binary subtree", async () => {
    stubFiles({ "https://example.com/t/availability.bin?key=1": [0b1010] });
    const json = {
      buffers: [{ uri: "../availability.bin", byteLength: 1 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 1 }],
      tileAvailability: { constant: 1 },
      contentAvailability: [{ constant: 1 }, { bitstream: 0 }],
      childSubtreeAvailability: { constant: 0 },
    };
    const packed = readSubtree(
      await packSubtree(
        encode(json),
        "https://example.com/t/subtrees/0.0.0.json?key=1",
      ),
    );
    expect(packed.magic).toBe("subt");
    expect(packed.version).toBe(1);
    expect(packed.json.buffers).toEqual([{ byteLength: 8 }]);
    expect(packed.json.bufferViews).toEqual([
      { buffer: 0, byteOffset: 0, byteLength: 1 },
    ]);
    expect(packed.json.contentAvailability).toEqual(json.contentAvailability);
    expect([...packed.bin]).toEqual([0b1010, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("appends external buffers after the binary chunk's own buffer", async () => {
    stubFiles({ "https://example.com/b.bin": [7, 8] });
    const json = {
      buffers: [{ byteLength: 3 }, { uri: "b.bin", byteLength: 2 }],
      bufferViews: [
        { buffer: 0, byteLength: 3 },
        { buffer: 1, byteOffset: 1, byteLength: 1 },
      ],
      tileAvailability: { bitstream: 0 },
      childSubtreeAvailability: { bitstream: 1 },
    };
    const packed = readSubtree(
      await packSubtree(
        binarySubtree(json, [1, 2, 3]),
        "https://example.com/0.0.0.subtree",
      ),
    );
    expect(packed.json.buffers).toEqual([{ byteLength: 16 }]);
    expect(packed.json.bufferViews).toEqual([
      { buffer: 0, byteOffset: 0, byteLength: 3 },
      { buffer: 0, byteOffset: 9, byteLength: 1 },
    ]);
    expect([...packed.bin.subarray(0, 10)]).toEqual([
      1, 2, 3, 0, 0, 0, 0, 0, 7, 8,
    ]);
  });

  it("returns a subtree without external buffers as is", async () => {
    const fetch = stubFiles({});
    const binary = binarySubtree(
      {
        buffers: [{ byteLength: 1 }],
        bufferViews: [{ buffer: 0, byteLength: 1 }],
        tileAvailability: { bitstream: 0 },
        childSubtreeAvailability: { constant: 0 },
      },
      [1],
    );
    expect(await packSubtree(binary, "https://example.com/0.0.0.subtree")).toBe(
      binary,
    );
    const json = encode({
      tileAvailability: { constant: 1 },
      childSubtreeAvailability: { constant: 0 },
    });
    expect(await packSubtree(json, "https://example.com/0.0.0.json")).toBe(
      json,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails when an external buffer cannot be fetched", async () => {
    stubFiles({});
    const json = encode({
      buffers: [{ uri: "missing.bin", byteLength: 1 }],
      bufferViews: [{ buffer: 0, byteLength: 1 }],
      tileAvailability: { bitstream: 0 },
      childSubtreeAvailability: { constant: 0 },
    });
    await expect(
      packSubtree(json, "https://example.com/0.0.0.json"),
    ).rejects.toThrow("Request failed with 404");
  });
});
