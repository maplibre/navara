/* eslint-disable @typescript-eslint/no-explicit-any */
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
