import { parseGlb, type Glb, type GltfJson } from "./glb";
import {
  compose,
  decompose,
  multiply,
  transformPoint,
  type Mat4,
  type Quat,
  type Vec3,
} from "./math";

/** One mesh of a tree model, placed in model space. */
export type ModelPart = { mesh: number; t: Vec3; q: Quat; s: Vec3 };

/** A tree model ready to be instanced in tiles. */
export type TreeModel = {
  glb: Glb;
  parts: ModelPart[];
  /** Top of the model above its origin, in model units (meters). */
  height: number;
  /** Farthest horizontal reach from the origin, in model units. */
  radius: number;
};

const IDENTITY: Mat4 = compose([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);

function localMatrix(node: GltfJson): Mat4 {
  if (node.matrix) return node.matrix as Mat4;
  return compose(
    node.translation ?? [0, 0, 0],
    node.rotation ?? [0, 0, 0, 1],
    node.scale ?? [1, 1, 1],
  );
}

/**
 * Reads a tree model: a self-contained GLB (one embedded buffer, embedded
 * images), Y up, in meters, with its origin at the foot of the trunk. Its
 * meshes are flattened to parts, each with its world placement, because
 * `EXT_mesh_gpu_instancing` instances one node's mesh at a time.
 */
export function prepareTreeModel(bytes: Uint8Array): TreeModel {
  const glb = parseGlb(bytes);
  const { json } = glb;
  const buffers: GltfJson[] = json.buffers ?? [];
  if (buffers.length > 1 || buffers.some((b) => b.uri !== undefined)) {
    throw new Error("the model must keep its data in the GLB's own buffer");
  }
  if ((json.images ?? []).some((image: GltfJson) => image.uri !== undefined)) {
    throw new Error("the model must embed its images");
  }
  if (json.skins?.length) throw new Error("skinned models are not supported");
  if (json.extensions?.EXT_structural_metadata) {
    throw new Error("the model must not carry EXT_structural_metadata");
  }

  const parts: ModelPart[] = [];
  const corners: Vec3[] = [];
  const visit = (index: number, parent: Mat4) => {
    const node = json.nodes[index];
    const world = multiply(parent, localMatrix(node));
    if (node.mesh !== undefined) {
      parts.push({ mesh: node.mesh, ...decompose(world) });
      for (const primitive of json.meshes[node.mesh].primitives) {
        const accessor = json.accessors[primitive.attributes.POSITION];
        if (!accessor?.min || !accessor?.max) {
          throw new Error("POSITION accessors need min and max");
        }
        const [lo, hi] = [accessor.min, accessor.max];
        for (const x of [lo[0], hi[0]])
          for (const y of [lo[1], hi[1]])
            for (const z of [lo[2], hi[2]])
              corners.push(transformPoint(world, [x, y, z]));
      }
    }
    for (const child of node.children ?? []) visit(child, world);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  for (const root of scene?.nodes ?? []) visit(root, IDENTITY);
  if (parts.length === 0) throw new Error("the model has no mesh");

  return {
    glb,
    parts,
    height: Math.max(...corners.map((c) => c[1])),
    radius: Math.max(...corners.map((c) => Math.hypot(c[0], c[2]))),
  };
}
