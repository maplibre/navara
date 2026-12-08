// @vitest-environment node
// The allocation guard replaces the global typed array constructors, which
// jsdom's realm would not see.
import fc from "fast-check";
import * as h5wasm from "h5wasm";
import { describe, expect, it, vi } from "vitest";

import {
  AllocationLimitError,
  classic,
  rawClassic,
  withAllocationLimit,
} from "../testing/netcdfFiles";

import { unpack, withNetcdf, type Netcdf } from "./netcdf";

/** Reads every value of `file` as the converters do: whole and by index. */
const readAll = (file: Netcdf) => {
  for (const variable of file.variables.values()) {
    unpack(variable, variable.read());
    if (!variable.shape.length) continue;
    for (let k = 0; k < Math.min(variable.shape[0], 3); k++) variable.read(k);
  }
};

/** `bytes` with zeros after them up to `length`. */
const padTo = (bytes: Uint8Array, length: number) => {
  const out = new Uint8Array(Math.max(bytes.length, length));
  out.set(bytes);
  return out;
};

/**
 * Reads `bytes` as the file `name` with no allocation over `k` times its
 * size, resolving to what it threw.
 */
const readBounded = async (name: string, bytes: Uint8Array, k: number) => {
  const { largest, error } = await withAllocationLimit(
    k * bytes.length,
    async () => {
      await withNetcdf({ name, read: () => bytes }, readAll);
    },
  );
  return { largest, error };
};

const MAX = 0x7fffffff;

/**
 * A file declaring the largest count is refused with an error naming it,
 * before anything that count sizes is allocated: what is allocated grows
 * with the file, not with what it declares.
 */
describe("classic netCDF declaring more than it holds", () => {
  // Header fields after the magic: numrecs, the dimension list, the global
  // attribute list and the variable list (NC_DIMENSION 10, NC_VARIABLE 11,
  // NC_ATTRIBUTE 12; 6 is double).
  const cases: [string, Uint8Array][] = [
    ["dimension count", rawClassic(0, 10, MAX)],
    [
      "dimension length",
      rawClassic(0, 10, 1, "x", MAX, 0, 0, 11, 1, "v", 1, 0, 0, 0, 6, 8, 96),
    ],
    ["name length", rawClassic(0, 10, 1, MAX)],
    ["attribute count", rawClassic(0, 0, 0, 12, MAX)],
    ["attribute value count", rawClassic(0, 0, 0, 12, 1, "a", 6, MAX)],
    ["variable count", rawClassic(0, 0, 0, 0, 0, 11, MAX)],
    ["variable rank", rawClassic(0, 0, 0, 0, 0, 11, 1, "v", MAX)],
    [
      "record count",
      rawClassic(MAX, 10, 1, "t", 0, 0, 0, 11, 1, "v", 1, 0, 0, 0, 6, 8, 96),
    ],
    [
      "data offset",
      rawClassic(0, 10, 1, "x", 1, 0, 0, 11, 1, "v", 1, 0, 0, 0, 6, 8, MAX),
    ],
    ["type code", rawClassic(0, 0, 0, 12, 1, "a", 7, 1, 0)],
  ];

  it.each(cases)("refuses the largest %s", async (_, header) => {
    const bytes = padTo(header, 100);
    const { largest, error } = await readBounded("huge.nc", bytes, 64);
    expect(error).not.toBeInstanceOf(AllocationLimitError);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).constructor).toBe(Error);
    expect((error as Error).message).toContain("huge.nc");
    expect(largest).toBeLessThanOrEqual(64 * bytes.length);
  });
});

/** Classic files of the kinds the converters read: a mesh over time and a grid. */
const FILES: [string, Uint8Array][] = [
  [
    "mesh.sww",
    classic(
      [
        ["number_of_volumes", 2],
        ["number_of_vertices", 3],
        ["number_of_points", 4],
        ["number_of_timesteps", 0],
      ],
      3,
      [
        {
          name: "x",
          dimensions: ["number_of_points"],
          type: 5,
          data: [0, 1, 1, 0],
        },
        {
          name: "volumes",
          dimensions: ["number_of_volumes", "number_of_vertices"],
          type: 4,
          data: [0, 1, 2, 0, 2, 3],
        },
        {
          name: "time",
          dimensions: ["number_of_timesteps"],
          type: 6,
          data: [0, 60, 120],
          attributes: { units: "seconds" },
        },
        {
          name: "stage",
          dimensions: ["number_of_timesteps", "number_of_points"],
          type: 5,
          data: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
          attributes: { _FillValue: [-9999] },
        },
      ],
      { starttime: [30] },
    ),
  ],
  [
    "grid.nc",
    classic(
      [
        ["y", 3],
        ["x", 4],
      ],
      0,
      [
        { name: "x", dimensions: ["x"], type: 6, data: [0, 1, 2, 3] },
        { name: "y", dimensions: ["y"], type: 6, data: [0, 1, 2] },
        {
          name: "z",
          dimensions: ["y", "x"],
          type: 3,
          data: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, -1],
          attributes: { scale_factor: [0.5], _FillValue: [-1] },
        },
      ],
    ),
  ],
];

/**
 * A corrupted classic file never crashes the reader: it reads, or fails with
 * an Error naming the file, quickly and allocating no more than its size
 * bounds.
 */
describe("classic netCDF with corrupted bytes", () => {
  it("reads or names the file, within bounds", async () => {
    for (const [name, bytes] of FILES) {
      // The intact file reads.
      expect((await readBounded(name, bytes, 8)).error).toBeUndefined();
    }
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FILES),
        fc.array(fc.record({ at: fc.nat(), value: fc.nat(255) }), {
          maxLength: 6,
        }),
        fc.option(fc.nat(), { nil: undefined }),
        async ([name, intact], flips, cut) => {
          const bytes = intact.slice(
            0,
            cut === undefined ? undefined : cut % (intact.length + 1),
          );
          for (const { at, value } of flips) {
            if (bytes.length) bytes[at % bytes.length] = value;
          }
          const start = performance.now();
          const { error } = await readBounded(
            name,
            bytes,
            8 + 4096 / Math.max(bytes.length, 1),
          );
          expect(performance.now() - start).toBeLessThan(1000);
          if (error === undefined) return;
          expect((error as Error).constructor).toBe(Error);
          expect((error as Error).message).toContain(name);
        },
      ),
      { seed: 42, numRuns: 400 },
    );
  });
});

/**
 * standard: CF 1.11 §2.5.1 (missing data, valid range, fill value) and the
 * netCDF default fill values it falls back to.
 * ref: https://cfconventions.org/Data/cf-conventions/cf-conventions-1.11/cf-conventions.html#missing-data
 * ref: https://docs.unidata.ucar.edu/netcdf-c/current/file_format_specifications.html
 */
describe("unpack", () => {
  const FLOAT_FILL = Math.fround(9.969209968386869e36);
  const bytes = classic(
    [
      ["n", 8],
      ["m", 2],
    ],
    0,
    [
      {
        name: "both",
        dimensions: ["n"],
        type: 5,
        data: [-9999, -1, -2, 101, -0.5, 5, 50, 100],
        attributes: {
          _FillValue: [-9999],
          missing_value: [-1, -2],
          valid_range: [0, 100],
        },
      },
      {
        name: "bounds",
        dimensions: ["n"],
        type: 6,
        data: [-1, 0, 10, 11, 5, 5, 5, 5],
        attributes: { valid_min: [0], valid_max: [10] },
      },
      {
        name: "packed",
        dimensions: ["m"],
        type: 3,
        data: [20, 8],
        attributes: { scale_factor: [0.5], valid_max: [10] },
      },
      { name: "float", dimensions: ["m"], type: 5, data: [FLOAT_FILL, 2] },
      {
        name: "double",
        dimensions: ["m"],
        type: 6,
        data: [9.969209968386869e36, 1],
      },
      { name: "short", dimensions: ["m"], type: 3, data: [-32767, 3] },
      { name: "byte", dimensions: ["m"], type: 1, data: [-127, 5] },
      {
        name: "byteFill",
        dimensions: ["m"],
        type: 1,
        data: [-127, 5],
        attributes: { _FillValue: [-127] },
      },
    ],
  );

  const values = (name: string) =>
    withNetcdf({ name: "missing.nc", read: () => bytes }, ({ variables }) => {
      const variable = variables.get(name);
      if (!variable) throw new Error(`no ${name}`);
      return Array.from(unpack(variable, variable.read()));
    });

  it("reads missing_value, every one of them, beside _FillValue", async () => {
    expect(await values("both")).toEqual([NaN, NaN, NaN, NaN, NaN, 5, 50, 100]);
  });

  it("reads values outside valid_min and valid_max as missing", async () => {
    expect(await values("bounds")).toEqual([NaN, 0, 10, NaN, 5, 5, 5, 5]);
  });

  it("compares the valid range with the packed values", async () => {
    expect(await values("packed")).toEqual([NaN, 4]);
  });

  it("reads the default fill value of the type without _FillValue", async () => {
    expect(await values("float")).toEqual([NaN, 2]);
    expect(await values("double")).toEqual([NaN, 1]);
    expect(await values("short")).toEqual([NaN, 3]);
  });

  it("keeps every byte value without _FillValue, as bytes have no default fill", async () => {
    expect(await values("byte")).toEqual([-127, 5]);
    expect(await values("byteFill")).toEqual([NaN, 5]);
  });

  it("keeps every unsigned byte value of netCDF-4 without _FillValue", async () => {
    const { FS } = await h5wasm.ready;
    const file = new h5wasm.File("/ubyte.nc", "w");
    file.create_dataset({ name: "u8", data: new Uint8Array([255, 3]) });
    file.create_dataset({ name: "i8", data: new Int8Array([-127, 4]) });
    file.close();
    const bytes = FS.readFile("/ubyte.nc") as Uint8Array;
    FS.unlink("/ubyte.nc");
    const read = (name: string) =>
      withNetcdf(
        { name: "ubyte.nc", read: () => bytes.slice() },
        ({ variables }) => {
          const variable = variables.get(name);
          if (!variable) throw new Error(`no ${name}`);
          return Array.from(unpack(variable, variable.read()));
        },
      );
    expect(await read("u8")).toEqual([255, 3]);
    expect(await read("i8")).toEqual([-127, 4]);
  });
});

describe("a netCDF-4 file that opens but fails to read", () => {
  /** A netCDF-4 file of one variable `x`. */
  const hdf5File = async () => {
    const { FS } = await h5wasm.ready;
    const file = new h5wasm.File("/broken.nc", "w");
    file.create_dataset({ name: "x", data: new Float32Array([1, 2]) });
    file.close();
    const bytes = FS.readFile("/broken.nc") as Uint8Array;
    FS.unlink("/broken.nc");
    return bytes;
  };
  const failing = (error: string) => () => {
    throw new Error(error);
  };

  it.each([
    ["listing its variables", h5wasm.File.prototype, "keys"],
    ["opening a variable", h5wasm.File.prototype, "get"],
    ["reading a variable by index", h5wasm.Dataset.prototype, "slice"],
  ] as const)(
    "names the file when %s fails in h5wasm",
    async (_, prototype, method) => {
      const bytes = await hdf5File();
      const target = prototype as unknown as Record<string, () => unknown>;
      const spy = vi
        .spyOn(target, method)
        .mockImplementation(failing("H5 call failed"));
      try {
        await expect(
          withNetcdf(
            { name: "broken.nc", read: () => bytes.slice() },
            ({ variables }) => variables.get("x")?.read(0),
          ),
        ).rejects.toThrow(/^broken\.nc: .*H5 call failed/);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("leaves an error of the code reading the file as it is", async () => {
    const bytes = await hdf5File();
    await expect(
      withNetcdf({ name: "broken.nc", read: () => bytes.slice() }, () => {
        throw new Error("the converter's own error");
      }),
    ).rejects.toThrow(/^the converter's own error$/);
  });
});
