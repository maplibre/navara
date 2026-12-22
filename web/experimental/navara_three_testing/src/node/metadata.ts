import { decodeBatchTable } from "./batchTable.js";
import {
  declaredFeatureIdLabels,
  decodePropertyTables,
  labeledFeatureRows,
  listFeatureIdSets,
  loadGltf,
  textureFeatureIds,
  type FeatureIdSetInfo,
} from "./gltfMetadata.js";

type Property = {
  componentType?: string;
  array?: boolean;
  count?: number;
  normalized?: boolean;
  scale?: Value;
  offset?: Value;
  noData?: unknown;
  default?: unknown;
};
export type MetadataSchema = {
  classes?: Record<string, { properties?: Record<string, Property> }>;
};
export type MetadataEntity = {
  class: string;
  properties?: Record<string, unknown>;
};

const NORMALIZED_MAX: Record<string, number> = {
  UINT8: 255,
  INT8: 127,
  UINT16: 65535,
  INT16: 32767,
  UINT32: 4294967295,
  INT32: 2147483647,
  // 2^64 - 1 and 2^63 - 1 round to 2^64 and 2^63 as Numbers.
  UINT64: 2 ** 64,
  INT64: 2 ** 63,
};

type Value = number | Value[];
const elementwise = (x: Value, f: (v: number) => number): Value =>
  Array.isArray(x) ? x.map((e) => elementwise(e, f)) : f(x);
// `offset` and `scale` have the property's shape (a vector per array
// element of a fixed-length array of vectors); an absent one is the
// identity.
const transform = (x: Value, offset?: Value, scale?: Value): Value =>
  Array.isArray(x)
    ? x.map((e, i) =>
        transform(
          e,
          Array.isArray(offset) ? offset[i] : offset,
          Array.isArray(scale) ? scale[i] : scale,
        ),
      )
    : x * ((scale as number | undefined) ?? 1) +
      ((offset as number | undefined) ?? 0);

/**
 * Resolves an entity's values per its class (3D Tiles 1.1 Metadata):
 * `noData` or a missing value becomes `default` (or `null` for `noData`
 * without a default), then `normalized`, then `offset + scale * value`
 * (not applicable to variable-length arrays). An entity of an unknown class
 * is returned as is.
 */
export function resolveEntity(
  schema: MetadataSchema | undefined,
  entity: MetadataEntity,
): { class: string; properties: Record<string, unknown> } {
  const cls = schema?.classes?.[entity.class];
  if (!cls) return { class: entity.class, properties: entity.properties ?? {} };
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(cls.properties ?? {})) {
    const raw = entity.properties?.[name];
    if (
      raw === undefined ||
      (p.noData !== undefined &&
        JSON.stringify(raw) === JSON.stringify(p.noData))
    ) {
      if (p.default !== undefined) out[name] = p.default;
      else if (raw !== undefined) out[name] = null;
      continue;
    }
    let v = raw as Value;
    if (p.normalized && p.componentType) {
      const max = NORMALIZED_MAX[p.componentType];
      const unsigned = p.componentType.startsWith("U");
      v = elementwise(v, (x) => (unsigned ? x / max : Math.max(x / max, -1)));
    }
    const variableLength = p.array && p.count === undefined;
    if ((p.offset !== undefined || p.scale !== undefined) && !variableLength) {
      v = transform(v, p.offset, p.scale);
    }
    out[name] = v;
  }
  return { class: entity.class, properties: out };
}

type Resolved = ReturnType<typeof resolveEntity>;
export type ExpectedRow = {
  /** One decoded batch-table row, or resolved property-table row. */
  row: Record<string, unknown>;
  /** The resolved entities of the content that holds the row. */
  expected: { tile?: Resolved; content?: Resolved; group?: Resolved };
  uri: string;
  /** Index of the glTF property table (`EXT_structural_metadata`). */
  table?: number;
};
/** What a glTF content declares: property tables and feature ID sets. */
export type GltfContentInfo = {
  uri: string;
  tables: {
    index: number;
    class: string;
    count: number;
    undecoded: string[];
  }[];
  featureIdSets: (FeatureIdSetInfo & {
    /** Distinct IDs in a texture set's image, without `nullFeatureId`. */
    presentIds?: number[];
  })[];
  /** Primitives whose feature IDs `featureIdLabels` could not decode. */
  labeledUndecoded?: string[];
  /** The labels of its `EXT_mesh_features` sets (`declaredFeatureIdLabels`). */
  declaredLabels?: string[];
};
export type TilesetExpectations = {
  rows: ExpectedRow[];
  entities: { tile: Resolved[]; content: Resolved[]; group: Resolved[] };
  tileset?: Resolved;
  gltf: GltfContentInfo[];
  /**
   * Content URIs that are not decoded: external tilesets (`.json`), CMPT and
   * any other format. Their features have no expected row.
   */
  skipped: string[];
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- schema JSON is read untyped, field by field

/** `fetchImpl(url)`, throwing on a status outside 2xx. */
async function fetchOk(
  url: string | URL,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`${res.status} fetching ${String(url)}`);
  return res;
}

/**
 * Walks a tileset (3D Tiles 1.1, or 1.0 with `3DTILES_metadata`), decoding
 * every B3DM/I3DM/PNTS content's batch table and every GLB/glTF content's
 * `EXT_structural_metadata` property tables and feature ID sets, and
 * resolving the tileset, tile, content and group metadata that each row's
 * feature must report. External tilesets and CMPT contents are not followed
 * but listed in `skipped`. Throws when the tileset, its schema or a decoded
 * content cannot be fetched. With the source's `featureIdLabels`, a glTF
 * row is what a feature reads then (`labeledFeatureRows`).
 */
export async function collectTilesetExpectations(
  tilesetUrl: string,
  fetchImpl: typeof fetch = fetch,
  featureIdLabels?: string[] | "all",
): Promise<TilesetExpectations> {
  const ts: Json = await (await fetchOk(tilesetUrl, fetchImpl)).json();
  const ext: Json | undefined = ts.extensions?.["3DTILES_metadata"];
  let schema: MetadataSchema | undefined = ts.schema ?? ext?.schema;
  const schemaUri: string | undefined = ts.schemaUri ?? ext?.schemaUri;
  if (!schema && schemaUri) {
    schema = await (
      await fetchOk(new URL(schemaUri, tilesetUrl), fetchImpl)
    ).json();
  }
  // 1.1: an array, referenced by index; 1.0: an object, referenced by id.
  const groupsRaw: Json[] | Record<string, Json> | undefined =
    ts.groups ?? ext?.groups;
  const groups = Array.isArray(groupsRaw)
    ? groupsRaw
    : groupsRaw
      ? Object.values(groupsRaw)
      : [];
  const groupIds =
    groupsRaw && !Array.isArray(groupsRaw) ? Object.keys(groupsRaw) : null;
  const entities: TilesetExpectations["entities"] = {
    tile: [],
    content: [],
    group: groups.map((g) => resolveEntity(schema, g as MetadataEntity)),
  };
  const rows: ExpectedRow[] = [];
  const gltf: GltfContentInfo[] = [];
  const skipped: string[] = [];
  const walk = async (tile: Json) => {
    const tm = tile.metadata ?? tile.extensions?.["3DTILES_metadata"];
    const tileEntity = tm ? resolveEntity(schema, tm) : undefined;
    if (tileEntity) entities.tile.push(tileEntity);
    for (const c of (tile.contents ??
      (tile.content ? [tile.content] : [])) as Json[]) {
      const cm = c.metadata ?? c.extensions?.["3DTILES_metadata"];
      const contentEntity = cm?.class ? resolveEntity(schema, cm) : undefined;
      if (contentEntity) entities.content.push(contentEntity);
      const gref = c.group ?? cm?.group;
      const gi =
        typeof gref === "string" && groupIds ? groupIds.indexOf(gref) : gref;
      const expected = {
        tile: tileEntity,
        content: contentEntity,
        group: gi !== undefined ? entities.group[gi] : undefined,
      };
      const uri: string | undefined = c.uri ?? c.url;
      const ext = uri?.split(/[?#]/)[0].match(/\.(b3dm|i3dm|pnts|glb|gltf)$/);
      if (uri && !ext) skipped.push(uri);
      if (uri && ext) {
        const url = new URL(uri, tilesetUrl).href;
        const res = await fetchOk(url, fetchImpl);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (ext[1] === "glb" || ext[1] === "gltf") {
          const doc = await loadGltf(bytes, url, fetchImpl);
          const tables = decodePropertyTables(doc, schema as Json | undefined);
          const labeled = featureIdLabels
            ? labeledFeatureRows(doc, tables, featureIdLabels)
            : undefined;
          if (labeled) {
            for (const row of labeled.rows) rows.push({ row, expected, uri });
          } else {
            for (const t of tables) {
              for (const row of t.rows)
                rows.push({ row, expected, uri, table: t.index });
            }
          }
          const sets: GltfContentInfo["featureIdSets"] = [];
          for (const set of listFeatureIdSets(doc)) {
            const ids =
              set.kind === "texture"
                ? await textureFeatureIds(doc, set, url, fetchImpl)
                : undefined;
            sets.push(ids ? { ...set, presentIds: [...ids] } : set);
          }
          gltf.push({
            uri,
            tables: tables.map(({ rows: _rows, ...t }) => t),
            featureIdSets: sets,
            labeledUndecoded: labeled?.undecoded ?? [],
            declaredLabels: declaredFeatureIdLabels(doc),
          });
        } else {
          for (const row of decodeBatchTable(bytes))
            rows.push({ row, expected, uri });
        }
      }
    }
    for (const child of (tile.children ?? []) as Json[]) await walk(child);
  };
  await walk(ts.root);
  const tm = ts.metadata ?? ext?.tileset;
  return {
    rows,
    entities,
    tileset: tm ? resolveEntity(schema, tm) : undefined,
    gltf,
    skipped,
  };
}
