/* eslint-disable @typescript-eslint/no-explicit-any */
// CesiumJS (@cesium/engine) as the reference implementation for the
// metadata oracles' `*.reference.test.ts`. Most of these APIs are private
// and untyped, hence the hand-written subset.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { Resource, ResourceCache } from "@cesium/engine";
import * as engine from "@cesium/engine";
import { vi } from "vitest";

type Json = Record<string, any>;

export type CesiumPropertyTable = {
  count: number;
  getPropertyIds(index?: number): string[];
  getProperty(index: number, id: string): unknown;
};
export type CesiumEntity = { getProperty(id: string): unknown };
type CesiumSchema = { classes: Record<string, unknown> };
type CesiumTilesetMetadata = {
  tileset?: CesiumEntity;
  groups: CesiumEntity[];
  groupIds: string[];
};

export const Cesium = engine as unknown as {
  B3dmParser: { parse(b: ArrayBuffer): Json };
  I3dmParser: { parse(b: ArrayBuffer): Json };
  PntsParser: { parse(b: ArrayBuffer): Json };
  Cesium3DTileFeatureTable: new (
    json: Json,
    binary?: Uint8Array,
  ) => {
    getGlobalProperty(semantic: string): unknown;
  };
  parseBatchTable(o: {
    count: number;
    batchTable: Json;
    binaryBody?: Uint8Array;
  }): { getPropertyTable(i: number): CesiumPropertyTable | undefined };
  parseStructuralMetadata(o: {
    extension: Json;
    schema: CesiumSchema;
    bufferViews: Record<number, Uint8Array>;
  }): {
    propertyTableCount: number;
    getPropertyTable(i: number): CesiumPropertyTable;
  };
  MetadataSchema: { fromJson(json: Json): CesiumSchema };
  Cesium3DTilesetMetadata: new (o: {
    metadataJson: Json;
    schema: CesiumSchema;
  }) => CesiumTilesetMetadata;
  TileMetadata: new (o: { tile: Json; class: unknown }) => CesiumEntity;
  findTileMetadata(
    tileset: { schema?: CesiumSchema },
    tileHeader: Json,
  ): CesiumEntity | undefined;
  findContentMetadata(
    tileset: { schema?: CesiumSchema },
    contentHeader: Json,
  ): CesiumEntity | undefined;
  findGroupMetadata(
    tileset: { metadataExtension?: CesiumTilesetMetadata },
    contentHeader: Json,
  ): CesiumEntity | undefined;
};

/**
 * A CesiumJS metadata value as plain JSON: `BigInt` (64-bit integers) to
 * `Number`, `Cartesian2/3/4` to `[x, y, z, w]` and `Matrix2/3/4` to their
 * column-major elements, the form the oracles return.
 */
export function plain(v: unknown): unknown {
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) return v.map(plain);
  const o = v as Json;
  const type: string | undefined = o?.constructor?.name;
  if (type?.startsWith("Cartesian")) {
    return ["x", "y", "z", "w"].filter((k) => k in o).map((k) => plain(o[k]));
  }
  if (type?.startsWith("Matrix")) {
    const out: number[] = [];
    for (let i = 0; i in o; i++) out.push(plain(o[i]) as number);
    return out;
  }
  return v;
}

/**
 * The properties of an entity or row that have a value. A missing value is
 * `undefined` in CesiumJS and `null` in the oracles (the batch table keeps
 * the JSON `null`s the spec allows; a `noData` value without a `default`
 * becomes `null`), so both compare as absent.
 */
export function present(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(([, v]) => v !== null && v !== undefined),
  );
}

/** Every class property of a CesiumJS entity or table row, as plain JSON. */
export function cesiumValues(
  ids: string[],
  get: (id: string) => unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const id of ids) out[id] = plain(get(id));
  return present(out);
}

/** The bytes of `b` as an `ArrayBuffer` of their own, as the parsers need. */
export const arrayBufferOf = (b: Uint8Array): ArrayBuffer =>
  b.slice().buffer as ArrayBuffer;

/** `fetch` over `file:` (404 when missing) and `data:` URLs. */
export const fileFetch = (async (input: string | URL) => {
  const url = new URL(String(input));
  if (url.protocol === "data:") return fetch(url);
  try {
    return new Response(new Uint8Array(readFileSync(url)));
  } catch {
    return new Response(null, { status: 404 });
  }
}) as typeof fetch;

const GltfJsonLoader = (engine as any).GltfJsonLoader;

const isArrayOfVectors = (p: Json) => p.array && /^(VEC|MAT)/.test(p.type);

/**
 * The schema in the form CesiumJS's binary property tables compare and
 * unpack: they hold a 64-bit value as a BigInt and an array of vectors or
 * matrices flat, and match `noData` with `===` per element, so a JSON
 * number sentinel never matches a 64-bit value and a nested one never
 * matches an array of vectors (the spec gives both in the property's own
 * shape). The same sentinels and defaults are passed as BigInts and flat.
 */
function binarySentinels(schema: Json): Json {
  const toBigInt = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(toBigInt) : BigInt(v as number);
  const classes: Json = {};
  for (const [id, cls] of Object.entries<Json>(schema.classes ?? {})) {
    const properties: Json = {};
    for (const [name, def] of Object.entries<Json>(cls.properties ?? {})) {
      const p = { ...def };
      if (p.noData !== undefined && /INT64$/.test(p.componentType)) {
        p.noData = toBigInt(p.noData);
      }
      if (isArrayOfVectors(p)) {
        if (p.noData !== undefined) p.noData = p.noData.flat();
        if (p.default !== undefined) p.default = p.default.flat();
      }
      properties[name] = p;
    }
    classes[id] = { ...cls, properties };
  }
  return { ...schema, classes };
}

/**
 * A row's value from CesiumJS. Unpacking vectors and matrices throws where
 * the spec gives a value: a `noData` hit without a `default` (missing) and
 * an empty variable-length array of vectors or matrices (`[]`).
 */
export function cesiumGet(table: CesiumPropertyTable, row: number, id: string) {
  try {
    return table.getProperty(row, id);
  } catch (e) {
    const message = (e as Error).message;
    if (message === "array is required, actual value was undefined") {
      return undefined;
    }
    if (message.startsWith("Expected array.length to be greater than")) {
      return [];
    }
    throw e;
  }
}

/**
 * CesiumJS's property tables of a glTF: GltfJsonLoader (GLB, data URIs,
 * defaults), buffer views copied out as GltfStructuralMetadataLoader does, then
 * parseStructuralMetadata. External buffers are read from `url`'s directory.
 * `sentinels: "spec"` passes the schema as the spec writes it instead of the
 * form `binarySentinels` gives.
 */
export async function cesiumPropertyTables(
  bytes: Uint8Array,
  url: string,
  { sentinels = "binary" }: { sentinels?: "binary" | "spec" } = {},
): Promise<{ classes: string[]; tables: CesiumPropertyTable[] }> {
  const gltfResource = new Resource({ url });
  const loader = new GltfJsonLoader({
    resourceCache: ResourceCache,
    gltfResource,
    baseResource: gltfResource,
    typedArray: bytes,
  });
  await loader.load();
  const gltf: Json = loader.gltf;
  const buffers = (gltf.buffers as Json[]).map((b, bufferId) => {
    if (b.uri !== undefined) {
      try {
        return new Uint8Array(readFileSync(new URL(b.uri, url)));
      } catch {
        return undefined;
      }
    }
    const embedded = (ResourceCache as any).getEmbeddedBufferLoader({
      parentResource: gltfResource,
      bufferId,
    });
    const typedArray: Uint8Array = embedded.typedArray;
    (ResourceCache as any).unload(embedded);
    return typedArray;
  });
  loader.unload();
  const bufferViews: Record<number, Uint8Array> = {};
  (gltf.bufferViews as Json[]).forEach((bv, i) => {
    const b = buffers[bv.buffer];
    if (b)
      bufferViews[i] = b.slice(bv.byteOffset, bv.byteOffset + bv.byteLength);
  });
  const extension = gltf.extensions.EXT_structural_metadata;
  // Without a WebGL context the property table texture fails with a warning.
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const metadata = Cesium.parseStructuralMetadata({
    extension: { ...extension, propertyTextures: [], propertyAttributes: [] },
    schema: Cesium.MetadataSchema.fromJson(
      sentinels === "binary"
        ? binarySentinels(extension.schema)
        : extension.schema,
    ),
    bufferViews,
  });
  warn.mockRestore();
  const tables = [];
  for (let i = 0; i < metadata.propertyTableCount; i++) {
    tables.push(metadata.getPropertyTable(i));
  }
  return {
    classes: (extension.propertyTables as Json[]).map((t) => t.class),
    tables,
  };
}

/** `property@row` for every value that differs, with both values. */
export function mismatches(t: {
  ours: Record<string, unknown>[];
  cesium: Record<string, unknown>[];
}) {
  const out: string[] = [];
  t.ours.forEach((row, r) => {
    const ref = t.cesium[r];
    for (const k of new Set([...Object.keys(row), ...Object.keys(ref)])) {
      if (!isDeepStrictEqual(row[k], ref[k])) {
        out.push(`${k}@${r}: ${String(row[k])} vs ${String(ref[k])}`);
      }
    }
  });
  return out;
}
