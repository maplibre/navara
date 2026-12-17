/**
 * Whatever a Zarr group declares, `loadTimeSeriesFlood` resolves or rejects
 * with an Error, and what it allocates stays within what its bounds on the
 * declared sizes allow: no single array beyond the largest one a series
 * within them needs, no more chunk values requested at once than its
 * concurrent tiles hold, and in all no more than those bounds allow plus a
 * share of the bytes stored.
 *
 * The bounds are scaled down (the loader takes them as a parameter) so that
 * the checks run on small stores; every check compares with the same
 * bounds. The stores declare every array the loader reads, with shapes and
 * chunk shapes mostly small, some at or far beyond the bounds, and chunk
 * shapes that differ between arrays. Their chunks are absent, or constant
 * wet values compressed with gzip to a few bytes each.
 */
import { gzipSync } from "node:zlib";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { loadTimeSeriesFloodWithin, type LoadBounds } from "./series";
import { withAllocationLimit } from "./testing/allocation";

const SLOW = { timeout: 60_000 };
/** The loader's concurrent tile reads. */
const CONCURRENCY = 16;
/** What the loader itself and zarrita take whatever the store declares. */
const FIXED = 1 << 18;
/** Where the guard stops a load, far beyond every bound checked. */
const RUNAWAY = 1 << 29;
/** Bytes allocated per byte stored, at most. */
const PER_STORED = 64;

/**
 * Two regimes of scaled bounds: many small tiles, the shape of a store that
 * floods the wet-cell list; and few tiles over many frames, the shape of
 * one whose arrays are chunked unlike the water level.
 */
const BOUNDS: LoadBounds[] = [
  {
    tiles: 1 << 10,
    tileValues: 1 << 8,
    frames: 1 << 3,
    windowCells: 1 << 4,
    axis: 1 << 14,
  },
  {
    tiles: 1 << 10,
    tileValues: 1 << 12,
    frames: 1 << 7,
    windowCells: 1 << 6,
    axis: 1 << 10,
  },
];

/** The largest single array a series within `b` needs: a chunk, a texture, an axis. */
const largestArray = (b: LoadBounds) =>
  8 * Math.max(b.tileValues, 2048 * (b.frames + 1) * 2, b.axis) + FIXED;

/** All that a load within `b` allocates, besides what the bytes stored decode to. */
const allocationsWithin = (b: LoadBounds, arrays: number) =>
  // Every tile of every array read, and every frame of the textures.
  4 * arrays * b.tiles * b.tileValues * 8 +
  2048 * (b.frames + 1) * 64 +
  b.axis * 3 * 16 +
  4 * FIXED;

/** Which chunks are stored: none, the first only, or all. */
type Presence = "none" | "first" | "all";
type ArraySpec = { shape: number[]; chunks: number[]; present: Presence };

/** A dimension: small, near a bound, or far beyond it. */
const dimension = (b: LoadBounds) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 4 }) },
    {
      weight: 2,
      arbitrary: fc.constantFrom(Math.sqrt(b.tileValues), b.tileValues),
    },
    { weight: 1, arbitrary: fc.constantFrom(b.axis, b.axis * 2, 1 << 22) },
  );

const frames = (b: LoadBounds) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }) },
    { weight: 2, arbitrary: fc.constantFrom(b.frames, b.frames + 1, 1 << 17) },
  );

/** A chunk length along a dimension of `size`: small, the whole, or a power of two. */
const chunk = (size: number, b: LoadBounds) =>
  fc.oneof(
    fc.integer({ min: 1, max: 4 }),
    fc.constant(size),
    fc.constantFrom(Math.sqrt(b.tileValues), b.tileValues, 1 << 13),
  );

const presence = fc.constantFrom<Presence>("none", "first", "all");

const store = (b: LoadBounds) =>
  fc
    .record({ f: frames(b), r: dimension(b), c: dimension(b) })
    .chain(({ f, r, c }) => {
      const grid = (timed: boolean): fc.Arbitrary<ArraySpec> =>
        fc.record({
          shape: fc.constant(timed ? [f, r, c] : [r, c]),
          chunks: timed
            ? fc.tuple(chunk(f, b), chunk(r, b), chunk(c, b))
            : fc.tuple(chunk(r, b), chunk(c, b)),
          present: presence,
        });
      const timedOrNot = fc.boolean().chain((timed) => grid(timed));
      // Mostly a whole axis per chunk, as converters write them.
      const axisChunk = (size: number) =>
        fc.oneof({ weight: 4, arbitrary: fc.constant(size) }, chunk(size, b));
      return fc.record({
        f: fc.constant(f),
        r: fc.constant(r),
        c: fc.constant(c),
        level: grid(true),
        distance: fc.option(grid(true), { nil: undefined }),
        ground: fc.option(timedOrNot, { nil: undefined }),
        flow: fc.option(fc.tuple(timedOrNot, timedOrNot), { nil: undefined }),
        properties: fc.array(timedOrNot, { maxLength: 2 }),
        timeChunk: axisChunk(f),
        latChunk: axisChunk(r),
        lngChunk: axisChunk(c),
      });
    });

type StoreSpec =
  ReturnType<typeof store> extends fc.Arbitrary<infer T> ? T : never;

const json = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

const arrayJson = (
  shape: number[],
  chunks: number[],
  dataType: string,
  attributes: Record<string, unknown> = {},
) =>
  json({
    zarr_format: 3,
    node_type: "array",
    shape,
    data_type: dataType,
    chunk_grid: { name: "regular", configuration: { chunk_shape: chunks } },
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    codecs: [
      { name: "bytes", configuration: { endian: "little" } },
      { name: "gzip", configuration: { level: 1 } },
    ],
    fill_value: "NaN",
    attributes,
  });

/** Chunks of more values than this are left absent rather than built. */
const MAX_BUILT = 1 << 16;

/**
 * The store of `spec`, which serves the same compressed constant chunk at
 * every key of an array whose chunks are present; counts the chunk values
 * requested and not yet answered, and the bytes it serves.
 */
const buildStore = (spec: StoreSpec) => {
  const files = new Map<string, Uint8Array>();
  const chunkOf = new Map<
    string,
    { values: number; body?: Uint8Array; firstOnly: boolean }
  >();
  const add = (
    name: string,
    array: ArraySpec,
    dataType = "float32",
    value = 10,
  ) => {
    files.set(
      `/${name}/zarr.json`,
      arrayJson(array.shape, array.chunks, dataType),
    );
    const values = array.chunks.reduce((a, b) => a * b, 1);
    chunkOf.set(`/${name}/c/`, {
      values,
      firstOnly: array.present === "first",
      body:
        array.present !== "none" && values <= MAX_BUILT
          ? gzipSync(
              new Uint8Array(new Float32Array(values).fill(value).buffer),
            )
          : undefined,
    });
  };
  const axis = (
    name: string,
    size: number,
    chunkSize: number,
    units?: string,
  ) => {
    files.set(
      `/${name}/zarr.json`,
      arrayJson([size], [chunkSize], "float64", units ? { units } : {}),
    );
    // Only small axes are stored; a larger one is absent, its values the fill.
    if (size > MAX_BUILT) return;
    for (let i = 0; i * chunkSize < size; i++) {
      files.set(
        `/${name}/c/${i}`,
        gzipSync(
          new Uint8Array(
            Float64Array.from(
              { length: chunkSize },
              (_, j) => (i * chunkSize + j) * 0.001,
            ).buffer,
          ),
        ),
      );
    }
  };
  axis("time", spec.f, spec.timeChunk, "hours since 2024-01-01");
  axis("lat", spec.r, spec.latChunk);
  axis("lon", spec.c, spec.lngChunk);
  add("water_level", spec.level);
  const attributes: Record<string, unknown> = { properties: [] as string[] };
  if (spec.distance) {
    add("distance", spec.distance, "float32", -100);
    attributes.signed_distance = "distance";
  }
  if (spec.ground) {
    add("ground", spec.ground, "float32", 5);
    attributes.ground = "ground";
  }
  if (spec.flow) {
    add("flow_east", spec.flow[0], "float32", 1);
    add("flow_north", spec.flow[1], "float32", 1);
    attributes.flow = ["flow_east", "flow_north"];
  }
  spec.properties.forEach((array, i) => {
    add(`p${i}`, array);
    (attributes.properties as string[]).push(`p${i}`);
  });
  files.set(
    "/zarr.json",
    json({ zarr_format: 3, node_type: "group", attributes }),
  );

  const counts = { stored: 0, requested: 0, mostRequested: 0 };
  return {
    counts,
    arrays: chunkOf.size + 3,
    store: {
      get: async (key: string) => {
        const file = files.get(key);
        const prefix = key.slice(0, key.indexOf("/c/", 1) + 3);
        const chunk = file ? undefined : chunkOf.get(prefix);
        if (chunk) {
          counts.requested += chunk.values;
          counts.mostRequested = Math.max(
            counts.mostRequested,
            counts.requested,
          );
          // Answered after the reads started with it.
          await Promise.resolve();
          counts.requested -= chunk.values;
        }
        const first = /\/c\/(0\/)*0$/.test(key);
        const bytes =
          file ??
          (chunk && (!chunk.firstOnly || first) ? chunk.body : undefined);
        counts.stored += bytes?.length ?? 0;
        return bytes;
      },
    },
  };
};

const none = {
  distance: undefined,
  ground: undefined,
  flow: undefined,
  properties: [],
};
/**
 * Stores each regime must run, besides the generated ones: a series that
 * loads; water filling a grid of many tiles, which the loader must refuse
 * before it holds every wet cell; and a property chunked across the grid
 * over many frames, which it must refuse before reading a tile of it.
 */
const EXAMPLES: StoreSpec[][] = [
  [
    {
      ...none,
      f: 2,
      r: 4,
      c: 4,
      level: { shape: [2, 4, 4], chunks: [2, 4, 4], present: "first" },
      timeChunk: 2,
      latChunk: 4,
      lngChunk: 4,
    },
    {
      ...none,
      f: 1,
      r: 512,
      c: 512,
      level: { shape: [1, 512, 512], chunks: [1, 16, 16], present: "all" },
      timeChunk: 1,
      latChunk: 256,
      lngChunk: 256,
    },
  ],
  [
    {
      ...none,
      f: 128,
      r: 64,
      c: 64,
      level: { shape: [128, 64, 64], chunks: [128, 4, 8], present: "first" },
      properties: [
        { shape: [128, 64, 64], chunks: [1, 64, 64], present: "none" },
      ],
      timeChunk: 128,
      latChunk: 64,
      lngChunk: 64,
    },
  ],
];

describe("loadTimeSeriesFlood given any declared sizes", () => {
  for (const [regime, b] of BOUNDS.entries()) {
    it(
      `resolves or rejects with an Error, within its bounds' allocations (regime ${regime})`,
      SLOW,
      async () => {
        // Reachability: some loads go through, some are refused.
        const outcomes = { loaded: 0, refused: 0 };
        await fc.assert(
          fc.asyncProperty(store(b), async (spec) => {
            const { store: zarrStore, counts, arrays } = buildStore(spec);
            const total = allocationsWithin(b, arrays);
            const { largest, allocated, error } = await withAllocationLimit(
              largestArray(b),
              () =>
                loadTimeSeriesFloodWithin({ store: zarrStore }, undefined, b),
              // Stops a run away load early; the bound is checked below.
              { total: RUNAWAY },
            );
            if (error === undefined) outcomes.loaded++;
            else if (error instanceof Error) outcomes.refused++;
            expect({
              error: error === undefined || error instanceof Error,
              largest: largest <= largestArray(b),
              allocated: allocated <= total + PER_STORED * counts.stored,
              requestedAtOnce:
                counts.mostRequested <= CONCURRENCY * b.tileValues,
              message: error instanceof Error ? error.message : String(error),
            }).toMatchObject({
              error: true,
              largest: true,
              allocated: true,
              requestedAtOnce: true,
            });
          }),
          {
            seed: 7,
            numRuns: 300,
            examples: EXAMPLES[regime].map((example) => [example]),
          },
        );
        expect(outcomes.loaded).toBeGreaterThan(0);
        expect(outcomes.refused).toBeGreaterThan(0);
      },
    );
  }
});
