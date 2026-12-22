/* eslint-disable @typescript-eslint/no-explicit-any -- glTF JSON is read untyped, field by field as the spec defines it */
import { resolveEntity, type MetadataSchema } from "./metadata.js";

type Json = Record<string, any>;

/** A parsed glTF: its JSON and the bytes of each buffer it could load. */
export type GltfDocument = {
  json: Json;
  buffers: (Uint8Array | undefined)[];
};

const GLB_JSON = 0x4e4f534a;
const GLB_BIN = 0x004e4942;

const isGlb = (bytes: Uint8Array) =>
  bytes.length >= 12 &&
  bytes[0] === 0x67 &&
  bytes[1] === 0x6c &&
  bytes[2] === 0x54 &&
  bytes[3] === 0x46;

async function fetchBytes(
  uri: string,
  base: string,
  fetchImpl: typeof fetch,
): Promise<Uint8Array | undefined> {
  try {
    const res = await fetchImpl(new URL(uri, base));
    if (!res.ok) return undefined;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return undefined;
  }
}

/**
 * Parses a GLB or a JSON glTF, loading external and `data:` buffers relative
 * to `url`. A buffer that fails to load is left `undefined`.
 */
export async function loadGltf(
  bytes: Uint8Array,
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GltfDocument> {
  let json: Json;
  let bin: Uint8Array | undefined;
  if (isGlb(bytes)) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let o = 12;
    json = {};
    while (o + 8 <= bytes.length) {
      const length = dv.getUint32(o, true);
      const type = dv.getUint32(o + 4, true);
      const chunk = bytes.subarray(o + 8, o + 8 + length);
      if (type === GLB_JSON) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === GLB_BIN && !bin) bin = chunk;
      o += 8 + length;
    }
  } else {
    json = JSON.parse(new TextDecoder().decode(bytes));
  }
  const buffers: (Uint8Array | undefined)[] = [];
  for (const [i, b] of ((json.buffers ?? []) as Json[]).entries()) {
    buffers.push(
      b.uri === undefined
        ? i === 0
          ? bin
          : undefined
        : await fetchBytes(b.uri, url, fetchImpl),
    );
  }
  return { json, buffers };
}

/**
 * The bytes of a buffer view, or `undefined` when its buffer did not load or
 * it is compressed (`EXT_meshopt_compression`), which this decoder does not
 * undo.
 */
export function bufferViewBytes(
  doc: GltfDocument,
  index: number,
): Uint8Array | undefined {
  const bv = doc.json.bufferViews?.[index];
  if (!bv || bv.extensions?.EXT_meshopt_compression) return undefined;
  const buf = doc.buffers[bv.buffer];
  if (!buf) return undefined;
  const start = bv.byteOffset ?? 0;
  return buf.subarray(start, start + bv.byteLength);
}

const COMPONENT: Record<string, [number, (dv: DataView, o: number) => number]> =
  {
    INT8: [1, (dv, o) => dv.getInt8(o)],
    UINT8: [1, (dv, o) => dv.getUint8(o)],
    INT16: [2, (dv, o) => dv.getInt16(o, true)],
    UINT16: [2, (dv, o) => dv.getUint16(o, true)],
    INT32: [4, (dv, o) => dv.getInt32(o, true)],
    UINT32: [4, (dv, o) => dv.getUint32(o, true)],
    INT64: [8, (dv, o) => Number(dv.getBigInt64(o, true))],
    UINT64: [8, (dv, o) => Number(dv.getBigUint64(o, true))],
    FLOAT32: [4, (dv, o) => dv.getFloat32(o, true)],
    FLOAT64: [8, (dv, o) => dv.getFloat64(o, true)],
  };
const COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

const view = (b: Uint8Array) =>
  new DataView(b.buffer, b.byteOffset, b.byteLength);

/** Reads offset `i` of an offsets buffer (`UINT8` .. `UINT64`, default `UINT32`). */
function readOffset(b: Uint8Array, type = "UINT32", i: number): number {
  const [size, get] = COMPONENT[type];
  return get(view(b), i * size);
}

type ClassProperty = {
  type: string;
  componentType?: string;
  enumType?: string;
  array?: boolean;
  count?: number;
  [k: string]: unknown;
};

/**
 * Decodes one property of a property table into its raw (untransformed)
 * value per row, or `undefined` when a buffer view is unavailable. Strings
 * are UTF-8, booleans bit-packed, enums mapped to their names, and matrices
 * flat in column-major order. Arrays follow `count` (fixed length) or
 * `arrayOffsets` (variable length, element indices).
 */
export function decodeTableProperty(
  doc: GltfDocument,
  schema: Json,
  def: ClassProperty,
  prop: Json,
  rows: number,
): unknown[] | undefined {
  const values = bufferViewBytes(doc, prop.values);
  if (!values) return undefined;
  const arrayOffsets =
    prop.arrayOffsets !== undefined
      ? bufferViewBytes(doc, prop.arrayOffsets)
      : undefined;
  const stringOffsets =
    prop.stringOffsets !== undefined
      ? bufferViewBytes(doc, prop.stringOffsets)
      : undefined;
  if (prop.arrayOffsets !== undefined && !arrayOffsets) return undefined;
  if (prop.stringOffsets !== undefined && !stringOffsets) return undefined;
  const enumDef =
    def.type === "ENUM" ? schema.enums?.[def.enumType as string] : undefined;
  const componentType =
    def.type === "ENUM"
      ? (enumDef?.valueType ?? "UINT16")
      : (def.componentType ?? "UINT8");
  const n = COMPONENTS[def.type] ?? 1;
  const dv = view(values);
  const decoder = new TextDecoder();
  // The element at index `e` of the whole property array.
  const element = (e: number): unknown => {
    if (def.type === "STRING") {
      if (!stringOffsets) return undefined;
      const s = readOffset(stringOffsets, prop.stringOffsetType, e);
      const t = readOffset(stringOffsets, prop.stringOffsetType, e + 1);
      return decoder.decode(values.subarray(s, t));
    }
    if (def.type === "BOOLEAN") return ((values[e >> 3] >> (e & 7)) & 1) === 1;
    const [size, get] = COMPONENT[componentType];
    const comps: number[] = [];
    for (let c = 0; c < n; c++) comps.push(get(dv, (e * n + c) * size));
    if (enumDef) {
      const v = comps[0];
      return (
        (enumDef.values as { name: string; value: number }[]).find(
          (x) => x.value === v,
        )?.name ?? v
      );
    }
    return n === 1 ? comps[0] : comps;
  };
  const out: unknown[] = [];
  for (let r = 0; r < rows; r++) {
    if (!def.array) {
      out.push(element(r));
      continue;
    }
    const [start, end] = arrayOffsets
      ? [
          readOffset(arrayOffsets, prop.arrayOffsetType, r),
          readOffset(arrayOffsets, prop.arrayOffsetType, r + 1),
        ]
      : [r * (def.count ?? 0), (r + 1) * (def.count ?? 0)];
    const arr: unknown[] = [];
    for (let e = start; e < end; e++) arr.push(element(e));
    out.push(arr);
  }
  return out;
}

/** One `EXT_structural_metadata` property table, decoded and resolved. */
export type DecodedPropertyTable = {
  index: number;
  class: string;
  count: number;
  /** Resolved rows (noData, default, normalized, scale, offset applied). */
  rows: Record<string, unknown>[];
  /** Properties whose buffers could not be read (compressed or missing). */
  undecoded: string[];
};

/**
 * Decodes every property table of a glTF's `EXT_structural_metadata`, with
 * its own `schema` (or `fallbackSchema`, e.g. the tileset's, when it has
 * none or only a `schemaUri` that was not loaded). A table's `offset` and
 * `scale` override the class's.
 */
export function decodePropertyTables(
  doc: GltfDocument,
  fallbackSchema?: Json,
): DecodedPropertyTable[] {
  const ext = doc.json.extensions?.EXT_structural_metadata;
  const schema: Json | undefined = ext?.schema ?? fallbackSchema;
  if (!ext || !schema) return [];
  return ((ext.propertyTables ?? []) as Json[]).map((table, index) => {
    const cls: Json = schema.classes?.[table.class] ?? {};
    const classProps: Record<string, ClassProperty> = cls.properties ?? {};
    const raw: Record<string, unknown[]> = {};
    const undecoded: string[] = [];
    const tableSchemaProps: Record<string, Json> = {};
    for (const [name, def] of Object.entries(classProps)) {
      const prop = table.properties?.[name];
      const overrides: Json = {};
      if (prop?.offset !== undefined) overrides.offset = prop.offset;
      if (prop?.scale !== undefined) overrides.scale = prop.scale;
      tableSchemaProps[name] = { ...def, ...overrides };
      if (!prop) continue;
      const v = decodeTableProperty(doc, schema, def, prop, table.count);
      if (v) raw[name] = v;
      else undecoded.push(name);
    }
    const tableSchema: MetadataSchema = {
      classes: { [table.class]: { properties: tableSchemaProps } },
    };
    const rows: Record<string, unknown>[] = [];
    for (let r = 0; r < table.count; r++) {
      const properties: Record<string, unknown> = {};
      for (const [name, vals] of Object.entries(raw))
        properties[name] = vals[r];
      rows.push(
        resolveEntity(tableSchema, { class: table.class, properties })
          .properties,
      );
    }
    return { index, class: table.class, count: table.count, rows, undecoded };
  });
}

/** Bytes and reader of each glTF accessor `componentType`. */
const ACCESSOR_COMPONENT: Record<
  number,
  [number, (dv: DataView, o: number) => number]
> = {
  5120: [1, (dv, o) => dv.getInt8(o)],
  5121: [1, (dv, o) => dv.getUint8(o)],
  5122: [2, (dv, o) => dv.getInt16(o, true)],
  5123: [2, (dv, o) => dv.getUint16(o, true)],
  5125: [4, (dv, o) => dv.getUint32(o, true)],
  5126: [4, (dv, o) => dv.getFloat32(o, true)],
};

/**
 * The values of a `SCALAR` accessor, or `undefined` when it has no buffer
 * view (Draco), is sparse, or its buffer view is not available.
 */
export function accessorScalars(
  doc: GltfDocument,
  index: number,
): number[] | undefined {
  const accessor: Json | undefined = doc.json.accessors?.[index];
  if (!accessor || accessor.bufferView === undefined || accessor.sparse) {
    return undefined;
  }
  const bytes = bufferViewBytes(doc, accessor.bufferView);
  const component = ACCESSOR_COMPONENT[accessor.componentType];
  if (!bytes || !component) return undefined;
  const [size, get] = component;
  const stride = doc.json.bufferViews[accessor.bufferView].byteStride ?? size;
  const dv = view(bytes);
  const offset = accessor.byteOffset ?? 0;
  return Array.from({ length: accessor.count }, (_, i) =>
    get(dv, offset + i * stride),
  );
}

/**
 * What a feature of a glTF reads under a source's `featureIdLabels`: one
 * object per distinct combination of IDs that a vertex carries, holding for
 * each named set of its primitive (by `label`, else `featureId_N` for the
 * `N`th, of the table its first declaration indexes) the row of that set's
 * property table, without a set whose ID is its `nullFeatureId` or past its
 * table. Sets read from a texture join no other,
 * and a primitive whose IDs cannot be read lands in `undecoded`.
 */
export function labeledFeatureRows(
  doc: GltfDocument,
  tables: DecodedPropertyTable[],
  labels: string[] | "all",
): { rows: Record<string, unknown>[]; undecoded: string[] } {
  const rows = new Map<string, Record<string, unknown>>();
  const undecoded: string[] = [];
  const named = (label: string) => labels === "all" || labels.includes(label);
  const labeled = (p: Json): Json[] =>
    ((p.extensions?.EXT_mesh_features?.featureIds ?? []) as Json[]).map(
      (set, n): Json => ({ ...set, label: set.label ?? `featureId_${n}` }),
    );
  const primitives = ((doc.json.meshes ?? []) as Json[]).map(
    (mesh) => (mesh.primitives ?? []) as Json[],
  );
  // A label's first declaration gives its table; one of another table is
  // not that set.
  const firstTable = new Map<string, number | undefined>();
  for (const p of primitives.flat()) {
    for (const set of labeled(p)) {
      if (!firstTable.has(set.label))
        firstTable.set(set.label, set.propertyTable);
    }
  }
  primitives.forEach((prims, m) => {
    prims.forEach((p, i) => {
      const sets = labeled(p).filter(
        (set) =>
          named(set.label) && set.propertyTable === firstTable.get(set.label),
      );
      const combined = sets.length > 1;
      const idsOf = (set: Json): number[] | undefined => {
        if (set.texture !== undefined) return undefined;
        if (set.attribute === undefined) {
          const count = doc.json.accessors?.[p.attributes?.POSITION]?.count;
          return Array.from({ length: count ?? 0 }, (_, v) => v);
        }
        const accessor = p.attributes?.[`_FEATURE_ID_${set.attribute}`];
        return accessor === undefined
          ? undefined
          : accessorScalars(doc, accessor);
      };
      const columns: { set: Json; ids: number[] }[] = [];
      for (const set of sets) {
        if (combined && set.texture !== undefined) continue;
        const ids = idsOf(set);
        if (!ids) {
          undecoded.push(`meshes[${m}].primitives[${i}]`);
          return;
        }
        columns.push({ set, ids });
      }
      if (!columns.length) return;
      const count = Math.min(...columns.map((c) => c.ids.length));
      for (let v = 0; v < count; v++) {
        const row: Record<string, unknown> = {};
        for (const { set, ids } of columns) {
          const id = ids[v];
          if (id === set.nullFeatureId) continue;
          const value = tables.find((t) => t.index === set.propertyTable)?.rows[
            id
          ];
          if (value !== undefined) row[set.label] = value;
        }
        rows.set(JSON.stringify(row), row);
      }
    });
  });
  return { rows: [...rows.values()], undecoded };
}

/**
 * The labels of the `EXT_mesh_features` sets the glTF declares, each once,
 * in declaration order: a set's `label`, or `featureId_N` for the `N`th set
 * of a primitive without one, as CesiumJS names it.
 */
export function declaredFeatureIdLabels(doc: GltfDocument): string[] {
  const labels: string[] = [];
  for (const mesh of (doc.json.meshes ?? []) as Json[]) {
    for (const p of (mesh.primitives ?? []) as Json[]) {
      const sets = (p.extensions?.EXT_mesh_features?.featureIds ??
        []) as Json[];
      sets.forEach((set, n) => {
        const label: string = set.label ?? `featureId_${n}`;
        if (!labels.includes(label)) labels.push(label);
      });
    }
  }
  return labels;
}

/** One feature ID set of `EXT_mesh_features` or `EXT_instance_features`. */
export type FeatureIdSetInfo = {
  extension: "EXT_mesh_features" | "EXT_instance_features";
  kind: "attribute" | "texture" | "implicit";
  label?: string;
  featureCount: number;
  nullFeatureId?: number;
  propertyTable?: number;
  texture?: { index: number; texCoord: number; channels: number[] };
};

/** Every feature ID set on the glTF's primitives and nodes. */
export function listFeatureIdSets(doc: GltfDocument): FeatureIdSetInfo[] {
  const out: FeatureIdSetInfo[] = [];
  const add = (
    extension: FeatureIdSetInfo["extension"],
    sets: Json[] | undefined,
  ) => {
    for (const s of sets ?? []) {
      out.push({
        extension,
        kind:
          s.texture !== undefined
            ? "texture"
            : s.attribute !== undefined
              ? "attribute"
              : "implicit",
        label: s.label,
        featureCount: s.featureCount,
        nullFeatureId: s.nullFeatureId,
        propertyTable: s.propertyTable,
        texture: s.texture && {
          index: s.texture.index,
          texCoord: s.texture.texCoord ?? 0,
          channels: s.texture.channels ?? [0],
        },
      });
    }
  };
  for (const mesh of (doc.json.meshes ?? []) as Json[]) {
    for (const p of (mesh.primitives ?? []) as Json[]) {
      add("EXT_mesh_features", p.extensions?.EXT_mesh_features?.featureIds);
    }
  }
  for (const node of (doc.json.nodes ?? []) as Json[]) {
    add(
      "EXT_instance_features",
      node.extensions?.EXT_instance_features?.featureIds,
    );
  }
  return out;
}

/**
 * Feature IDs of a texture's texels: the listed channels, least
 * significant first, as the extension defines.
 */
export function featureIdsOfTexels(
  rgba: Uint8Array,
  channels: number[],
  nullFeatureId?: number,
): Set<number> {
  const ids = new Set<number>();
  for (let i = 0; i < rgba.length; i += 4) {
    let id = 0;
    for (let c = 0; c < channels.length; c++) {
      id += rgba[i + channels[c]] * 2 ** (8 * c);
    }
    if (id !== nullFeatureId) ids.add(id);
  }
  return ids;
}

/**
 * The distinct feature IDs present in a texture feature ID set's image
 * (anywhere in the image, regardless of the texture coordinates used), or
 * `undefined` when the image cannot be loaded or decoded. Needs `sharp`.
 */
export async function textureFeatureIds(
  doc: GltfDocument,
  set: FeatureIdSetInfo,
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Set<number> | undefined> {
  if (!set.texture) return undefined;
  const texture = doc.json.textures?.[set.texture.index];
  const image = doc.json.images?.[texture?.source];
  if (!image) return undefined;
  const bytes =
    image.bufferView !== undefined
      ? bufferViewBytes(doc, image.bufferView)
      : image.uri !== undefined
        ? await fetchBytes(image.uri, url, fetchImpl)
        : undefined;
  if (!bytes) return undefined;
  try {
    const sharp = (await import("sharp")).default;
    const { data } = await sharp(bytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return featureIdsOfTexels(
      new Uint8Array(data),
      set.texture.channels,
      set.nullFeatureId,
    );
  } catch {
    return undefined;
  }
}
