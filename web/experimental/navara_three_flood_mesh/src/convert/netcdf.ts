/**
 * Reads netCDF files: classic (CDF-1, CDF-2) as they are, and netCDF-4,
 * which is HDF5, with the optional peer dependency `h5wasm`.
 */
import type * as H5Wasm from "h5wasm";

import { errorFrom, readInput, type Input } from "./input";

export type Attributes = Record<string, number[] | string>;

/** A variable of a netCDF file: its shape, attributes and values. */
export type NetcdfVariable = {
  /** Lengths of its dimensions; of the record dimension, the record count. */
  shape: number[];
  /** Names of its dimensions, when the file gives them. */
  dimensions?: string[];
  /**
   * The default fill value of its type, which stands for a missing value
   * when it has no `_FillValue`.
   */
  defaultFill?: number;
  attributes: Attributes;
  /**
   * Its values, row-major: all of them, or with `k`, those at index `k` of
   * its first dimension, such as one time step.
   */
  read: (k?: number) => ArrayLike<number>;
};

export type Netcdf = {
  name: string;
  attributes: Attributes;
  variables: Map<string, NetcdfVariable>;
};

let h5wasmLoading: Promise<typeof H5Wasm> | undefined;

// An optional peer dependency, needed only to read HDF5 (netCDF-4) files.
// The specifier is hidden from bundlers.
function loadH5wasm(): Promise<typeof H5Wasm> {
  const specifier = "h5wasm";
  h5wasmLoading ??= (
    import(/* @vite-ignore */ specifier) as Promise<typeof H5Wasm>
  ).then(
    async (module) => {
      await module.ready;
      return module;
    },
    (error: unknown) => {
      h5wasmLoading = undefined;
      throw new Error(
        `Reading netCDF-4 files needs the h5wasm package; install it. (${String(error)})`,
      );
    },
  );
  return h5wasmLoading;
}

const HDF5_SIGNATURE = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];

/** `value`, an attribute or a dataset's values, as numbers or a string. */
const numbersOf = (value: unknown): ArrayLike<number> | string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") {
    return [Number(value)];
  }
  if (value instanceof BigInt64Array || value instanceof BigUint64Array) {
    return Float64Array.from(value, Number);
  }
  if (ArrayBuffer.isView(value)) return value as unknown as ArrayLike<number>;
  return undefined;
};

const attributesOf = (attrs: Record<string, { value: unknown }>) => {
  const attributes: Attributes = {};
  for (const [name, attribute] of Object.entries(attrs)) {
    const value = numbersOf(attribute.value);
    if (value !== undefined) {
      attributes[name] = typeof value === "string" ? value : Array.from(value);
    }
  }
  return attributes;
};

/**
 * The names of a dataset's dimensions: the dimension scales netCDF-4 attaches
 * to them, a scale being its own; `undefined` when one has none.
 */
const dimensionsOf = (
  dataset: H5Wasm.Dataset,
  key: string,
  rank: number,
): string[] | undefined => {
  if (rank === 1 && dataset.get_scale_name() !== null) return [key];
  const names: string[] = [];
  for (let i = 0; i < rank; i++) {
    const [scale] = dataset.get_attached_scales(i);
    if (!scale) return undefined;
    names.push(scale.slice(scale.lastIndexOf("/") + 1));
  }
  return names;
};

// netCDF-4's default fill values, by HDF5 type class, size and sign; a byte
// has none, so that every value of it is valid.
const HDF5_INTEGER = 0;
const HDF5_FLOAT = 1;
const hdf5Fill = ({ type, size, signed }: H5Wasm.Metadata) => {
  if (type === HDF5_FLOAT) {
    return size === 4 ? FLOAT_FILL : size === 8 ? DOUBLE_FILL : undefined;
  }
  if (type !== HDF5_INTEGER) return undefined;
  return signed
    ? { 2: -32767, 4: -2147483647, 8: Number(-9223372036854775806n) }[size]
    : { 2: 65535, 4: 4294967295, 8: Number(18446744073709551614n) }[size];
};

/**
 * Calls `visit` with a netCDF-4 file read with h5wasm, which holds it only
 * until `visit` settles. Only the datasets at the root are read.
 */
const withHdf5 = async <T>(
  name: string,
  bytes: Uint8Array,
  visit: (file: Netcdf) => T | Promise<T>,
): Promise<T> => {
  const h5wasm = await loadH5wasm();
  const { FS } = await h5wasm.ready;
  const path = `/netcdf-${Math.random().toString(36).slice(2)}.nc`;
  FS.writeFile(path, bytes);
  let file: InstanceType<typeof h5wasm.File>;
  try {
    file = new h5wasm.File(path, "r");
  } catch (error) {
    FS.unlink(path);
    throw errorFrom(
      `${name} is not a readable netCDF-4 file: ${(error as Error).message}`,
      error,
    );
  }
  // h5wasm's own failures on a file that opened name the file; the errors
  // `visit` throws pass as they are.
  const named = <R>(read: () => R): R => {
    try {
      return read();
    } catch (error) {
      throw errorFrom(`${name}: ${(error as Error).message}`, error);
    }
  };
  try {
    const variables = new Map<string, NetcdfVariable>();
    const datasets = named(() =>
      file.keys().map((key) => [key, file.get(key)] as const),
    );
    for (const [key, dataset] of datasets) {
      if (!(dataset instanceof h5wasm.Dataset)) continue;
      const values = (value: unknown) => {
        const numbers = numbersOf(value);
        if (numbers === undefined || typeof numbers === "string") {
          throw new Error(`${name}: ${key} is not numeric.`);
        }
        return numbers;
      };
      const shape = named(() => dataset.shape ?? []);
      variables.set(key, {
        shape,
        dimensions: named(() => dimensionsOf(dataset, key, shape.length)),
        defaultFill: named(() => hdf5Fill(dataset.metadata)),
        attributes: named(() => attributesOf(dataset.attrs)),
        read: (k) =>
          values(
            named(() =>
              k === undefined ? dataset.value : dataset.slice([[k, k + 1]]),
            ),
          ),
      });
    }
    return await visit({
      name,
      attributes: named(() => attributesOf(file.attrs)),
      variables,
    });
  } finally {
    file.close();
    FS.unlink(path);
  }
};

// Sizes in bytes of the classic netCDF types, by type code: byte, char,
// short, int, float and double.
const CLASSIC_SIZES = [0, 1, 1, 2, 4, 4, 8];
// The default fill values of the classic numeric types, by type code; a byte
// has none, so that every value of it is valid.
const DOUBLE_FILL = 9.969209968386869e36;
const FLOAT_FILL = Math.fround(DOUBLE_FILL);
const CLASSIC_FILLS = [
  undefined,
  undefined,
  undefined,
  -32767,
  -2147483647,
  FLOAT_FILL,
  DOUBLE_FILL,
];
const STREAMING = -1;
const CHAR = 2;
// The fewest bytes a dimension, an attribute and a variable take in the
// header, which bounds how many of them a file of its size can declare.
const DIMENSION_BYTES = 8;
const ATTRIBUTE_BYTES = 12;
const VARIABLE_BYTES = 28;

/**
 * A classic netCDF file (CDF-1 or CDF-2), which does not need h5wasm. Every
 * count and offset the header declares is checked against the bytes there
 * are before anything is allocated by it.
 */
const classicOf = (name: string, bytes: Uint8Array): Netcdf => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[3];
  let at = 4;
  const need = (length: number) => {
    if (at + length > bytes.length) {
      throw new Error(`The header runs past the end of the file.`);
    }
  };
  const int = () => {
    need(4);
    const value = view.getInt32(at);
    at += 4;
    return value;
  };
  /** A count of items of at least `size` bytes each, which must fit. */
  const count = (size: number, what: string) => {
    const value = int();
    if (value < 0 || value * size > bytes.length - at) {
      throw new Error(`It declares ${value} ${what}, more than it holds.`);
    }
    return value;
  };
  const typeCode = () => {
    const type = int();
    if (!(type >= 1 && type < CLASSIC_SIZES.length)) {
      throw new Error(`It declares the unknown type ${type}.`);
    }
    return type;
  };
  const padded = (length: number) => (at += Math.ceil(length / 4) * 4);
  const text = () => {
    const length = count(1, "characters");
    const value = new TextDecoder().decode(bytes.subarray(at, at + length));
    padded(length);
    return value;
  };
  const read = (type: number, length: number, offset: number) => {
    const values = new Float64Array(length);
    const size = CLASSIC_SIZES[type];
    for (let i = 0; i < length; i++) {
      const p = offset + i * size;
      values[i] =
        type === 1 || type === CHAR
          ? view.getInt8(p)
          : type === 3
            ? view.getInt16(p)
            : type === 4
              ? view.getInt32(p)
              : type === 5
                ? view.getFloat32(p)
                : view.getFloat64(p);
    }
    return values;
  };
  const attributeList = () => {
    const attributes: Attributes = {};
    int(); // NC_ATTRIBUTE or ABSENT
    const attributeCount = count(ATTRIBUTE_BYTES, "attributes");
    for (let i = 0; i < attributeCount; i++) {
      const key = text();
      const type = typeCode();
      const size = CLASSIC_SIZES[type];
      const length = count(size, "attribute values");
      attributes[key] =
        type === CHAR
          ? new TextDecoder()
              .decode(bytes.subarray(at, at + length))
              .replace(/\0+$/, "")
          : Array.from(read(type, length, at));
      padded(length * size);
    }
    return attributes;
  };

  let records = int();
  if (records < STREAMING) {
    throw new Error(`It declares ${records} records.`);
  }
  int(); // NC_DIMENSION or ABSENT
  const dimensions: { name: string; length: number }[] = [];
  const dimensionCount = count(DIMENSION_BYTES, "dimensions");
  for (let i = 0; i < dimensionCount; i++) {
    const dimension = text();
    const length = int();
    if (length < 0) {
      throw new Error(`Its dimension ${dimension} has the length ${length}.`);
    }
    dimensions.push({ name: dimension, length });
  }
  const attributes = attributeList();
  int(); // NC_VARIABLE or ABSENT
  const variableCount = count(VARIABLE_BYTES, "variables");
  const headers: {
    key: string;
    shape: number[];
    names: string[];
    attributes: Attributes;
    type: number;
    begin: number;
    record: boolean;
  }[] = [];
  for (let v = 0; v < variableCount; v++) {
    const key = text();
    const ids = Array.from({ length: count(4, "dimensions") }, int);
    const unknown = ids.find((id) => !(id >= 0 && id < dimensions.length));
    if (unknown !== undefined) {
      throw new Error(`Its variable ${key} has no dimension ${unknown}.`);
    }
    const shape = ids.map((id) => dimensions[id].length);
    // A record variable has the unlimited dimension, of length 0, first.
    if (shape.slice(1).includes(0)) {
      throw new Error(`Its variable ${key} has the record dimension inside.`);
    }
    const variableAttributes = attributeList();
    const type = typeCode();
    int(); // vsize, which the shape gives
    let begin: number;
    if (version === 2) {
      need(8);
      begin = Number(view.getBigInt64(at));
      at += 8;
    } else begin = int();
    headers.push({
      key,
      shape,
      names: ids.map((id) => dimensions[id].name),
      attributes: variableAttributes,
      type,
      begin,
      record: shape[0] === 0,
    });
  }

  // The records interleave the record variables, each padded to 4 bytes but
  // when it is the only one.
  const recordVariables = headers.filter((v) => v.record);
  const sliceCount = (shape: number[]) =>
    shape.slice(1).reduce((a, b) => a * b, 1);
  const sliceBytes = (v: (typeof headers)[number]) =>
    sliceCount(v.shape) * CLASSIC_SIZES[v.type];
  const recordSize =
    recordVariables.length === 1
      ? sliceBytes(recordVariables[0])
      : recordVariables.reduce(
          (sum, v) => sum + Math.ceil(sliceBytes(v) / 4) * 4,
          0,
        );
  if (records === STREAMING) {
    records =
      recordVariables.length && recordSize > 0
        ? Math.max(
            Math.floor((bytes.length - recordVariables[0].begin) / recordSize),
            0,
          )
        : 0;
  }

  const variables = new Map<string, NetcdfVariable>();
  for (const {
    key,
    shape,
    names,
    attributes,
    type,
    begin,
    record,
  } of headers) {
    if (record) shape[0] = records;
    const size = CLASSIC_SIZES[type];
    const inner = sliceCount(shape);
    const stride = record ? recordSize : inner * size;
    const layers = shape.length ? shape[0] : 1;
    // Where its last value ends, which must be in the file.
    const end = begin + (layers - 1) * stride + inner * size;
    if (layers > 0 && inner > 0 && !(begin >= 0 && end <= bytes.length)) {
      throw new Error(`The values of its variable ${key} run past its end.`);
    }
    variables.set(key, {
      shape,
      dimensions: names,
      defaultFill: CLASSIC_FILLS[type],
      attributes,
      read: (k) => {
        if (k !== undefined) {
          if (!(Number.isInteger(k) && k >= 0 && k < layers && shape.length)) {
            throw new Error(`${name}: ${key} has no index ${k}.`);
          }
          return read(type, inner, begin + k * stride);
        }
        if (!record) return read(type, inner * layers, begin);
        const values = new Float64Array(inner * records);
        for (let r = 0; r < records; r++) {
          values.set(read(type, inner, begin + r * stride), r * inner);
        }
        return values;
      },
    });
  }
  return { name, attributes, variables };
};

/**
 * Calls `visit` with the netCDF file of `input`, which stays readable until
 * `visit` settles. Classic netCDF is read as it is; netCDF-4 is HDF5, read
 * with the optional peer dependency `h5wasm`.
 */
export const withNetcdf = async <T>(
  input: Input,
  visit: (file: Netcdf) => T | Promise<T>,
): Promise<T> => {
  const content = await readInput(input);
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  if (HDF5_SIGNATURE.every((b, i) => bytes[i] === b)) {
    return withHdf5(input.name, bytes, visit);
  }
  const cdf = bytes[0] === 0x43 && bytes[1] === 0x44 && bytes[2] === 0x46;
  if (cdf && bytes[3] === 5) {
    throw new Error(`${input.name} is CDF-5, which is not supported.`);
  }
  if (!(cdf && (bytes[3] === 1 || bytes[3] === 2))) {
    throw new Error(`${input.name} is not a netCDF file.`);
  }
  let file: Netcdf;
  try {
    file = classicOf(input.name, bytes);
  } catch (error) {
    throw errorFrom(
      `${input.name} is not a readable netCDF file: ${(error as Error).message}`,
      error,
    );
  }
  return visit(file);
};

/** The number attribute `key`, or `undefined`. */
export const numberAttribute = (attributes: Attributes, key: string) => {
  const value = attributes[key];
  return typeof value === "string" ? undefined : value?.[0];
};

/** The number attribute `key`, all its values; none when it is a string. */
const numbersAttribute = (attributes: Attributes, key: string) => {
  const value = attributes[key];
  return typeof value === "string" ? [] : (value ?? []);
};

/**
 * `raw` values of `variable` unpacked as CF says: missing (NaN) where equal
 * to the fill value, its type's default without `_FillValue`, or to one of
 * `missing_value`, and outside `valid_range` (or `valid_min`, `valid_max`);
 * then `scale_factor` and `add_offset` applied.
 */
export const unpack = (
  variable: NetcdfVariable,
  raw: ArrayLike<number>,
): Float64Array => {
  const { attributes } = variable;
  const fill =
    numberAttribute(attributes, "_FillValue") ?? variable.defaultFill;
  const missing = numbersAttribute(attributes, "missing_value");
  const range = numbersAttribute(attributes, "valid_range");
  const min =
    range.length === 2
      ? range[0]
      : (numberAttribute(attributes, "valid_min") ?? -Infinity);
  const max =
    range.length === 2
      ? range[1]
      : (numberAttribute(attributes, "valid_max") ?? Infinity);
  const scale = numberAttribute(attributes, "scale_factor") ?? 1;
  const offset = numberAttribute(attributes, "add_offset") ?? 0;
  return Float64Array.from(raw, (v) =>
    v === fill || missing.includes(v) || v < min || v > max
      ? NaN
      : v * scale + offset,
  );
};
