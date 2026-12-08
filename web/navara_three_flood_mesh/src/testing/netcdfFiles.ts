/** Builders of the files the converter tests read. */

export type ClassicVariable = {
  name: string;
  dimensions: string[];
  /** 1 byte, 3 short, 4 int, 5 float, 6 double. */
  type: 1 | 3 | 4 | 5 | 6;
  data: number[];
  attributes?: Record<string, string | number[]>;
};

const SIZES = { 1: 1, 3: 2, 4: 4, 5: 4, 6: 8 };

/**
 * A classic netCDF file, CDF-1 or with 64-bit offsets CDF-2. A dimension of
 * length 0 is the record dimension, of `records` records.
 */
export const classic = (
  dimensions: [string, number][],
  records: number,
  variables: ClassicVariable[],
  attributes: Record<string, string | number[]> = {},
  version: 1 | 2 = 1,
) => {
  const lengthOf = (name: string) =>
    dimensions.find(([d]) => d === name)?.[1] as number;
  const isRecord = (v: ClassicVariable) => lengthOf(v.dimensions[0]) === 0;
  const sliceBytes = (v: ClassicVariable) =>
    v.dimensions
      .filter((d) => lengthOf(d) !== 0)
      .reduce((a, d) => a * lengthOf(d), 1) * SIZES[v.type];
  const padded = (n: number) => Math.ceil(n / 4) * 4;
  const recordVariables = variables.filter(isRecord);

  const build = (begins: number[]) => {
    const out: number[] = [];
    const int = (...values: number[]) => {
      for (const v of values)
        out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
    };
    const text = (value: string) => {
      int(value.length);
      out.push(
        ...new TextEncoder().encode(value.padEnd(padded(value.length), "\0")),
      );
    };
    const attributeList = (list: Record<string, string | number[]>) => {
      const entries = Object.entries(list);
      if (!entries.length) return int(0, 0);
      int(12, entries.length);
      for (const [key, value] of entries) {
        text(key);
        if (typeof value === "string") {
          int(2);
          text(value);
        } else {
          int(6, value.length);
          out.push(...bigEndian(new Float64Array(value)));
        }
      }
    };
    out.push(67, 68, 70, version);
    int(records, 10, dimensions.length);
    for (const [name, length] of dimensions) {
      text(name);
      int(length);
    }
    attributeList(attributes);
    int(11, variables.length);
    variables.forEach((v, i) => {
      text(v.name);
      int(
        v.dimensions.length,
        ...v.dimensions.map((d) => dimensions.findIndex(([n]) => n === d)),
      );
      attributeList(v.attributes ?? {});
      int(v.type, padded(sliceBytes(v)));
      // A CDF-2 offset is 64-bit: its high word is 0 in these small files.
      if (version === 2) int(0);
      int(begins[i]);
    });
    return out;
  };
  const bytesOf = (v: ClassicVariable, values: number[]) =>
    bigEndian(
      v.type === 1
        ? new Int8Array(values)
        : v.type === 3
          ? new Int16Array(values)
          : v.type === 4
            ? new Int32Array(values)
            : v.type === 5
              ? new Float32Array(values)
              : new Float64Array(values),
    );

  // The header's length does not depend on where the data begins.
  const headerLength = build(variables.map(() => 0)).length;
  const begins: number[] = [];
  let at = headerLength;
  for (const v of variables.filter((v) => !isRecord(v))) {
    begins[variables.indexOf(v)] = at;
    at += padded(sliceBytes(v));
  }
  for (const v of recordVariables) {
    begins[variables.indexOf(v)] = at;
    at += padded(sliceBytes(v));
  }
  const out = build(begins);
  for (const v of variables.filter((v) => !isRecord(v))) {
    const data = bytesOf(v, v.data);
    out.push(
      ...data,
      ...new Array<number>(padded(data.length) - data.length).fill(0),
    );
  }
  for (let r = 0; r < records; r++) {
    for (const v of recordVariables) {
      const count = sliceBytes(v) / SIZES[v.type];
      const data = bytesOf(v, v.data.slice(r * count, (r + 1) * count));
      out.push(
        ...data,
        ...new Array<number>(padded(data.length) - data.length).fill(0),
      );
    }
  }
  return Uint8Array.from(out);
};

/** `array` as big-endian bytes. */
export const bigEndian = (
  array: Float64Array | Float32Array | Int32Array | Int16Array | Int8Array,
) => {
  const bytes = new Uint8Array(array.buffer);
  const size = array.BYTES_PER_ELEMENT;
  return Array.from(
    bytes,
    (_, i) => bytes[i - (i % size) + size - 1 - (i % size)],
  );
};

/**
 * The bytes of a classic netCDF header written as it is given: a number is
 * a 32-bit integer, a string its length and its characters padded to 4
 * bytes. For files that declare what they do not hold.
 */
export const rawClassic = (...parts: (number | string)[]) => {
  const out: number[] = [67, 68, 70, 1];
  const int = (v: number) =>
    out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  for (const part of parts) {
    if (typeof part === "number") int(part);
    else {
      int(part.length);
      out.push(
        ...new TextEncoder().encode(
          part.padEnd(Math.ceil(part.length / 4) * 4, "\0"),
        ),
      );
    }
  }
  return Uint8Array.from(out);
};

export { AllocationLimitError, withAllocationLimit } from "./allocation";
