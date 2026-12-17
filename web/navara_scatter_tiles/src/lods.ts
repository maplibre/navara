/**
 * `navara-scatter-tiles lods`: turns a detailed model, such as a tree, into one GLB that
 * holds its levels of detail as `MSFT_lod`. Node-only (reads and writes files).
 */
import {
  Document,
  Extension,
  type Accessor,
  type Material,
  type Node,
  type Primitive,
  type ReaderContext,
  type WriterContext,
  NodeIO,
} from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { MeshoptSimplifier } from "meshoptimizer";

import { pieces, thinComponents } from "./thin";

/** A primitive is foliage when its material is see-through or it is many
 * small separate pieces (leaves or needles as geometry). */
const FOLIAGE_PIECES = 200;
const FOLIAGE_PIECE_TRIANGLES = 64;

/** Writes `MSFT_lod` on the nodes it lists: the node is LOD0, `ids` the rest. */
class MsftLod extends Extension {
  static readonly EXTENSION_NAME = "MSFT_lod";
  readonly extensionName = "MSFT_lod";
  readonly levels = new Map<Node, Node[]>();

  read(_context: ReaderContext): this {
    return this;
  }

  write(context: WriterContext): this {
    for (const [node, lower] of this.levels) {
      const json =
        context.jsonDoc.json.nodes?.[context.nodeIndexMap.get(node) ?? -1];
      if (!json) continue;
      json.extensions = {
        ...json.extensions,
        MSFT_lod: { ids: lower.map((n) => context.nodeIndexMap.get(n)) },
      };
    }
    return this;
  }
}

export type LodOptions = {
  /** The model's root node; the scene's only root node when absent. Its
   * translation is dropped, so the model stands at the origin. */
  node?: string;
  /** Triangles of each level, finest first. */
  triangles: number[];
};

/** One primitive's geometry in model space, flattened to plain arrays. */
type Geometry = {
  material: Material | null;
  foliage: boolean;
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  indices: Uint32Array;
};

function floats(accessor: Accessor | null): Float32Array | null {
  if (!accessor) return null;
  const size = accessor.getElementSize();
  const out = new Float32Array(accessor.getCount() * size);
  const element: number[] = [];
  for (let i = 0; i < accessor.getCount(); i++) {
    accessor.getElement(i, element);
    out.set(element, i * size);
  }
  return out;
}

/** `m` (column-major) applied to points, or with `w = 0` to directions. */
function transform(array: Float32Array, m: number[], w: number) {
  for (let i = 0; i < array.length; i += 3) {
    const [x, y, z] = [array[i], array[i + 1], array[i + 2]];
    array[i] = m[0] * x + m[4] * y + m[8] * z + m[12] * w;
    array[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13] * w;
    array[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14] * w;
  }
  if (w === 0) {
    for (let i = 0; i < array.length; i += 3) {
      const l = Math.hypot(array[i], array[i + 1], array[i + 2]) || 1;
      array[i] /= l;
      array[i + 1] /= l;
      array[i + 2] /= l;
    }
  }
}

function multiply(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

/** Every primitive under `root`, in `root`'s space without its translation. */
function collect(root: Node): Geometry[] {
  const rootMatrix = root.getMatrix().slice();
  rootMatrix[12] = rootMatrix[13] = rootMatrix[14] = 0;
  const out: Geometry[] = [];
  const visit = (node: Node, parent: number[]) => {
    const matrix = multiply(
      parent,
      node === root
        ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
        : node.getMatrix(),
    );
    for (const prim of node.getMesh()?.listPrimitives() ?? []) {
      if (prim.getMode() !== 4) continue; // Triangles only.
      const positions = floats(prim.getAttribute("POSITION"));
      if (!positions) continue;
      const normals = floats(prim.getAttribute("NORMAL"));
      transform(positions, matrix, 1);
      if (normals) transform(normals, matrix, 0);
      const indexAccessor = prim.getIndices();
      const indices = indexAccessor
        ? Uint32Array.from(indexAccessor.getArray() ?? [])
        : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
      const material = prim.getMaterial();
      const { count } = pieces(indices, positions);
      out.push({
        material,
        foliage:
          (!!material && material.getAlphaMode() !== "OPAQUE") ||
          (count >= FOLIAGE_PIECES &&
            indices.length / 3 / count <= FOLIAGE_PIECE_TRIANGLES),
        positions,
        normals,
        uvs: floats(prim.getAttribute("TEXCOORD_0")),
        indices,
      });
    }
    for (const child of node.listChildren()) visit(child, matrix);
  };
  visit(root, rootMatrix);
  return out;
}

/**
 * `geometry` reduced to about `target` triangles. Branches and trunks are
 * simplified by edge collapse, small detached pieces dropped. Leaves keep
 * their outlines (each leaf is simplified inside only), then an even share of
 * them is kept, each grown around its center so the crown keeps its cover.
 */
function reduce(geometry: Geometry, target: number): Geometry {
  const { indices, positions } = geometry;
  const count = indices.length / 3;
  if (target >= count) return geometry;
  if (!geometry.foliage) {
    const [out] = MeshoptSimplifier.simplify(
      indices,
      positions,
      3,
      target * 3,
      1,
      ["Prune"],
    );
    return { ...geometry, indices: out };
  }
  // Each leaf as simple as its outline allows: more leaves fit the budget.
  const [inner] = MeshoptSimplifier.simplify(
    indices,
    positions,
    3,
    target * 3,
    0.01,
    ["LockBorder"],
  );
  // Thinning grows the kept leaves: on a copy, the next level starts afresh.
  const grown = positions.slice();
  return {
    ...geometry,
    positions: grown,
    indices: thinComponents(inner, grown, target),
  };
}

/** The vertices `geometry` uses, packed, with its indices renumbered. */
function compact(geometry: Geometry) {
  const { indices } = geometry;
  const remap = new Map<number, number>();
  const order: number[] = [];
  const packed = indices.map((i) => {
    let j = remap.get(i);
    if (j === undefined) {
      j = order.length;
      remap.set(i, j);
      order.push(i);
    }
    return j;
  });
  const pick = (array: Float32Array | null, size: number) =>
    array &&
    Float32Array.from(
      { length: order.length * size },
      (_, k) => array[order[Math.floor(k / size)] * size + (k % size)],
    );
  return {
    indices: packed,
    positions: pick(geometry.positions, 3) as Float32Array<ArrayBuffer>,
    normals: pick(geometry.normals, 3),
    uvs: pick(geometry.uvs, 2),
  };
}

export type LodReport = { level: number; triangles: number }[];

/**
 * Reads the model at `input`, writes `output` (a GLB) holding one node per
 * level of `options.triangles`, the first in the scene with `MSFT_lod` naming
 * the others. Blended materials become alpha-tested (`MASK`, cutoff 0.5).
 */
export async function buildLods(
  input: string,
  output: string,
  options: LodOptions,
): Promise<LodReport> {
  await MeshoptSimplifier.ready;
  const io = new NodeIO().registerExtensions([...ALL_EXTENSIONS, MsftLod]);
  const doc: Document = await io.read(input);
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const roots = scene.listChildren();
  const source = options.node
    ? root.listNodes().find((n) => n.getName() === options.node)
    : roots.length === 1
      ? roots[0]
      : undefined;
  if (!source) {
    const names = root
      .listNodes()
      .map((n) => n.getName())
      .join(", ");
    throw new Error(
      options.node
        ? `no node named "${options.node}" (nodes: ${names})`
        : `the scene has ${roots.length} root nodes: choose one with --node (nodes: ${names})`,
    );
  }
  const geometries = collect(source);
  const total = geometries.reduce((n, g) => n + g.indices.length / 3, 0);

  for (const material of root.listMaterials()) {
    if (material.getAlphaMode() === "BLEND") {
      material.setAlphaMode("MASK").setAlphaCutoff(0.5);
    }
  }
  // Specular, IOR, clearcoat and the like make a costlier material for no
  // visible change on bark and leaves: trees keep the core PBR material.
  for (const extension of root.listExtensionsUsed()) {
    if (extension.extensionName.startsWith("KHR_materials_"))
      extension.dispose();
  }
  const buffer = root.listBuffers()[0] ?? doc.createBuffer();
  const report: LodReport = [];
  const levels = options.triangles.map((target, level) => {
    const mesh = doc.createMesh(`LOD${level}`);
    let triangles = 0;
    for (const geometry of geometries) {
      const share = Math.ceil(((geometry.indices.length / 3) * target) / total);
      const reduced = compact(reduce(geometry, share));
      if (reduced.indices.length === 0) continue;
      triangles += reduced.indices.length / 3;
      const accessor = (
        array: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
        type: "VEC3" | "VEC2" | "SCALAR",
      ) => doc.createAccessor().setArray(array).setType(type).setBuffer(buffer);
      const prim: Primitive = doc
        .createPrimitive()
        .setMaterial(geometry.material)
        .setIndices(accessor(reduced.indices, "SCALAR"))
        .setAttribute("POSITION", accessor(reduced.positions, "VEC3"));
      if (reduced.normals)
        prim.setAttribute("NORMAL", accessor(reduced.normals, "VEC3"));
      if (reduced.uvs)
        prim.setAttribute("TEXCOORD_0", accessor(reduced.uvs, "VEC2"));
      mesh.addPrimitive(prim);
    }
    report.push({ level, triangles });
    return doc.createNode(`LOD${level}`).setMesh(mesh);
  });

  // Only the levels stay: the source's nodes and meshes go, then whatever
  // nothing refers to any more (`prune` would drop the levels past LOD0,
  // which no scene holds).
  for (const node of root.listNodes())
    if (!levels.includes(node)) node.dispose();
  const kept = new Set(levels.map((node) => node.getMesh()));
  for (const mesh of root.listMeshes()) {
    if (kept.has(mesh)) continue;
    for (const prim of mesh.listPrimitives()) prim.dispose();
    mesh.dispose();
  }
  for (const s of root.listScenes()) s.dispose();
  doc.createScene("model").addChild(levels[0]);
  for (const list of [
    root.listMeshes(),
    root.listAccessors(),
    root.listMaterials(),
    root.listTextures(),
  ]) {
    for (const property of list) {
      if (property.listParents().every((p) => p === root)) property.dispose();
    }
  }
  doc.createExtension(MsftLod).levels.set(levels[0], levels.slice(1));
  await io.write(output, doc);
  return report;
}
