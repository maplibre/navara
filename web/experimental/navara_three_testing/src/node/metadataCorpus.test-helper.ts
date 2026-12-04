// Synthetic EXT_structural_metadata property tables for the metadata
// oracles' reference tests: a seeded corpus over every type, and a GLB
// encoder.

type Json = Record<string, unknown>;

export type Def = {
  type: string;
  componentType?: string;
  enumType?: string;
  array?: boolean;
  count?: number;
  normalized?: boolean;
  offset?: unknown;
  scale?: unknown;
  noData?: unknown;
  default?: unknown;
};
export type Schema = {
  enums?: Record<
    string,
    { valueType?: string; values: { name: string; value: number }[] }
  >;
  classes: Record<string, { properties: Record<string, Def> }>;
};
export type TableProperty = {
  /** One raw value per row: vectors and matrices as arrays, enums by name. */
  rows: unknown[];
  arrayOffsetType?: string;
  stringOffsetType?: string;
  offset?: unknown;
  scale?: unknown;
};
export type Table = {
  class: string;
  count: number;
  properties: Record<string, TableProperty>;
};

const SIZE: Record<string, number> = {
  INT8: 1,
  UINT8: 1,
  INT16: 2,
  UINT16: 2,
  INT32: 4,
  UINT32: 4,
  INT64: 8,
  UINT64: 8,
  FLOAT32: 4,
  FLOAT64: 8,
};
export const COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function encodeNumbers(ct: string, xs: (number | bigint)[]): Uint8Array {
  const size = SIZE[ct];
  const out = new Uint8Array(xs.length * size);
  const dv = new DataView(out.buffer);
  xs.forEach((x, i) => {
    const o = i * size;
    const n = Number(x);
    if (ct === "INT8") dv.setInt8(o, n);
    else if (ct === "UINT8") dv.setUint8(o, n);
    else if (ct === "INT16") dv.setInt16(o, n, true);
    else if (ct === "UINT16") dv.setUint16(o, n, true);
    else if (ct === "INT32") dv.setInt32(o, n, true);
    else if (ct === "UINT32") dv.setUint32(o, n, true);
    else if (ct === "INT64") dv.setBigInt64(o, BigInt(x), true);
    else if (ct === "UINT64") dv.setBigUint64(o, BigInt(x), true);
    else if (ct === "FLOAT32") dv.setFloat32(o, n, true);
    else dv.setFloat64(o, n, true);
  });
  return out;
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** Encodes a property's rows into buffer views per EXT_structural_metadata. */
function encodeProperty(
  schema: Schema,
  def: Def,
  prop: TableProperty,
  addView: (bytes: Uint8Array) => number,
): Json {
  const elements: unknown[] = [];
  const arrayOffsets = [0];
  for (const row of prop.rows) {
    elements.push(...(def.array ? (row as unknown[]) : [row]));
    arrayOffsets.push(elements.length);
  }
  const json: Json = {};
  if (def.type === "STRING") {
    const encoded = elements.map((s) => new TextEncoder().encode(s as string));
    const offsets = [0];
    for (const e of encoded)
      offsets.push(offsets[offsets.length - 1] + e.length);
    json.values = addView(concat(encoded));
    json.stringOffsets = addView(
      encodeNumbers(prop.stringOffsetType ?? "UINT32", offsets),
    );
    if (prop.stringOffsetType) json.stringOffsetType = prop.stringOffsetType;
  } else if (def.type === "BOOLEAN") {
    const bits = new Uint8Array(Math.ceil(elements.length / 8));
    elements.forEach((b, i) => {
      if (b) bits[i >> 3] |= 1 << (i & 7);
    });
    json.values = addView(bits);
  } else if (def.type === "ENUM") {
    const e = schema.enums?.[def.enumType ?? ""];
    const value = (name: unknown) =>
      e?.values.find((v) => v.name === name)?.value ?? 0;
    json.values = addView(
      encodeNumbers(e?.valueType ?? "UINT16", elements.map(value)),
    );
  } else {
    json.values = addView(
      encodeNumbers(
        def.componentType ?? "UINT8",
        (elements as unknown[]).flat(2) as (number | bigint)[],
      ),
    );
  }
  if (def.array && def.count === undefined) {
    json.arrayOffsets = addView(
      encodeNumbers(prop.arrayOffsetType ?? "UINT32", arrayOffsets),
    );
    if (prop.arrayOffsetType) json.arrayOffsetType = prop.arrayOffsetType;
  }
  if (prop.offset !== undefined) json.offset = prop.offset;
  if (prop.scale !== undefined) json.scale = prop.scale;
  return json;
}

/** A GLB (or, with `dataUri`, a JSON glTF) holding the property tables. */
export function encodeGltf(schema: Schema, tables: Table[], dataUri = false) {
  const views: Uint8Array[] = [];
  const addView = (b: Uint8Array) => views.push(b) - 1;
  const propertyTables = tables.map((t) => ({
    class: t.class,
    count: t.count,
    properties: Object.fromEntries(
      Object.entries(t.properties).map(([name, p]) => [
        name,
        encodeProperty(
          schema,
          schema.classes[t.class].properties[name],
          p,
          addView,
        ),
      ]),
    ),
  }));
  // Every buffer view starts 8-byte aligned, as 64-bit values require.
  const offsets: number[] = [];
  let length = 0;
  for (const v of views) {
    offsets.push(length);
    length = (length + v.length + 7) & ~7;
  }
  const bin = new Uint8Array(length);
  views.forEach((v, i) => bin.set(v, offsets[i]));
  const json: Json = {
    asset: { version: "2.0" },
    extensionsUsed: ["EXT_structural_metadata"],
    extensions: { EXT_structural_metadata: { schema, propertyTables } },
    buffers: [
      dataUri
        ? {
            byteLength: length,
            uri: `data:application/octet-stream;base64,${Buffer.from(bin).toString("base64")}`,
          }
        : { byteLength: length },
    ],
    bufferViews: views.map((v, i) => ({
      buffer: 0,
      byteOffset: offsets[i],
      byteLength: v.length,
    })),
  };
  const text = new TextEncoder().encode(JSON.stringify(json));
  if (dataUri) return text;
  // EXT_structural_metadata pads the JSON chunk to 8 bytes.
  const jsonChunk = new Uint8Array((text.length + 7) & ~7).fill(0x20);
  jsonChunk.set(text);
  const out = new Uint8Array(12 + 8 + jsonChunk.length + 8 + bin.length);
  const dv = new DataView(out.buffer);
  out.set(new TextEncoder().encode("glTF"));
  dv.setUint32(4, 2, true);
  dv.setUint32(8, out.length, true);
  dv.setUint32(12, jsonChunk.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  const b = 20 + jsonChunk.length;
  dv.setUint32(b, bin.length, true);
  dv.setUint32(b + 4, 0x004e4942, true);
  out.set(bin, b + 8);
  return out;
}

// mulberry32: a seeded generator, so a failure reproduces.
export function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INTEGER_RANGE: Record<string, [bigint, bigint]> = {
  INT8: [-(2n ** 7n), 2n ** 7n - 1n],
  UINT8: [0n, 2n ** 8n - 1n],
  INT16: [-(2n ** 15n), 2n ** 15n - 1n],
  UINT16: [0n, 2n ** 16n - 1n],
  INT32: [-(2n ** 31n), 2n ** 31n - 1n],
  UINT32: [0n, 2n ** 32n - 1n],
  INT64: [-(2n ** 63n), 2n ** 63n - 1n],
  UINT64: [0n, 2n ** 64n - 1n],
};
const TYPES = Object.keys(COMPONENTS);
const COMPONENT_TYPES = Object.keys(SIZE);
const MODES: Pick<Def, "array" | "count">[] = [
  {},
  { array: true, count: 2 },
  { array: true },
];
const STRINGS = ["", "a", "おはよう😃", "Ünïcode", "x".repeat(40)];

/**
 * A synthetic table of `count` rows over every type and componentType, each
 * single, fixed-length and variable-length array: plain, normalized, with
 * class or table offset/scale, with noData (with and without a default), and
 * missing from the table with a default.
 */
export function syntheticCorpus(seed: number, count: number) {
  const r = random(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const component = (ct: string): number | bigint => {
    if (ct === "FLOAT32")
      return Math.fround((r() - 0.5) * 2 ** (r() * 80 - 40));
    if (ct === "FLOAT64") return (r() - 0.5) * 2 ** (r() * 200 - 100);
    const [min, max] = INTEGER_RANGE[ct];
    const x =
      r() < 0.3
        ? pick([min, max, 0n, min + 1n])
        : min +
          ((BigInt(Math.floor(r() * 2 ** 32)) * 2n ** 32n +
            BigInt(Math.floor(r() * 2 ** 32))) %
            (max - min + 1n));
    return ct.endsWith("64") ? x : Number(x);
  };
  // A value of `def`'s shape whose leaves come from `leaf`.
  const shaped = (def: Def, leaf: () => unknown): unknown => {
    const n = COMPONENTS[def.type] ?? 1;
    const element = () => (n === 1 ? leaf() : Array.from({ length: n }, leaf));
    if (!def.array) return element();
    return Array.from({ length: def.count ?? Math.floor(r() * 4) }, element);
  };
  const small = () => Math.round((r() - 0.5) * 20) / 4;
  const enums: Schema["enums"] = {};
  for (const ct of COMPONENT_TYPES.filter((c) => !c.startsWith("FLOAT"))) {
    enums[`e${ct}`] = {
      valueType: ct,
      values: [
        { name: "A", value: 0 },
        { name: "B", value: 1 },
        { name: "C", value: ct.startsWith("U") ? 100 : -100 },
      ],
    };
  }
  const defs: Record<string, Def> = {};
  const props: Record<string, TableProperty> = {};
  const add = (
    name: string,
    def: Def,
    leaf: () => unknown,
    extra: Partial<TableProperty> = {},
  ) => {
    defs[name] = def;
    props[name] = {
      rows: Array.from({ length: count }, () => shaped(def, leaf)),
      ...extra,
    };
  };
  const offsetType = () =>
    pick(["UINT8", "UINT16", "UINT32", "UINT64", undefined]);

  for (const type of TYPES) {
    for (const ct of COMPONENT_TYPES) {
      const integer = !ct.startsWith("FLOAT");
      for (const mode of MODES) {
        const base: Def = { type, componentType: ct, ...mode };
        const name = `${type}_${ct}_${mode.count ? "fixed" : mode.array ? "var" : "one"}`;
        const leaf = () => component(ct);
        add(name, base, leaf, { arrayOffsetType: offsetType() });
        if (integer) add(`${name}_norm`, { ...base, normalized: true }, leaf);
        if (!mode.array || mode.count) {
          const def: Def = {
            ...base,
            normalized: integer || undefined,
            offset: shaped(base, small),
            scale: shaped(base, small),
          };
          add(`${name}_class_transform`, def, leaf);
          add(`${name}_table_transform`, def, leaf, {
            offset: shaped(base, small),
            scale: r() < 0.5 ? shaped(base, small) : undefined,
          });
        }
        // noData hits rows 0 and 2; leaves are small so the JSON sentinel
        // is exact for 64-bit types too.
        const sentinelLeaf = () =>
          ct.startsWith("FLOAT") ? small() : Number(component("UINT8")) % 100;
        const noData = shaped(base, sentinelLeaf);
        for (const withDefault of [false, true]) {
          const def: Def = {
            ...base,
            normalized: integer && withDefault ? true : undefined,
            noData,
            default: withDefault ? shaped(base, small) : undefined,
          };
          const n = `${name}_nodata${withDefault ? "_default" : ""}`;
          add(n, def, () => component(ct));
          props[n].rows[0] = noData;
          if (count > 2) props[n].rows[2] = noData;
        }
        defs[`${name}_missing`] = {
          ...base,
          default: shaped(base, small),
        };
      }
    }
  }
  for (const mode of MODES) {
    const suffix = mode.count ? "fixed" : mode.array ? "var" : "one";
    add(`STRING_${suffix}`, { type: "STRING", ...mode }, () => pick(STRINGS), {
      stringOffsetType: pick(["UINT16", "UINT32", "UINT64", undefined]),
      arrayOffsetType: offsetType(),
    });
    add(`BOOLEAN_${suffix}`, { type: "BOOLEAN", ...mode }, () => r() < 0.5, {
      arrayOffsetType: offsetType(),
    });
    for (const e of Object.keys(enums)) {
      add(`ENUM_${e}_${suffix}`, { type: "ENUM", enumType: e, ...mode }, () =>
        pick(["A", "B", "C"]),
      );
    }
    if (!mode.array) {
      add(
        `STRING_nodata_${suffix}`,
        { type: "STRING", noData: "", default: "none" },
        () => pick(STRINGS),
      );
      add(
        `ENUM_nodata_${suffix}`,
        { type: "ENUM", enumType: "eINT8", noData: "C" },
        () => pick(["A", "B", "C"]),
      );
    }
    defs[`STRING_missing_${suffix}`] = {
      type: "STRING",
      ...mode,
      default: shaped({ type: "STRING", ...mode }, () => pick(STRINGS)),
    };
    defs[`BOOLEAN_missing_${suffix}`] = {
      type: "BOOLEAN",
      ...mode,
      default: shaped({ type: "BOOLEAN", ...mode }, () => r() < 0.5),
    };
    defs[`ENUM_missing_${suffix}`] = {
      type: "ENUM",
      enumType: "eUINT16",
      ...mode,
      default: shaped({ type: "ENUM", ...mode }, () => pick(["A", "C"])),
    };
  }
  const schema: Schema = { enums, classes: { all: { properties: defs } } };
  return { schema, tables: [{ class: "all", count, properties: props }] };
}
