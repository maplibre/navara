type Accessor = {
  bufferView: number;
  componentType: number;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
};

/** What a fixture turns on besides a lit material with a base color. */
export type GltfFixtureOptions = {
  /** The glTF material. */
  material?: Record<string, unknown>;
  /** Vertex normals (default), without which the loader shades flat. */
  normals?: boolean;
  /** Vertex colors. */
  colors?: boolean;
  /** Texture coordinates, and one texture, index 0, for the material's maps. */
  texture?: boolean;
  /**
   * A second node without a skin, drawing the same triangle with the same
   * material; at this place, or the first one's.
   */
  twice?: boolean | [number, number, number];
  /** Skins the triangle to one joint. */
  skinned?: boolean;
  /** A morph target that moves the triangle by this along +X. */
  morph?: { offset: number; weight: number };
  /** A clip named "clip" that holds the morph target at this weight. */
  clip?: { weight: number };
  /** Moves the vertices by this along +X. */
  offset?: number;
};

const FLOAT = 5126;
const UNSIGNED_SHORT = 5123;
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as const;

function dataUri(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:application/octet-stream;base64,${btoa(binary)}`;
}

/** A 2x2 opaque white PNG. */
function whitePixels(): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 2;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No 2D context");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, 2, 2);
  return canvas.toDataURL();
}

/**
 * The JSON of a self-contained glTF 2.0 model for the tests: one triangle
 * around the origin, facing +Z, in one mesh node.
 */
export function gltfFixture(options: GltfFixtureOptions = {}): string {
  const chunks: Uint8Array[] = [];
  const bufferViews: { buffer: 0; byteOffset: number; byteLength: number }[] =
    [];
  const accessors: Accessor[] = [];
  let byteLength = 0;
  const add = (
    data: Float32Array | Uint16Array,
    type: keyof typeof COMPONENTS,
    bounds?: { min: number[]; max: number[] },
  ): number => {
    bufferViews.push({
      buffer: 0,
      byteOffset: byteLength,
      byteLength: data.byteLength,
    });
    // An accessor starts at a multiple of its component's size.
    const padded = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
    padded.set(new Uint8Array(data.buffer));
    chunks.push(padded);
    byteLength += padded.byteLength;
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: data instanceof Float32Array ? FLOAT : UNSIGNED_SHORT,
      count: data.length / COMPONENTS[type],
      type,
      ...bounds,
    });
    return accessors.length - 1;
  };

  const x = options.offset ?? 0;
  const attributes: Record<string, number> = {
    POSITION: add(
      Float32Array.from([x - 4, -4, 0, x + 4, -4, 0, x, 4, 0]),
      "VEC3",
      { min: [x - 4, -4, 0], max: [x + 4, 4, 0] },
    ),
  };
  if (options.normals ?? true) {
    attributes.NORMAL = add(
      Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      "VEC3",
    );
  }
  if (options.texture) {
    attributes.TEXCOORD_0 = add(
      Float32Array.from([0, 0, 1, 0, 0.5, 1]),
      "VEC2",
    );
  }
  if (options.colors) {
    attributes.COLOR_0 = add(
      Float32Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      "VEC3",
    );
  }
  if (options.skinned) {
    attributes.JOINTS_0 = add(new Uint16Array(12), "VEC4");
    attributes.WEIGHTS_0 = add(
      Float32Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
      "VEC4",
    );
  }
  const { morph, clip, twice } = options;
  const primitive = {
    attributes,
    indices: add(Uint16Array.from([0, 1, 2]), "SCALAR"),
    material: 0,
    ...(morph && {
      targets: [
        {
          POSITION: add(
            Float32Array.from(
              [1, 0, 0, 1, 0, 0, 1, 0, 0].map((v) => v * morph.offset),
            ),
            "VEC3",
            { min: [morph.offset, 0, 0], max: [morph.offset, 0, 0] },
          ),
        },
      ],
    }),
  };

  const mesh = {
    primitives: [primitive],
    ...(morph && { weights: [morph.weight] }),
  };
  const animation = clip && {
    name: "clip",
    channels: [{ sampler: 0, target: { node: 0, path: "weights" } }],
    samplers: [
      {
        input: add(Float32Array.from([0, 1]), "SCALAR", { min: [0], max: [1] }),
        output: add(Float32Array.from([clip.weight, clip.weight]), "SCALAR"),
      },
    ],
  };

  const material = options.material ?? {
    pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1], metallicFactor: 0 },
  };
  const buffer = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const nodes = [
    { mesh: 0, ...(options.skinned && { skin: 0 }) },
    ...(options.skinned ? [{ name: "joint" }] : []),
    ...(twice
      ? [{ mesh: 1, ...(Array.isArray(twice) && { translation: twice }) }]
      : []),
  ];
  return JSON.stringify({
    asset: { version: "2.0" },
    extensionsUsed: Object.keys(
      (material as { extensions?: object }).extensions ?? {},
    ),
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    // Another mesh for the second node: the loader makes a mesh a skin uses
    // skinned in every node.
    meshes: twice ? [mesh, mesh] : [mesh],
    ...(options.skinned && { skins: [{ joints: [1] }] }),
    ...(animation && { animations: [animation] }),
    materials: [material],
    ...(options.texture && {
      images: [{ uri: whitePixels() }],
      textures: [{ source: 0 }],
    }),
    buffers: [{ byteLength, uri: dataUri(buffer) }],
    bufferViews,
    accessors,
  });
}
