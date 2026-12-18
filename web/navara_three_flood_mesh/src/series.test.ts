import v8 from "node:v8";
import vm from "node:vm";

import { DataUtils } from "three";
import { describe, expect, it } from "vitest";

import { writeFloodZarr, type FloodFrame } from "./convert/zarr";
import { HALF_NAN, layerSize } from "./layout";
import { sampleTimeSeriesFlood } from "./sample";
import {
  decodeTimes,
  LoadLedger,
  loadTimeSeriesFlood,
  loadTimeSeriesFloodWithin,
  regularAxis,
} from "./series";
import { loadRow, nodeOf, rowCell, writeRow } from "./testing/rowSeries";

/** Its many cases take seconds; the default 5 s fails it on a loaded machine. */
const SLOW = { timeout: 30_000 };

describe("decodeTimes", () => {
  it("decodes CF units with a zoned reference", () => {
    expect(
      decodeTimes([0, 90], "minutes since 2024-10-20T21:00:00Z").map((d) =>
        d.toISOString(),
      ),
    ).toEqual(["2024-10-20T21:00:00.000Z", "2024-10-20T22:30:00.000Z"]);
  });

  it("reads a reference without a zone as UTC", () => {
    expect(decodeTimes([1], "hours since 2024-10-20 21:00:00")[0]).toEqual(
      new Date("2024-10-20T22:00:00Z"),
    );
    expect(decodeTimes([2], "days since 2024-10-20")[0]).toEqual(
      new Date("2024-10-22T00:00:00Z"),
    );
  });

  it("rejects times that do not increase", () => {
    expect(() => decodeTimes([0, 0], "hours since 2024-01-01")).toThrow(
      /must increase/,
    );
    expect(() => decodeTimes([1, 0], "hours since 2024-01-01")).toThrow(
      /must increase/,
    );
  });

  it("rejects units it cannot read", () => {
    expect(() => decodeTimes([0], "fortnights since 2024-01-01")).toThrow();
    expect(() => decodeTimes([0], undefined)).toThrow();
  });
});

describe("regularAxis", () => {
  it("accepts a descending axis", () => {
    expect(regularAxis([35.9, 35.8, 35.7])).toEqual({
      start: 35.9,
      step: expect.closeTo(-0.1),
    });
  });

  it("accepts float32 rounding at fine spacing", () => {
    const values = Float32Array.from(
      { length: 1000 },
      (_, i) => 139.7 + i * 1e-4,
    );
    const axis = regularAxis(values, 2 ** -24);
    expect(axis.step).toBeCloseTo(1e-4, 8);
    expect(() => regularAxis(values)).toThrow();
  });

  it("rejects uneven spacing", () => {
    expect(() => regularAxis([0, 1, 3])).toThrow();
  });

  it("rejects an axis of one value, whose spacing it cannot tell", () => {
    expect(() => regularAxis([35])).toThrow(/at least 2/);
  });
});

/**
 * A Zarr v2 store with a null fill value over a 4 × 4 grid of 0.001° cells
 * in one frame, of which only the water levels of `chunks` (2 × 2 cells
 * each) are written.
 */
const v2Store = (chunks: Record<string, number[]>) => {
  const store = new Map<string, Uint8Array>();
  const json = (key: string, value: unknown) =>
    store.set(key, new TextEncoder().encode(JSON.stringify(value)));
  const array = (
    name: string,
    shape: number[],
    dtype: "<f4" | "<f8",
    attrs: Record<string, unknown>,
    data: Record<string, number[]>,
    chunkShape = shape,
  ) => {
    json(`/${name}/.zarray`, {
      zarr_format: 2,
      shape,
      chunks: chunkShape,
      dtype,
      compressor: null,
      fill_value: null,
      order: "C",
      filters: null,
    });
    json(`/${name}/.zattrs`, attrs);
    for (const [key, values] of Object.entries(data)) {
      const typed =
        dtype === "<f8" ? Float64Array.from(values) : Float32Array.from(values);
      store.set(`/${name}/${key}`, new Uint8Array(typed.buffer));
    }
  };
  json("/.zgroup", { zarr_format: 2 });
  array("time", [1], "<f8", { units: "hours since 2024-01-01" }, { 0: [0] });
  array("lat", [4], "<f8", {}, { 0: [35.0005, 35.0015, 35.0025, 35.0035] });
  array("lon", [4], "<f8", {}, { 0: [139.0005, 139.0015, 139.0025, 139.0035] });
  array("water_level", [1, 4, 4], "<f4", {}, chunks, [1, 2, 2]);
  return store;
};

describe("loadTimeSeriesFlood", () => {
  it("reads a chunk missing from a v2 store with a null fill value as dry", async () => {
    const series = await loadTimeSeriesFlood({
      store: v2Store({ "0.0.0": [10, 11, 12, 13] }),
    });
    expect(
      sampleTimeSeriesFlood(series, { lng: 139.0005, lat: 35.0005 }, 0)?.level,
    ).toBeCloseTo(10);
    expect(
      sampleTimeSeriesFlood(series, { lng: 139.0035, lat: 35.0035 }, 0),
    ).toBeUndefined();
  });

  it("rejects a signed distance not shaped like the water level", async () => {
    const store = v2Store({ "0.0.0": [10, 11, 12, 13] });
    for (const [key, value] of [...store]) {
      if (key.startsWith("/lat/")) {
        store.set(key.replace("/lat/", "/distance/"), value);
      }
    }
    await expect(
      loadTimeSeriesFlood({ store, variables: { signedDistance: "distance" } }),
    ).rejects.toThrow("distance must be shaped");
  });

  it("keeps the levels' precision far above the lowest", async () => {
    const series = await loadTimeSeriesFlood({
      store: v2Store({ "0.0.0": [0, 0.1, 400.03, 400.07] }),
    });
    expect(
      sampleTimeSeriesFlood(series, { lng: 139.0005, lat: 35.0015 }, 0)?.level,
    ).toBeCloseTo(400.03, 2);
  });
});

describe("a property missing at a wet cell", () => {
  it("stays missing there, while the dry cells past the shoreline take a value", async () => {
    // Cells 0 to 2 wet; cell 1 has neither a ground height nor a speed.
    const series = await loadRow(
      [
        {
          cells: [0, 1, 2],
          level: [10, 10, 10],
          properties: { ground: [8, NaN, 8], speed: [1, NaN, 2] },
        },
      ],
      { attributes: { ground: "ground" } },
    );
    const own = sampleTimeSeriesFlood(series, rowCell(1), 0);
    expect(own?.wet).toBe(true);
    expect(own?.properties.depth).toBeUndefined();
    expect(own?.properties.speed).toBeUndefined();
    expect(sampleTimeSeriesFlood(series, rowCell(0), 0)?.properties).toEqual(
      expect.objectContaining({ depth: 2, speed: 1 }),
    );
    // The maximum over the frames is missing there too.
    expect(
      sampleTimeSeriesFlood(series, rowCell(1), "max")?.properties.speed,
    ).toBeUndefined();
    // The dry cell past the shoreline continues its neighbour's value.
    const dry = nodeOf(series, rowCell(3));
    expect(dry).toBeGreaterThanOrEqual(0);
    expect(series.fields.get("speed")?.data[dry]).not.toBe(HALF_NAN);
  });

  it("stays missing in the frame it is missing in, not taken from another frame", async () => {
    const series = await loadRow([
      { cells: [0, 1], level: [10, 10], properties: { speed: [1, NaN] } },
      { cells: [0, 1], level: [10, 10], properties: { speed: [2, 3] } },
    ]);
    expect(series.fields.get("speed")?.frames).toBe(2);
    expect(
      sampleTimeSeriesFlood(series, rowCell(1), 0)?.properties.speed,
    ).toBeUndefined();
    expect(sampleTimeSeriesFlood(series, rowCell(1), 1)?.properties.speed).toBe(
      3,
    );
  });
});

describe("a stored depth missing at a wet cell", () => {
  // Cell 0 is the sea, whose depth is never stored; cell 2 is wet from frame
  // 1 but has a depth only from frame 2. Every wet cell has a flow, the
  // sea's faster than the land's.
  const land = { flow_east: 3, flow_north: 4 };
  const sea = { flow_east: 6, flow_north: 8 };
  const frame = (depth: number[]) => {
    const cells = depth.map((_, x) => x);
    const flow = cells.map((x) => (x === 0 ? sea : land));
    return {
      cells,
      level: cells.map(() => 10),
      properties: {
        depth,
        flow_east: flow.map((f) => f.flow_east),
        flow_north: flow.map((f) => f.flow_north),
      },
    };
  };
  const FRAMES = [
    frame([NaN, 1]),
    frame([NaN, 2, NaN]),
    frame([NaN, 1, 0.5]),
    frame([NaN, 1, 0.5]),
  ];

  it("gives no speed where the depth is missing, and counts the arrival and duration from the frames with one", async () => {
    const series = await loadRow(FRAMES);
    const at = (x: number, frame: number | "max") =>
      sampleTimeSeriesFlood(series, rowCell(x), frame)?.properties;
    for (const frame of [0, 1, 2, 3, "max" as const]) {
      expect({ frame, speed: at(0, frame)?.speed }).toEqual({
        frame,
        speed: undefined,
      });
    }
    expect(at(0, "max")).not.toHaveProperty("arrival");
    expect(at(0, "max")).not.toHaveProperty("duration");
    expect(at(2, 1)?.speed).toBeUndefined();
    expect(at(2, 2)?.speed).toBe(5);
    expect(at(2, "max")).toMatchObject({ arrival: 2, duration: 1 });
    expect(at(1, "max")).toMatchObject({ arrival: 0, duration: 3, speed: 5 });
    // The waves still follow the sea's own flow.
    const n = nodeOf(series, rowCell(0));
    const texel = (layerSize(series.nodes.length) + n) * 2;
    expect(
      [series.flow?.[texel], series.flow?.[texel + 1]].map((v) =>
        DataUtils.fromHalfFloat(v ?? NaN),
      ),
    ).toEqual([6, 8]);
  });

  it("does so with a depth stored without time", async () => {
    const series = await loadRow([frame([NaN, 1]), frame([NaN, 1])]);
    expect(series.fields.get("depth")?.frames).toBe(1);
    const sea = sampleTimeSeriesFlood(series, rowCell(0), 1)?.properties;
    for (const name of ["speed", "arrival", "duration"]) {
      expect(sea).not.toHaveProperty(name);
    }
    expect(sampleTimeSeriesFlood(series, rowCell(1), 1)?.properties).toEqual(
      expect.objectContaining({ speed: 5, arrival: 0, duration: 1 }),
    );
  });

  it("leaves a stored speed and arrival as stored", async () => {
    const series = await loadRow(
      FRAMES.map((f) => ({
        ...f,
        properties: {
          ...f.properties,
          speed: f.cells.map(() => 7),
          arrival: f.cells.map(() => 0.25),
        },
      })),
    );
    expect(sampleTimeSeriesFlood(series, rowCell(0), 1)?.properties).toEqual(
      expect.objectContaining({ speed: 7, arrival: 0.25 }),
    );
  });
});

describe("a depth derived from the ground", () => {
  it("leaves the speed, arrival and duration of a wet cell without a ground as they are", async () => {
    const series = await loadRow(
      [
        {
          cells: [0, 1],
          level: [10, 10],
          properties: {
            ground: [NaN, 8],
            flow_east: [3, 3],
            flow_north: [4, 4],
          },
        },
        {
          cells: [0, 1],
          level: [10, 10],
          properties: {
            ground: [NaN, 8],
            flow_east: [3, 3],
            flow_north: [4, 4],
          },
        },
      ],
      { attributes: { ground: "ground" } },
    );
    const sea = sampleTimeSeriesFlood(series, rowCell(0), 0)?.properties;
    expect(sea).not.toHaveProperty("depth");
    expect(sea).toMatchObject({ speed: 5, arrival: 0, duration: 1 });
  });
});

describe("a property whose range exceeds half floats", () => {
  it("keeps its values within half-float precision", async () => {
    const series = await loadRow([
      {
        cells: [0, 1, 2],
        level: [10, 10, 10],
        properties: { volume: [0, 50_000, 100_000] },
      },
    ]);
    for (const [x, value] of [
      [0, 0],
      [1, 50_000],
      [2, 100_000],
    ]) {
      const sampled = sampleTimeSeriesFlood(series, rowCell(x), 0)?.properties
        .volume;
      // A half-float step.
      expect(Math.abs((sampled ?? NaN) - value)).toBeLessThanOrEqual(
        value * 2 ** -10,
      );
    }
  });
});

/** A store that counts its reads of the chunks under `prefix`. */
const countingStore = (
  store: Map<string, Uint8Array>,
  prefix: string,
  fail?: (read: number) => Error | undefined,
) => {
  const counted = { reads: 0 };
  return {
    counted,
    store: {
      get: async (key: string) => {
        if (key.startsWith(prefix) && !/(zarr\.json|\.z\w+)$/.test(key)) {
          const error = fail?.(counted.reads);
          counted.reads++;
          if (error) throw error;
          // Leaves the other reads in flight time to start.
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return store.get(key);
      },
    },
  };
};

/**
 * A v2 store whose arrays only declare their shapes and chunks: a few bytes
 * of metadata and no data.
 */
const declaredStore = ([frames, rows, cols]: number[], chunks: number[]) => {
  const store = new Map<string, Uint8Array>();
  const json = (key: string, value: unknown) =>
    store.set(key, new TextEncoder().encode(JSON.stringify(value)));
  const array = (name: string, shape: number[], chunkShape = shape) => {
    json(`/${name}/.zarray`, {
      zarr_format: 2,
      shape,
      chunks: chunkShape,
      dtype: "<f4",
      compressor: null,
      fill_value: null,
      order: "C",
      filters: null,
    });
  };
  json("/.zgroup", { zarr_format: 2 });
  array("time", [frames]);
  json("/time/.zattrs", { units: "hours since 2024-01-01" });
  array("lat", [rows]);
  array("lon", [cols]);
  array("water_level", [frames, rows, cols], chunks);
  return countingStore(store, "/water_level/");
};

describe("loading a store that declares more than can be shown", () => {
  it("rejects too many chunks before reading any", async () => {
    const { store, counted } = declaredStore([1, 1000, 1000], [1, 1, 1]);
    await expect(loadTimeSeriesFlood({ store })).rejects.toThrow(/chunks/);
    expect(counted.reads).toBe(0);
  });

  it("rejects a declared shape far beyond what it can allocate before allocating it", async () => {
    for (const [shape, chunks, error] of [
      [[1, 1e5, 1e5], [1, 1, 1], /chunks/],
      [[1, 1e5, 1e5], [1, 1e5, 1e5], /chunk of/],
      [[1e6, 2, 2], [1e6, 2, 2], /frames/],
      // Frames in chunks of one: every chunk of a tile is read at once.
      [[200, 1024, 1024], [1, 1024, 1024], /200 frames of 1024 × 1024/],
    ] as const) {
      const { store, counted } = declaredStore([...shape], [...chunks]);
      await expect(loadTimeSeriesFlood({ store })).rejects.toThrow(error);
      expect(counted.reads).toBe(0);
    }
  });
});

describe("loadTimeSeriesFlood and a failing or aborted read", () => {
  it("rejects when aborted while it reads the properties", async () => {
    const store = await writeRow([
      { cells: [0, 1], level: [10, 10], properties: { a: [1, 2], b: [3, 4] } },
    ]);
    const controller = new AbortController();
    const loading = loadTimeSeriesFlood({
      store,
      signal: controller.signal,
      // The distance is stored: the properties start at 6 / 8 of the work.
      onProgress: (fraction) => {
        if (fraction > 0.75) controller.abort(new Error("stopped"));
      },
    });
    await expect(loading).rejects.toThrow("stopped");
  });

  for (const [what, array] of [
    ["the stored distance", "signed_distance"],
    // The first property's statistics come before it.
    ["a property", "b"],
  ] as const) {
    it(`advances its progress within the read of ${what} over several chunks`, async () => {
      // Water at both ends of a row 40 chunks wide: the nodes lie in two of
      // its chunks.
      const data = await writeRow(
        [0, 1].map((k) => ({
          cells: [0, 5000],
          level: [10, 10 + k],
          properties: { a: [1, 2 + k], b: [3, 4 + k] },
        })),
      );
      const log: (number | "read")[] = [];
      let previous = Promise.resolve();
      // One chunk of the array after the other, each a task apart.
      const store = {
        get: async (key: string) => {
          if (!key.startsWith(`/${array}/c`)) return data.get(key);
          const read = previous.then(
            () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
          );
          previous = read;
          await read;
          log.push("read");
          return data.get(key);
        },
      };
      await loadTimeSeriesFlood({ store, onProgress: (f) => log.push(f) });
      const first = log.indexOf("read");
      const last = log.lastIndexOf("read");
      expect(last).toBeGreaterThan(first);
      expect(
        log.slice(first, last).filter((e) => typeof e === "number"),
      ).not.toEqual([]);
    });
  }

  for (const [what, properties, attributes] of [
    // Nothing over every frame to derive: the reads end the planned work.
    ["no field over every frame to derive", { rate: [1, 2] }, {}],
    // A depth stored without a value is derived from the ground after all.
    [
      "a field derived beyond its plan",
      { ground: [9, 9], depth: [NaN, NaN], rate: [1, 2] },
      { ground: "ground" },
    ],
  ] as const) {
    it(`reports 1 only after its work, with ${what}`, async () => {
      const store = await writeRow(
        [0, 1, 2].map((k) => ({
          cells: [0, 1],
          level: [10 + k, 10],
          properties: Object.fromEntries(
            Object.entries(properties).map(([name, values]) => [
              name,
              [...values],
            ]),
          ),
        })),
        { attributes },
      );
      const reported: number[] = [];
      // Aborting on 1 rejects unless 1 comes after the work's last check.
      const controller = new AbortController();
      await loadTimeSeriesFlood({
        store,
        signal: controller.signal,
        onProgress: (f) => {
          reported.push(f);
          if (f === 1) controller.abort(new Error("1 came before the end"));
        },
      });
      expect(reported.filter((f) => f >= 1)).toEqual([1]);
    });
  }

  it("plans no derivation it does not report: of a single frame, the depth", async () => {
    const store = await writeRow(
      [{ cells: [0, 1], level: [10, 10], properties: { ground: [9, 9] } }],
      { attributes: { ground: "ground" } },
    );
    const reported: number[] = [];
    await loadTimeSeriesFlood({ store, onProgress: (f) => reported.push(f) });
    expect(reported[reported.length - 1]).toBe(1);
    expect(reported[reported.length - 2]).toBeGreaterThan(0.99);
  });

  it("advances its progress during the statistics of the last stored property over every frame", async () => {
    const data = await writeRow(
      [0, 1, 2].map((k) => ({
        cells: [0, 1],
        level: [10 + k, 10],
        properties: { a: [k, 1], rate: [k, 2] },
      })),
    );
    const log: (number | "read")[] = [];
    const store = {
      get: async (key: string) => {
        log.push("read");
        return data.get(key);
      },
    };
    await loadTimeSeriesFlood({ store, onProgress: (f) => log.push(f) });
    const afterReads = log.slice(log.lastIndexOf("read") + 1);
    expect(
      afterReads.filter((e) => typeof e === "number" && e < 1).length,
    ).toBeGreaterThan(1);
  });

  it("reports 1 only at the end, even when it derives a field it did not plan", async () => {
    // A rate stored without a value is derived after all.
    const store = await writeRow(
      [0, 1, 2].map((k) => ({
        cells: [0, 1],
        level: [10 + k, 10],
        properties: { rate: [NaN, NaN] },
      })),
    );
    const reported: number[] = [];
    const series = await loadTimeSeriesFlood({
      store,
      onProgress: (f) => reported.push(f),
    });
    expect(series.fields.has("rate")).toBe(true);
    expect(reported.filter((f) => f >= 1)).toEqual([1]);
    expect(reported[reported.length - 1]).toBe(1);
  });

  it("reports its progress in rises of at least 0.5 %, but for the last, however many frames it derives", async () => {
    const store = await writeRow(
      Array.from({ length: 400 }, (_, k) => ({
        cells: [0, 1],
        level: [10 + k / 100, 10],
        properties: { a: [k, 1] },
      })),
    );
    const reported: number[] = [];
    await loadTimeSeriesFlood({ store, onProgress: (f) => reported.push(f) });
    expect(reported[reported.length - 1]).toBe(1);
    const rises = reported.slice(1, -1).map((f, i) => f - reported[i]);
    expect(rises.filter((rise) => rise < 0.005)).toEqual([]);
  });

  it("reports a failure to read the group's metadata rather than reading on without it", async () => {
    const data = await writeRow([
      { cells: [0, 1], level: [10, 10], properties: { a: [1, 2] } },
    ]);
    const failing = (path: string) => ({
      get: async (key: string) => {
        if (key === path) throw new Error("Unexpected response status 503");
        return data.get(key);
      },
    });
    await expect(
      loadTimeSeriesFlood({ store: failing("/zarr.json") }),
    ).rejects.toThrow("503");
    await expect(
      loadTimeSeriesFlood({ store: failing("/water_level/zarr.json") }),
    ).rejects.toThrow("503");
  });

  it("stops reading chunks once one fails", async () => {
    // Water at both ends of a row 40 chunks wide.
    const { store, counted } = countingStore(
      await writeRow([{ cells: [0, 5000], level: [10, 10] }]),
      "/water_level/",
      (read) => (read === 0 ? new Error("chunk failed") : undefined),
    );
    await expect(loadTimeSeriesFlood({ store })).rejects.toThrow(
      "chunk failed",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    // At most the reads already in flight when it failed, 16 at once.
    expect(counted.reads).toBeLessThanOrEqual(16);
  });
});

describe("loadTimeSeriesFlood reading a store over the network", () => {
  it("reads up to 16 chunks of an array at once, and the time, latitude and longitude together", async () => {
    // Water in every chunk of a row 40 chunks wide.
    const cells = Array.from({ length: 40 }, (_, i) => i * 128 + 5);
    const data = await writeRow([{ cells, level: cells.map(() => 10) }]);
    const inFlight = new Map<string, number>();
    const most = new Map<string, number>();
    const axes: string[] = [];
    const store = {
      get: async (key: string) => {
        if (/(zarr\.json|\.z\w+)$/.test(key)) return data.get(key);
        const name = key.split("/")[1];
        const axis = ["time", "lat", "lon"].includes(name);
        const reading = (inFlight.get(name) ?? 0) + 1;
        inFlight.set(name, reading);
        most.set(name, Math.max(most.get(name) ?? 0, reading));
        if (axis) axes.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (axis) axes.push(`end ${name}`);
        inFlight.set(name, (inFlight.get(name) ?? 0) - 1);
        return data.get(key);
      },
    };
    await loadTimeSeriesFlood({ store });
    expect(most.get("water_level")).toBe(16);
    expect(axes.slice(0, 3).sort()).toEqual([
      "start lat",
      "start lon",
      "start time",
    ]);
  });
});

describe("loading within a GPU's texture limits", () => {
  it("rejects more frames than texture layers before reading a chunk", async () => {
    const { store, counted } = countingStore(
      await writeRow([
        { cells: [0], level: [10] },
        { cells: [0], level: [11] },
      ]),
      "/water_level/",
    );
    await expect(
      loadTimeSeriesFloodWithin(
        { store },
        { maxTextureSize: 16384, maxLayers: 2 },
      ),
    ).rejects.toThrow(/2 frames, which need 3 texture layers/);
    expect(counted.reads).toBe(0);
  });

  it("loads water spread wider than the nearest-cell lookup holds, which only a colorBy needs", async () => {
    // 18 nodes take one texture row; the 3003 × 3 cells around them five.
    const store = await writeRow([{ cells: [0, 3000], level: [10, 10] }]);
    await expect(
      loadTimeSeriesFloodWithin({ store }, { maxTextureSize: 2, maxLayers: 8 }),
    ).resolves.toBeDefined();
  });

  it("rejects more nodes than texture rows", async () => {
    const store = await writeRow([{ cells: [0], level: [10] }]);
    await expect(
      loadTimeSeriesFloodWithin({ store }, { maxTextureSize: 0, maxLayers: 8 }),
    ).rejects.toThrow(/9 nodes need 1 texture rows/);
  });
});

describe("sampleTimeSeriesFlood at the edge of a grid wet to its border", () => {
  it("gives nothing just west or east of it, where the next row's cells are wet", async () => {
    const wet = [10, 11, 12, 13];
    const series = await loadTimeSeriesFlood({
      store: v2Store({
        "0.0.0": wet,
        "0.0.1": wet,
        "0.1.0": wet,
        "0.1.1": wet,
      }),
    });
    const { grid } = series;
    expect(grid.width).toBe(4);
    const lat = grid.lat0 + grid.latStep;
    for (const x of [-1, grid.width]) {
      expect(
        sampleTimeSeriesFlood(
          series,
          { lng: grid.lng0 + x * grid.lngStep, lat },
          0,
        ),
      ).toBeUndefined();
    }
  });
});

describe("loadTimeSeriesFlood's checks at their boundaries", () => {
  it("rejects a time coordinate of another length than the frames", async () => {
    const store = v2Store({ "0.0.0": [10, 11, 12, 13] });
    store.set(
      "/time/.zarray",
      new TextEncoder().encode(
        JSON.stringify({
          zarr_format: 2,
          shape: [2],
          chunks: [2],
          dtype: "<f8",
          compressor: null,
          fill_value: null,
          order: "C",
          filters: null,
        }),
      ),
    );
    await expect(loadTimeSeriesFlood({ store })).rejects.toThrow(
      "water_level must be shaped",
    );
  });

  it("loads as many frames as the texture layers hold, one fewer than them", async () => {
    const store = await writeRow([
      { cells: [0], level: [10] },
      { cells: [0], level: [11] },
    ]);
    await expect(
      loadTimeSeriesFloodWithin({ store }, { maxTextureSize: 1, maxLayers: 3 }),
    ).resolves.toBeDefined();
  });

  it("loads a group without metadata, which names no optional arrays", async () => {
    const store = v2Store({ "0.0.0": [10, 11, 12, 13] });
    store.delete("/.zgroup");
    const series = await loadTimeSeriesFlood({ store });
    expect(Object.keys(series.properties).sort()).toEqual([
      "arrival",
      "duration",
    ]);
  });

  it("accepts an axis of two values", () => {
    expect(regularAxis([1, 2])).toEqual({ start: 1, step: 1 });
  });
});

describe("a property spanning both signs beyond half floats", () => {
  it("keeps its values within half-float precision", async () => {
    const series = await loadRow([
      {
        cells: [0, 1, 2],
        level: [10, 10, 10],
        properties: { flux: [-100_000, 0, 100_000] },
      },
    ]);
    for (const [x, value] of [
      [0, -100_000],
      [1, 0],
      [2, 100_000],
    ]) {
      const sampled = sampleTimeSeriesFlood(series, rowCell(x), 0)?.properties
        .flux;
      // A half-float step of the value above the minimum.
      expect(Math.abs((sampled ?? NaN) - value)).toBeLessThanOrEqual(
        (value + 100_000) * 2 ** -10,
      );
    }
  });
});

describe("a property missing at a wet cell in a later frame", () => {
  it("stays missing in that frame, and its maximum continues past the shoreline", async () => {
    const series = await loadRow([
      { cells: [0, 1], level: [10, 10], properties: { speed: [1, 2] } },
      { cells: [0, 1], level: [10, 10], properties: { speed: [3, NaN] } },
    ]);
    expect(series.fields.get("speed")?.frames).toBe(2);
    expect(sampleTimeSeriesFlood(series, rowCell(1), 0)?.properties.speed).toBe(
      2,
    );
    expect(
      sampleTimeSeriesFlood(series, rowCell(1), 1)?.properties.speed,
    ).toBeUndefined();
    // The maximum layer, after the two frames, at the dry cell east of the water.
    const dry = nodeOf(series, rowCell(2));
    const layer = series.fields.get("speed")?.data.length ?? 0;
    expect(series.fields.get("speed")?.data[(2 * layer) / 3 + dry]).not.toBe(
      HALF_NAN,
    );
  });
});

describe("loadTimeSeriesFlood without a GPU", () => {
  it("loads more frames than a GPU's texture layers hold", SLOW, async () => {
    const frames = Array.from({ length: 3000 }, (_, k) => ({
      cells: [0],
      level: [10 + (k % 7)],
    }));
    const series = await loadRow(frames, {
      seconds: frames.map((_, k) => k * 60),
    });
    expect(series.times).toHaveLength(3000);
  });
});

describe("loading a url whose metadata a bucket refuses", () => {
  /** Serves `store` at `http://flood.test/g.zarr/`, answering `status` for the v3 metadata. */
  const serving =
    (
      store: Map<string, Uint8Array>,
      status: number,
      body: string | null = null,
    ) =>
    async (request: Request) => {
      const key = new URL(request.url).pathname.replace(/^\/g\.zarr/, "");
      if (key.endsWith("zarr.json")) return new Response(body, { status });
      const bytes = store.get(key);
      return bytes
        ? new Response(bytes.slice().buffer as ArrayBuffer, { status: 200 })
        : new Response(null, { status: 404 });
    };

  it("reads a 403 for absent metadata as absent, as S3 and GCS answer without list permission", async () => {
    const series = await loadTimeSeriesFlood({
      url: "http://flood.test/g.zarr/",
      fetch: serving(v2Store({ "0.0.0": [10, 11, 12, 13] }), 403),
    });
    expect(series.times).toHaveLength(1);
  });

  it("reads a page a single-page app answers for absent metadata as absent", async () => {
    const series = await loadTimeSeriesFlood({
      url: "http://flood.test/g.zarr/",
      fetch: serving(
        v2Store({ "0.0.0": [10, 11, 12, 13] }),
        200,
        "<!doctype html><title>app</title>",
      ),
    });
    expect(series.times).toHaveLength(1);
  });

  it("rejects a 503", async () => {
    await expect(
      loadTimeSeriesFlood({
        url: "http://flood.test/g.zarr/",
        fetch: serving(v2Store({ "0.0.0": [10, 11, 12, 13] }), 503),
      }),
    ).rejects.toThrow("503");
  });
});

describe("the ledger of a load", () => {
  it(
    "peaks within 5 % of what V8 holds in array buffers after a collection at each progress report",
    SLOW,
    async () => {
      v8.setFlagsFromString("--expose-gc");
      // Frees the buffers within the collection, not on another thread after it.
      v8.setFlagsFromString("--no-concurrent-array-buffer-sweeping");
      const gc = vm.runInNewContext("gc") as () => void;
      // Water spreading over a 160 × 160 grid for 40 frames, over a ground
      // and with a flow, so the arrays over the frames outweigh the rest.
      const size = 160;
      const frames: FloodFrame[] = Array.from({ length: 40 }, (_, k) => {
        const x: number[] = [];
        const y: number[] = [];
        for (let j = 0; j < size; j++) {
          for (let i = 0; i < size; i++) {
            if (Math.hypot(i - size / 2, j - size / 2) <= 10 + k * 2) {
              x.push(i);
              y.push(j);
            }
          }
        }
        const values = (f: (i: number) => number) =>
          Float32Array.from(x, (_, i) => f(i));
        return {
          x: Int32Array.from(x),
          y: Int32Array.from(y),
          level: values((i) => 11 + Math.sin(i + k)),
          properties: {
            ground: values(() => 10),
            flow_east: values((i) => Math.cos(i)),
            flow_north: values((i) => Math.sin(i)),
          },
        };
      });
      const store = new Map<string, Uint8Array>();
      await writeFloodZarr(store, {
        grid: {
          lngStep: 0.0001,
          latStep: 0.0001,
          lngOffset: 139,
          latOffset: 35,
        },
        times: Float64Array.from(frames, (_, k) => k * 60),
        frames,
        attributes: { ground: "ground" },
      });
      // V8 frees the buffers of a collection after it: let the store's own
      // garbage go before taking what it holds.
      const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
      gc();
      await settle();
      gc();
      await settle();
      const before = process.memoryUsage().arrayBuffers;
      let measured = 0;
      const ledger = new LoadLedger();
      const series = await loadTimeSeriesFloodWithin(
        {
          store,
          onProgress: () => {
            gc();
            measured = Math.max(
              measured,
              process.memoryUsage().arrayBuffers - before,
            );
          },
        },
        undefined,
        undefined,
        ledger,
      );
      // Large enough that what V8 holds beside the arrays does not count.
      expect(series.nodes.length * series.times.length * 4).toBeGreaterThan(
        3e6,
      );
      expect(Math.abs(ledger.peak - measured) / measured).toBeLessThan(0.05);
    },
  );
});

describe("the ledger of a load without a stored distance", () => {
  it("counts the distance measured over the cells around the water, frame by frame", async () => {
    // Two puddles 400 cells apart on both axes: the window around them is
    // wide, the nodes few.
    const cells = [0, 1, 400, 401];
    const frames: FloodFrame[] = [0, 1].map((k) => ({
      x: Int32Array.from(cells),
      y: Int32Array.from(cells),
      level: Float32Array.from(cells, () => 10 + k),
      properties: {},
    }));
    const store = new Map<string, Uint8Array>();
    await writeFloodZarr(store, {
      grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
      times: Float64Array.from([0, 3600]),
      frames,
      attributes: {},
    });
    const group = JSON.parse(new TextDecoder().decode(store.get("/zarr.json")));
    delete group.attributes.signed_distance;
    store.set("/zarr.json", new TextEncoder().encode(JSON.stringify(group)));
    const ledger = new LoadLedger();
    const series = await loadTimeSeriesFloodWithin(
      { store },
      undefined,
      undefined,
      ledger,
    );
    const { width, height } = series.grid;
    // A mask, two squared distances in doubles and the result in floats.
    expect(ledger.peak).toBeGreaterThanOrEqual(width * height * 21);
  });
});

describe("a flow whose components name one array", () => {
  it("loads, as each component of the same values", async () => {
    const store = await writeRow(
      [0, 1].map((k) => ({
        cells: [0, 1],
        level: [10 + k, 10],
        properties: { flow_east: [1, 2] },
      })),
    );
    const series = await loadTimeSeriesFlood({
      store,
      variables: { flow: ["flow_east", "flow_east"] },
    });
    expect(series.flow).toBeDefined();
  });
});
