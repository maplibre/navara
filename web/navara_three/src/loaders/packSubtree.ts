import { mergeQuery } from "./mergeQuery";

type SubtreeBuffer = { uri?: string; byteLength: number };

type SubtreeJson = {
  buffers?: SubtreeBuffer[];
  bufferViews?: { buffer: number; byteOffset?: number }[];
};

const MAGIC = 0x74627573; // "subt"
const HEADER_LENGTH = 24;

const align8 = (n: number) => (n + 7) & ~7;

/**
 * Packs the external buffers of a 3D Tiles implicit tiling subtree fetched
 * from `url` into the binary chunk of a binary subtree, since the engine
 * reads a subtree's buffers from its binary chunk only. A subtree without
 * external buffers is returned as is.
 *
 * Buffers with a `uri` are fetched with `init`, resolved against `url` with
 * its query merged like other 3D Tiles resources, and follow the binary
 * chunk's own buffer, each 8-byte aligned.
 */
export async function packSubtree(
  bytes: Uint8Array<ArrayBuffer>,
  url: string,
  init?: RequestInit,
): Promise<Uint8Array<ArrayBuffer>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isBinary =
    bytes.byteLength >= HEADER_LENGTH && view.getUint32(0, true) === MAGIC;
  const jsonLength = isBinary ? Number(view.getBigUint64(8, true)) : 0;
  const jsonBytes = isBinary
    ? bytes.subarray(HEADER_LENGTH, HEADER_LENGTH + jsonLength)
    : bytes;
  const text = new TextDecoder().decode(jsonBytes);
  // Most subtrees keep their buffers in the binary chunk: skip parsing them.
  if (!text.includes('"uri"')) return bytes;
  const subtree = JSON.parse(text) as SubtreeJson;
  const buffers = subtree.buffers ?? [];
  if (buffers.every((b) => b.uri === undefined)) return bytes;

  const binaryStart = HEADER_LENGTH + jsonLength;
  const binary = isBinary
    ? bytes.subarray(
        binaryStart,
        binaryStart + Number(view.getBigUint64(16, true)),
      )
    : new Uint8Array();
  const resolve = mergeQuery(new URL(url).search);
  const data = await Promise.all(
    buffers.map(async ({ uri, byteLength }, i) => {
      // Only the first buffer may be the binary chunk.
      if (uri === undefined)
        return binary.subarray(0, i === 0 ? byteLength : 0);
      const res = await fetch(resolve(new URL(uri, url).href), init);
      if (!res.ok) {
        throw new Error(`Request failed with ${res.status} ${res.statusText}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    }),
  );

  let length = 0;
  const offsets = data.map((d) => {
    const offset = length;
    length = align8(offset + d.byteLength);
    return offset;
  });
  for (const bufferView of subtree.bufferViews ?? []) {
    bufferView.byteOffset =
      (bufferView.byteOffset ?? 0) + (offsets[bufferView.buffer] ?? 0);
    bufferView.buffer = 0;
  }
  subtree.buffers = [{ byteLength: length }];

  const json = new TextEncoder().encode(JSON.stringify(subtree));
  const paddedJson = align8(json.byteLength);
  const packed = new Uint8Array(HEADER_LENGTH + paddedJson + length);
  const out = new DataView(packed.buffer);
  out.setUint32(0, MAGIC, true);
  out.setUint32(4, 1, true);
  out.setBigUint64(8, BigInt(paddedJson), true);
  out.setBigUint64(16, BigInt(length), true);
  packed.set(json, HEADER_LENGTH);
  // The JSON chunk is padded with spaces.
  packed.fill(
    0x20,
    HEADER_LENGTH + json.byteLength,
    HEADER_LENGTH + paddedJson,
  );
  data.forEach((d, i) => {
    packed.set(d, HEADER_LENGTH + paddedJson + offsets[i]);
  });
  return packed;
}
