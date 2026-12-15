import {
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  type InterleavedBufferAttribute,
  type Mesh,
  type Object3D,
} from "three";

/**
 * Maps each vertex's feature index (`_batchid`) to its global batch id, 0
 * where the index has none. Read through the attribute rather than its
 * array: a b3dm `_BATCHID` of 1-byte components is padded to a 4-byte
 * stride, which three loads as an interleaved attribute.
 */
export function vertexGlobalBatchIds(
  featureIndices: BufferAttribute | InterleavedBufferAttribute,
  globalBatchIds: ArrayLike<number>,
): Float32Array {
  const ids = new Float32Array(featureIndices.count);
  for (let i = 0; i < ids.length; i++) {
    ids[i] = globalBatchIds[featureIndices.getX(i)] ?? 0;
  }
  return ids;
}

/** `featureId.texture` of `EXT_mesh_features`. */
export type FeatureIdTextureInfo = {
  index: number;
  texCoord?: number;
  channels?: number[];
};

type FeatureIdSet = {
  label?: string;
  featureCount?: number;
  nullFeatureId?: number;
  attribute?: number;
  texture?: FeatureIdTextureInfo;
  propertyTable?: number;
};

/** How a glTF with `EXT_mesh_features` / `EXT_instance_features` maps feature IDs. */
export type GltfFeatureIds = {
  /** The property table the batch IDs index. */
  propertyTable: number | undefined;
  /**
   * The labels of the `EXT_mesh_features` sets the source exposes
   * (`featureIdLabels`), the one giving the batch IDs first. Without them,
   * each primitive reads its first set.
   */
  labels?: readonly string[];
  /**
   * The property table of each of `labels`, {@link NO_TABLE} for none: a
   * primitive's set of the label that indexes another table is not that set.
   */
  tables?: readonly number[];
};

/** A `tables` entry for a set without a property table. */
export const NO_TABLE = 0xffffffff;

/** The feature ID mapping of glTF content, from its internal material. */
export function gltfFeatureIdsOf(
  internal:
    | {
        gltfFeatureIds: boolean;
        gltfPropertyTable?: number;
        gltfFeatureIdLabels?: string[];
        gltfFeatureIdTables?: Uint32Array | number[];
      }
    | undefined,
): GltfFeatureIds | undefined {
  return internal?.gltfFeatureIds
    ? {
        propertyTable: internal.gltfPropertyTable,
        labels: internal.gltfFeatureIdLabels,
        tables: internal.gltfFeatureIdTables
          ? Array.from(internal.gltfFeatureIdTables)
          : undefined,
      }
    : undefined;
}

/**
 * The `EXT_mesh_features` set of the primitive named `label`: its `label`,
 * or `featureId_N` with `N` its index, as CesiumJS names it. With `table`,
 * only a set indexing that property table ({@link NO_TABLE} for none).
 */
function labeledFeatureIdSet(
  object: Object3D,
  label: string,
  table: number | undefined,
): FeatureIdSet | undefined {
  const extensions = object.userData.gltfExtensions as
    Record<string, { featureIds?: FeatureIdSet[] } | undefined> | undefined;
  return extensions?.EXT_mesh_features?.featureIds?.find(
    (set, index) =>
      (set.label ?? `featureId_${index}`) === label &&
      (table === undefined || (set.propertyTable ?? NO_TABLE) === table),
  );
}

/** The first feature ID set of a glTF extension `GLTFLoader` kept on `object`. */
function firstFeatureIdSet(
  object: Object3D,
  extension: "EXT_instance_features" | "EXT_mesh_features",
): FeatureIdSet | undefined {
  const extensions = object.userData.gltfExtensions as
    Record<string, { featureIds?: FeatureIdSet[] } | undefined> | undefined;
  return extensions?.[extension]?.featureIds?.[0];
}

/**
 * The first feature ID set of the node's `EXT_instance_features`. A node
 * with several primitives is a group of instanced meshes, which holds the
 * node's extensions.
 */
function instanceFeatureIdSet(mesh: InstancedMesh): FeatureIdSet | undefined {
  const parent = mesh.parent;
  return (
    firstFeatureIdSet(mesh, "EXT_instance_features") ??
    (parent instanceof Group
      ? firstFeatureIdSet(parent, "EXT_instance_features")
      : undefined)
  );
}

type FeatureIdTextureSet = FeatureIdSet & { texture: FeatureIdTextureInfo };

function readsTexture(
  set: FeatureIdSet | undefined,
): set is FeatureIdTextureSet {
  return set?.texture !== undefined;
}

/**
 * The feature ID set of a mesh giving its batch IDs (see
 * {@link featureIndexAttribute}) when it reads the IDs from a texture.
 */
export function featureIdTextureSet(
  mesh: Mesh,
  gltfFeatureIds: GltfFeatureIds,
): FeatureIdTextureSet | undefined {
  const { labels } = gltfFeatureIds;
  if (labels) {
    const set =
      labels[0] === undefined
        ? undefined
        : labeledFeatureIdSet(mesh, labels[0], gltfFeatureIds.tables?.[0]);
    return readsTexture(set) ? set : undefined;
  }
  if (mesh instanceof InstancedMesh && instanceFeatureIdSet(mesh)) {
    return undefined;
  }
  const set = firstFeatureIdSet(mesh, "EXT_mesh_features");
  return readsTexture(set) && set.propertyTable === gltfFeatureIds.propertyTable
    ? set
    : undefined;
}

export function vertexCount(geometry: BufferGeometry): number {
  const { attributes } = geometry;
  return "position" in attributes ? attributes.position.count : 0;
}

/**
 * The per-vertex or per-instance feature index of a glTF mesh. B3DM content
 * names it `_BATCHID`. A glTF with `gltfFeatureIds` names it with the set of
 * its first label, else with the first feature ID set, as CesiumJS reads by
 * default: that of the node's `EXT_instance_features` for an instanced mesh,
 * else of the primitive's `EXT_mesh_features`. `GLTFLoader` keeps unknown
 * extensions in `userData.gltfExtensions`. `undefined` when the mesh has
 * none, reads them from a texture, or from a set of another property table.
 */
export function featureIndexAttribute(
  mesh: Mesh,
  gltfFeatureIds: GltfFeatureIds | undefined,
): BufferAttribute | InterleavedBufferAttribute | undefined {
  const attrs = mesh.geometry.attributes;
  if (!gltfFeatureIds) {
    return attrs._batchid ?? attrs._feature_id_0;
  }
  const { labels } = gltfFeatureIds;
  if (labels) {
    return labels[0] === undefined
      ? undefined
      : vertexIds(
          mesh,
          labeledFeatureIdSet(mesh, labels[0], gltfFeatureIds.tables?.[0]),
        );
  }
  const instanceSet =
    mesh instanceof InstancedMesh ? instanceFeatureIdSet(mesh) : undefined;
  const set = instanceSet ?? firstFeatureIdSet(mesh, "EXT_mesh_features");
  if (set?.propertyTable !== gltfFeatureIds.propertyTable) return undefined;
  return instanceSet
    ? instanceIds(mesh as InstancedMesh, instanceSet)
    : vertexIds(mesh, set);
}

/**
 * The feature IDs `set` gives the vertices of `mesh`; `undefined` without a
 * set or for a set read from a texture. `GLTFLoader` lowercases the names of
 * vertex attributes.
 */
function vertexIds(
  mesh: Mesh,
  set: FeatureIdSet | undefined,
): BufferAttribute | InterleavedBufferAttribute | undefined {
  if (!set || set.texture !== undefined) return undefined;
  if (set.attribute !== undefined) {
    return mesh.geometry.attributes[`_feature_id_${set.attribute}`];
  }
  // Implicit IDs are the vertex index.
  return new BufferAttribute(indices(vertexCount(mesh.geometry)), 1);
}

/** The feature IDs `set` gives the instances of `mesh`. */
function instanceIds(
  mesh: InstancedMesh,
  set: FeatureIdSet,
): BufferAttribute | InterleavedBufferAttribute | undefined {
  if (set.attribute !== undefined) {
    return mesh.geometry.attributes[`_FEATURE_ID_${set.attribute}`];
  }
  // Implicit IDs are the instance index.
  return new InstancedBufferAttribute(indices(mesh.count), 1);
}

function indices(count: number): Float32Array {
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) values[i] = i;
  return values;
}

/** A vertex ID for a set the vertex's primitive lacks. */
export const NO_FEATURE_ID = 0xffffffff;

/**
 * The IDs each of several `labels` gives the vertices of `mesh`, at
 * `ids[i * labels.length + label]` ({@link NO_FEATURE_ID} for a set the
 * mesh lacks), for the engine to relate the sets. A vertex whose IDs repeat
 * the previous vertex's is left out: the vertices of a feature mostly come
 * together, and a repeat relates nothing new. `undefined` with fewer than
 * two labels, or when the mesh lacks the first, which gives the features.
 */
export function vertexFeatureIds(
  mesh: Mesh,
  gltfFeatureIds: GltfFeatureIds | undefined,
): Uint32Array | undefined {
  const labels = gltfFeatureIds?.labels;
  if (!labels || labels.length < 2) return undefined;
  const tables = gltfFeatureIds?.tables;
  const sets = labels.map((label, i) =>
    vertexIds(mesh, labeledFeatureIdSet(mesh, label, tables?.[i])),
  );
  if (!sets[0]) return undefined;
  const count = vertexCount(mesh.geometry);
  const stride = sets.length;
  const readers = sets.map(idReader);
  const ids = new Uint32Array(count * stride);
  let length = 0;
  for (let vertex = 0; vertex < count; vertex++) {
    let repeat = length > 0;
    for (let set = 0; set < stride; set++) {
      const id = readers[set](vertex);
      if (repeat && ids[length - stride + set] !== id) repeat = false;
      ids[length + set] = id;
    }
    if (!repeat) length += stride;
  }
  return ids.slice(0, length);
}

/**
 * Reads a vertex's ID: straight from the array of a plain one-component
 * attribute, else through `getX` (interleaved or normalized storage).
 */
function idReader(
  attribute: BufferAttribute | InterleavedBufferAttribute | undefined,
): (vertex: number) => number {
  if (!attribute) return () => NO_FEATURE_ID;
  if (
    attribute instanceof BufferAttribute &&
    attribute.itemSize === 1 &&
    !attribute.normalized
  ) {
    const array = attribute.array;
    return (vertex) => array[vertex];
  }
  return (vertex) => attribute.getX(vertex);
}

/**
 * A geometry sharing the attributes of `source`, so attributes set on it do
 * not reach the other meshes of `source`.
 */
export function shareAttributes(source: BufferGeometry): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.name = source.name;
  geometry.setIndex(source.index);
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  geometry.morphAttributes = { ...source.morphAttributes };
  geometry.morphTargetsRelative = source.morphTargetsRelative;
  for (const { start, count, materialIndex } of source.groups) {
    geometry.addGroup(start, count, materialIndex);
  }
  geometry.boundingBox = source.boundingBox?.clone() ?? null;
  geometry.boundingSphere = source.boundingSphere?.clone() ?? null;
  geometry.setDrawRange(source.drawRange.start, source.drawRange.count);
  geometry.userData = { ...source.userData };
  return geometry;
}
