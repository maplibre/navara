/** A glTF JSON document, kept as plain JSON: the tool copies what it does
 * not edit as it is. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type GltfJson = Record<string, any>;

export type Glb = {
  json: GltfJson;
  /** The BIN chunk, empty when the file has none. */
  bin: Uint8Array;
};

const MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

export function parseGlb(bytes: Uint8Array): Glb {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== MAGIC) {
    throw new Error("not a GLB file");
  }
  if (view.getUint32(4, true) !== 2) throw new Error("only glTF 2.0 is read");
  let json: GltfJson | undefined;
  let bin: Uint8Array = new Uint8Array(0);
  for (let offset = 12; offset + 8 <= bytes.byteLength;) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(data));
    else if (type === CHUNK_BIN) bin = data;
    offset += 8 + length;
  }
  if (!json) throw new Error("GLB has no JSON chunk");
  return { json, bin };
}

const pad4 = (n: number) => (4 - (n % 4)) % 4;

export function writeGlb(json: GltfJson, bin: Uint8Array): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = text.byteLength + pad4(text.byteLength);
  const binLength = bin.byteLength + pad4(bin.byteLength);
  const total = 12 + 8 + jsonLength + (binLength > 0 ? 8 + binLength : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(text, 20);
  out.fill(0x20, 20 + text.byteLength, 20 + jsonLength); // spaces
  if (binLength > 0) {
    const at = 20 + jsonLength;
    view.setUint32(at, binLength, true);
    view.setUint32(at + 4, CHUNK_BIN, true);
    out.set(bin, at + 8);
  }
  return out;
}

/** Appends byte blocks to a BIN chunk, each at the alignment it asks for. */
export class BinWriter {
  private parts: Uint8Array[] = [];
  length = 0;

  constructor(initial: Uint8Array) {
    this.push(initial, 1);
  }

  /** Appends `bytes` and returns their byte offset. */
  push(bytes: Uint8Array, alignment: number): number {
    const padding = (alignment - (this.length % alignment)) % alignment;
    if (padding) this.parts.push(new Uint8Array(padding));
    const offset = this.length + padding;
    this.parts.push(bytes);
    this.length = offset + bytes.byteLength;
    return offset;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.byteLength;
    }
    return out;
  }
}
