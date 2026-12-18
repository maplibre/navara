/**
 * Levels of detail: turns a detailed model, such as a tree, into one GLB that
 * holds them as `MSFT_lod`. `navara-scatter-tiles lods` does so on files, and
 * a tileset build with `lods` on the models that hold none.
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
import {
  ALL_EXTENSIONS,
  KHRDracoMeshCompression,
} from "@gltf-transform/extensions";
import { createDecoderModule, type DecoderModule } from "draco3d";
import { MeshoptSimplifier } from "meshoptimizer";

import { boxAround, splitLeaves, thinComponents, type Box } from "./thin";

/** How far simplifying may move a surface, as a share of its size. Past this
 * a closed surface that cannot get as light as asked is crushed flat. */
const MAX_ERROR = 0.05;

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

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** One primitive's geometry in model space, flattened to plain arrays. */
type Geometry = {
  material: Material | null;
  foliage: boolean;
  positions: Float32Array;
  normals: Float32Array | null;
  /** Texture coordinates and vertex colors, by name. */
  others: Map<string, Attribute>;
  indices: Uint32Array<ArrayBuffer>;
};

type Attribute = { array: Float32Array; size: number };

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

/** The matrix that turns normals as `m` (column-major) turns surfaces: its
 * inverse transpose, up to a positive factor. */
function normalMatrix(m: number[]): number[] {
  const cofactor = (r: number, c: number) => {
    const at = (i: number, j: number) => m[((c + j) % 3) * 4 + ((r + i) % 3)];
    return at(1, 1) * at(2, 2) - at(2, 1) * at(1, 2);
  };
  const determinant =
    m[0] * cofactor(0, 0) + m[1] * cofactor(1, 0) + m[2] * cofactor(2, 0);
  const sign = determinant < 0 ? -1 : 1;
  const out = IDENTITY.slice();
  for (let c = 0; c < 3; c++)
    for (let r = 0; r < 3; r++) out[c * 4 + r] = sign * cofactor(r, c);
  return out;
}

/** Whether a mesh under `node` is drawn with axes that are not square to each
 * other, which a translation, rotation and scale cannot hold. */
function isSheared(node: Node, parent: number[]): boolean {
  const matrix = multiply(parent, node.getMatrix());
  const axes = [0, 4, 8].map((i) => matrix.slice(i, i + 3));
  const dot = (a: number[], b: number[]) =>
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const skew = (a: number[], b: number[]) =>
    Math.abs(dot(a, b)) > 1e-4 * Math.sqrt(dot(a, a) * dot(b, b));
  const [x, y, z] = axes;
  return (
    (!!node.getMesh() && (skew(x, y) || skew(y, z) || skew(z, x))) ||
    node.listChildren().some((child) => isSheared(child, matrix))
  );
}

/** The triangles of `prim` (a triangle list, strip or fan) as a list;
 * `undefined` for points and lines. */
function triangleList(
  prim: Primitive,
  vertices: number,
): Uint32Array<ArrayBuffer> | undefined {
  const array = prim.getIndices()?.getArray();
  const order = array
    ? Uint32Array.from(array)
    : Uint32Array.from({ length: vertices }, (_, i) => i);
  const mode = prim.getMode();
  if (mode === 4) return order;
  if (mode !== 5 && mode !== 6) return undefined;
  const out: number[] = [];
  for (let i = 0; i + 2 < order.length; i++) {
    // Every second triangle of a strip is wound the other way.
    const [a, b, c] =
      mode === 6 ? [0, i + 1, i + 2] : [i, i + 1 + (i % 2), i + 2 - (i % 2)];
    out.push(order[a], order[b], order[c]);
  }
  return Uint32Array.from(out);
}

function multiply(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

/** Texture coordinates and vertex colors of `prim`, as they are. */
function otherAttributes(prim: Primitive): Map<string, Attribute> {
  const out = new Map<string, Attribute>();
  for (const name of prim.listSemantics()) {
    const accessor = /^(TEXCOORD|COLOR)_/.test(name)
      ? prim.getAttribute(name)
      : null;
    const array = floats(accessor);
    if (accessor && array)
      out.set(name, { array, size: accessor.getElementSize() });
  }
  return out;
}

/** Every primitive under `root`, placed by `rootMatrix`, its leaves apart. */
function collect(root: Node, rootMatrix: number[]): Geometry[] {
  const out: Geometry[] = [];
  const visit = (node: Node, parent: number[]) => {
    const matrix = multiply(
      parent,
      node === root ? IDENTITY : node.getMatrix(),
    );
    for (const prim of node.getMesh()?.listPrimitives() ?? []) {
      const positions = floats(prim.getAttribute("POSITION"));
      const indices = positions && triangleList(prim, positions.length / 3);
      if (!positions || !indices) continue;
      const normals = floats(prim.getAttribute("NORMAL"));
      transform(positions, matrix, 1);
      if (normals) transform(normals, normalMatrix(matrix), 0);
      const material = prim.getMaterial();
      const others = otherAttributes(prim);
      const { leaves, surfaces } = splitLeaves(
        indices,
        positions,
        !!material && material.getAlphaMode() !== "OPAQUE",
      );
      const geometry = { material, positions, normals, others };
      if (surfaces.length > 0)
        out.push({ ...geometry, foliage: false, indices: surfaces });
      if (leaves.length > 0)
        out.push({ ...geometry, foliage: true, indices: leaves });
    }
    for (const child of node.listChildren()) visit(child, matrix);
  };
  visit(root, rootMatrix);
  return out;
}

/**
 * `geometry` reduced to about `target` triangles. Branches and trunks are
 * simplified by edge collapse, small detached pieces dropped; they stay
 * heavier than asked where they would lose their shape, and pieces stay where
 * dropping them would leave none. Leaves keep
 * their outlines (each leaf is simplified inside only), then an even share of
 * them is kept, each grown around its center so the crown keeps its cover.
 */
function reduce(geometry: Geometry, target: number, crown: Box): Geometry {
  const { indices, positions } = geometry;
  const count = indices.length / 3;
  if (target >= count) return geometry;
  if (!geometry.foliage) {
    const simplify = (flags: "Prune"[]) =>
      MeshoptSimplifier.simplify(
        indices,
        positions,
        3,
        target * 3,
        MAX_ERROR,
        flags,
      )[0];
    const pruned = simplify(["Prune"]);
    const out = pruned.length > 0 ? pruned : simplify([]);
    return { ...geometry, indices: Uint32Array.from(out) };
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
    indices: Uint32Array.from(thinComponents(inner, grown, target, crown)),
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
    others: new Map(
      [...geometry.others].map(([name, { array, size }]) => [
        name,
        { array: pick(array, size) as Float32Array<ArrayBuffer>, size },
      ]),
    ),
  };
}

export type LodReport = { level: number; triangles: number }[];

let dracoDecoder: Promise<DecoderModule> | undefined;

/** Reads Draco-compressed geometry into plain accessors; a document it read
 * goes through `dropDraco` before it is written, or writing needs an encoder. */
const createIo = async () =>
  new NodeIO()
    .registerExtensions([...ALL_EXTENSIONS, MsftLod])
    .registerDependencies({
      "draco3d.decoder": await (dracoDecoder ??= createDecoderModule()),
    });

/** Writes the geometry of `doc` uncompressed. */
function dropDraco(doc: Document) {
  for (const extension of doc.getRoot().listExtensionsUsed()) {
    if (extension.extensionName === KHRDracoMeshCompression.EXTENSION_NAME)
      extension.dispose();
  }
}

const trianglesOf = (geometries: Geometry[]) =>
  geometries.reduce((n, g) => n + g.indices.length / 3, 0);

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
  const io = await createIo();
  const doc: Document = await io.read(input);
  dropDraco(doc);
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
  const matrix: number[] = source.getMatrix().slice();
  matrix[12] = matrix[13] = matrix[14] = 0;
  const geometries = collect(source, matrix);
  simplifyMaterials(doc);
  const levels = makeLevels(doc, geometries, options.triangles);
  keepLevels(doc, levels);
  await io.write(output, doc);
  return levels.map(({ triangles }, level) => ({ level, triangles }));
}

/** Triangles of the levels `addModelLods` makes by default. The last is for
 * trees of a few pixels, which a tileset draws without an impostor. */
export const TILESET_LOD_TRIANGLES = [150_000, 30_000, 6_000, 1_000];

/**
 * The GLB `model` with levels of detail of about `triangles` triangles,
 * finest first, held as `MSFT_lod`, for a tileset built with `lods`. The
 * finest is the model as it is, unless it has more triangles than asked or is
 * sheared (a tileset's instances keep no shear); the coarser ones hold the
 * triangles of its whole scene. Materials stay as they
 * are. A model that already holds levels, or has no more triangles than the
 * coarsest would, is returned as it is.
 */
export async function addModelLods(
  model: Uint8Array,
  triangles: number[] = TILESET_LOD_TRIANGLES,
): Promise<Uint8Array> {
  checkTriangles(triangles);
  await MeshoptSimplifier.ready;
  const io = await createIo();
  const { json } = await io.binaryToJSON(model);
  if (json.nodes?.some((node) => node.extensions?.["MSFT_lod"])) return model;
  const doc = await io.readBinary(model);
  dropDraco(doc);
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const tops = scene?.listChildren() ?? [];
  const geometries = tops.flatMap((node) => collect(node, node.getMatrix()));
  const total = trianglesOf(geometries);
  if (total <= triangles[triangles.length - 1]) return model;
  const coarser = triangles.filter((n) => n < total);
  if (total > triangles[0] || tops.some((node) => isSheared(node, IDENTITY))) {
    const finest = Math.min(total, triangles[0]);
    keepLevels(
      doc,
      makeLevels(doc, geometries, [...new Set([finest, ...coarser])]),
    );
  } else {
    const levels = makeLevels(doc, geometries, coarser);
    const finest = doc.createNode("LOD0");
    for (const node of tops) finest.addChild(node);
    scene.addChild(finest);
    doc.createExtension(MsftLod).levels.set(
      finest,
      levels.map((level) => level.node),
    );
  }
  return io.writeBinary(doc);
}

/** Throws unless `triangles` are positive numbers, each less than the one
 * before. */
export function checkTriangles(triangles: unknown) {
  const valid =
    Array.isArray(triangles) &&
    triangles.length > 0 &&
    triangles.every(
      (n, i) =>
        Number.isFinite(n) && n > 0 && (i === 0 || n < triangles[i - 1]),
    );
  if (!valid)
    throw new Error(
      "the triangles of the levels of detail must be positive numbers, finest first",
    );
}

/** Blended materials of `doc` become alpha-tested, and its materials keep
 * only the core of glTF. */
function simplifyMaterials(doc: Document) {
  const root = doc.getRoot();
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
}

type Level = { node: Node; triangles: number };

/** Nodes of `doc`, in no scene, that draw `geometries` with about each number
 * of `targets` triangles. */
function makeLevels(
  doc: Document,
  geometries: Geometry[],
  targets: number[],
): Level[] {
  const total = trianglesOf(geometries);
  const crown = boxAround(geometries.filter((g) => g.foliage));
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  return targets.map((target) => {
    const mesh = doc.createMesh();
    let triangles = 0;
    for (const geometry of geometries) {
      const share = Math.ceil(((geometry.indices.length / 3) * target) / total);
      const reduced = compact(reduce(geometry, share, crown));
      if (reduced.indices.length === 0) continue;
      triangles += reduced.indices.length / 3;
      const accessor = (
        array: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
        type: "VEC4" | "VEC3" | "VEC2" | "SCALAR",
      ) => doc.createAccessor().setArray(array).setType(type).setBuffer(buffer);
      const prim: Primitive = doc
        .createPrimitive()
        .setMaterial(geometry.material)
        .setIndices(accessor(reduced.indices, "SCALAR"))
        .setAttribute("POSITION", accessor(reduced.positions, "VEC3"));
      if (reduced.normals)
        prim.setAttribute("NORMAL", accessor(reduced.normals, "VEC3"));
      for (const [name, { array, size }] of reduced.others)
        prim.setAttribute(
          name,
          accessor(array, size === 2 ? "VEC2" : size === 3 ? "VEC3" : "VEC4"),
        );
      mesh.addPrimitive(prim);
    }
    return { node: doc.createNode().setMesh(mesh), triangles };
  });
}

/** Makes `made` the levels of the only model of `doc`, finest first: the
 * source's nodes and meshes go, then whatever nothing refers to any more
 * (`prune` would drop the levels past LOD0, which no scene holds). */
function keepLevels(doc: Document, made: Level[]) {
  const root = doc.getRoot();
  const levels = made.map(({ node }, level) => {
    node.setName(`LOD${level}`).getMesh()?.setName(`LOD${level}`);
    return node;
  });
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
}
