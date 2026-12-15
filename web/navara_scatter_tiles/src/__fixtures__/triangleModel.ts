/**
 * A one-triangle GLB for tests, 1 m tall, with its origin at its foot.
 */
export function triangleModel(): Uint8Array {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  });
  // ASCII only, so characters are bytes.
  const text = new TextEncoder().encode(
    json.padEnd(Math.ceil(json.length / 4) * 4, " "),
  );
  const out = new Uint8Array(12 + 8 + text.byteLength + 8 + 36);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true);
  view.setUint32(8, out.byteLength, true);
  view.setUint32(12, text.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(text, 20);
  view.setUint32(20 + text.byteLength, 36, true);
  view.setUint32(24 + text.byteLength, 0x004e4942, true); // BIN
  out.set(new Uint8Array(positions.buffer), 28 + text.byteLength);
  return out;
}
