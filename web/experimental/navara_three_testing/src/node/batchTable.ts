const COMPONENT: Record<string, [number, keyof DataView]> = {
  BYTE: [1, "getInt8"],
  UNSIGNED_BYTE: [1, "getUint8"],
  SHORT: [2, "getInt16"],
  UNSIGNED_SHORT: [2, "getUint16"],
  INT: [4, "getInt32"],
  UNSIGNED_INT: [4, "getUint32"],
  FLOAT: [4, "getFloat32"],
  DOUBLE: [8, "getFloat64"],
};
const COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
};

type BinaryProperty = {
  byteOffset: number;
  componentType: string;
  type: string;
};

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * Decodes the batch table of a B3DM, I3DM or PNTS tile into one object per
 * feature, independently of the engine (3D Tiles 1.0 tile formats). Other
 * payloads, and tiles without a batch table or with one without properties,
 * give `[]`.
 */
export function decodeBatchTable(bytes: Uint8Array): Record<string, unknown>[] {
  const magic = text(bytes.subarray(0, 4));
  if (magic !== "b3dm" && magic !== "i3dm" && magic !== "pnts") return [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // I3DM adds gltfFormat to the 28-byte header.
  const header = magic === "i3dm" ? 32 : 28;
  const [ftJson, ftBin, btJson] = [12, 16, 20].map((o) =>
    dv.getUint32(o, true),
  );
  if (!btJson) return [];
  const ft = JSON.parse(
    text(bytes.subarray(header, header + ftJson)).trim() || "{}",
  );
  // GlobalPropertyScalar: a number, `[number]`, or a reference to a uint32 in
  // the feature table binary (the type of every *_LENGTH semantic).
  const scalar = (v: unknown): number | undefined => {
    if (v === undefined || typeof v === "number") return v;
    if (Array.isArray(v)) return v[0];
    return dv.getUint32(
      header + ftJson + (v as { byteOffset: number }).byteOffset,
      true,
    );
  };
  const btStart = header + ftJson + ftBin;
  const bt = JSON.parse(text(bytes.subarray(btStart, btStart + btJson)).trim());
  // A table without properties (e.g. `{}` padding) declares no features.
  if (!Object.keys(bt).some((k) => k !== "extensions" && k !== "extras")) {
    return [];
  }
  const binStart = btStart + btJson;
  const arrays = Object.values(bt).filter(Array.isArray) as unknown[][];
  // I3DM has no BATCH_LENGTH: its batch table has one row per instance, with
  // or without BATCH_ID. PNTS without BATCH_ID is batched per point.
  const n: number =
    scalar(ft.BATCH_LENGTH) ??
    scalar(ft.INSTANCES_LENGTH) ??
    (ft.BATCH_ID ? undefined : scalar(ft.POINTS_LENGTH)) ??
    Math.max(0, ...arrays.map((a) => a.length));
  const rows: Record<string, unknown>[] = Array.from({ length: n }, () => ({}));
  for (const [k, v] of Object.entries(bt)) {
    if (k === "extensions" || k === "extras") continue;
    if (Array.isArray(v)) {
      v.forEach((x, i) => {
        if (i < n) rows[i][k] = x;
      });
      continue;
    }
    const p = v as BinaryProperty;
    const [size, get] = COMPONENT[p.componentType];
    const c = COMPONENTS[p.type];
    const read = dv[get] as (offset: number, littleEndian: boolean) => number;
    for (let i = 0; i < n; i++) {
      const vals: number[] = [];
      for (let j = 0; j < c; j++) {
        vals.push(
          read.call(dv, binStart + p.byteOffset + (i * c + j) * size, true),
        );
      }
      rows[i][k] = c === 1 ? vals[0] : vals;
    }
  }
  return rows;
}
