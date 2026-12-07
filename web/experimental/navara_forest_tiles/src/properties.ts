import type { BinWriter, GltfJson } from "./glb";

/** One per-tree property column. */
export type PropertyColumn = {
  /** Property id in the metadata schema. */
  id: string;
  /** Key of the property in the input. */
  source: string;
  type: "number" | "string";
  /** Whether some tree lacks the value, which then reads as no data. */
  hasMissing: boolean;
};

/** Ids of `EXT_structural_metadata` properties. */
const ID_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const NUMBER_NO_DATA = -Number.MAX_VALUE;

type Properties = Record<string, unknown>;

const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

const isMissing = (v: unknown) => v === null || v === undefined;

function toId(key: string, taken: Set<string>): string {
  let id = key.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!/^[a-zA-Z_]/.test(id)) id = `_${id}`;
  for (let n = 2; taken.has(id); n++) id = `${id.replace(/_\d+$/, "")}_${n}`;
  taken.add(id);
  return id;
}

/**
 * The columns for the trees' properties: `select` names them as input keys,
 * or maps ids to input keys; by default every key of every tree. A column
 * whose every value is a finite number is a number column, any other a
 * string column.
 */
export function propertyColumns(
  trees: readonly { properties: Properties }[],
  select?: readonly string[] | Readonly<Record<string, string>>,
): PropertyColumn[] {
  let pairs: [id: string | undefined, source: string][];
  if (Array.isArray(select)) pairs = select.map((key) => [undefined, key]);
  else if (select) pairs = Object.entries(select);
  else {
    const keys = new Set<string>();
    for (const tree of trees) for (const k in tree.properties) keys.add(k);
    pairs = [...keys].map((key) => [undefined, key]);
  }
  const taken = new Set(pairs.flatMap(([id]) => (id ? [id] : [])));
  return pairs.map(([id, source]) => {
    if (id !== undefined && !ID_PATTERN.test(id)) {
      throw new Error(`property id "${id}" must match ${ID_PATTERN}`);
    }
    const values = trees.map((tree) => tree.properties[source]);
    const present = values.filter((v) => !isMissing(v));
    return {
      id:
        id ??
        (ID_PATTERN.test(source) && !taken.has(source)
          ? (taken.add(source), source)
          : toId(source, taken)),
      source,
      type: present.length > 0 && present.every(isNumber) ? "number" : "string",
      hasMissing: present.length < values.length,
    };
  });
}

const stringOf = (v: unknown) =>
  typeof v === "string" ? v : JSON.stringify(v);

/** The class of the metadata schema that `columns` describe. */
export function propertyClass(columns: readonly PropertyColumn[]): GltfJson {
  const properties: GltfJson = {};
  for (const column of columns) {
    properties[column.id] = {
      ...(column.id !== column.source && { name: column.source }),
      ...(column.type === "number"
        ? { type: "SCALAR", componentType: "FLOAT64" }
        : { type: "STRING" }),
      ...(column.hasMissing && {
        noData: column.type === "number" ? NUMBER_NO_DATA : "",
      }),
    };
  }
  return { properties };
}

/**
 * Writes the columns of `trees` into `bin` and returns the property table's
 * `properties`, whose buffer views it appends to `bufferViews`.
 */
export function writePropertyTable(
  columns: readonly PropertyColumn[],
  trees: readonly { properties: Properties }[],
  bin: BinWriter,
  bufferViews: GltfJson[],
): GltfJson {
  const view = (bytes: Uint8Array) => {
    // Property buffer views start at a multiple of 8 bytes.
    const byteOffset = bin.push(bytes, 8);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength });
    return bufferViews.length - 1;
  };
  const table: GltfJson = {};
  for (const column of columns) {
    const values = trees.map((tree) => tree.properties[column.source]);
    if (column.type === "number") {
      const data = Float64Array.from(values, (v) =>
        isNumber(v) ? v : NUMBER_NO_DATA,
      );
      table[column.id] = { values: view(new Uint8Array(data.buffer)) };
    } else {
      const encoder = new TextEncoder();
      const encoded = values.map((v) =>
        encoder.encode(isMissing(v) ? "" : stringOf(v)),
      );
      const offsets = new Uint32Array(encoded.length + 1);
      encoded.forEach((e, i) => (offsets[i + 1] = offsets[i] + e.byteLength));
      const text = new Uint8Array(offsets[encoded.length]);
      encoded.forEach((e, i) => text.set(e, offsets[i]));
      table[column.id] = {
        values: view(text),
        stringOffsets: view(new Uint8Array(offsets.buffer)),
      };
    }
  }
  return table;
}
