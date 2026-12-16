// @vitest-environment node
/**
 * The check `navara-flood-zarr` runs on a group: the device profiles' limits
 * and memory, water below the ground and a flow against the spreading water,
 * each with the cause and what to try.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  checkFloodZarr,
  DEVICE_PROFILES,
  formatCheck,
  type CheckResult,
  type DeviceProfile,
} from "./check";
import { writeFloodZarr, type FloodFrame } from "./convert/zarr";

/** Its groups take a second or two; the default 5 s fails on a loaded machine. */
const SLOW = { timeout: 30_000 };

const SIZE = 21;
const CENTER = (SIZE - 1) / 2;

type Cell = { x: number; y: number };

/**
 * A group of water spreading from the middle of a `SIZE` × `SIZE` grid a
 * cell per frame, with `cell` giving each wet cell's level, ground and
 * flow, and `frames` frames (at least the spread's).
 */
const spreading = async (
  cell: (c: Cell) => {
    level: number;
    ground?: number;
    /** A stored depth, as the converter writes with seaLevel. */
    depth?: number;
    east?: number;
    north?: number;
  },
  frameCount = 16,
  start = 0,
) => {
  const store = new Map<string, Uint8Array>();
  const frames: FloodFrame[] = [];
  for (let k = 0; k < frameCount; k++) {
    const cells: Cell[] = [];
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        if (
          Math.round(Math.hypot(x - CENTER, y - CENTER)) <= Math.max(k, start)
        ) {
          cells.push({ x, y });
        }
      }
    }
    const values = cells.map(cell);
    const property = (key: "ground" | "depth" | "east" | "north") =>
      Float32Array.from(values, (v) => v[key] ?? NaN);
    const properties: Record<string, Float32Array> = {};
    if (values[0].ground !== undefined) properties.ground = property("ground");
    if (values[0].depth !== undefined) properties.depth = property("depth");
    if (values[0].east !== undefined) {
      properties.flow_east = property("east");
      properties.flow_north = property("north");
    }
    frames.push({
      x: Int32Array.from(cells, (c) => c.x),
      y: Int32Array.from(cells, (c) => c.y),
      level: Float32Array.from(values, (v) => v.level),
      properties,
    });
  }
  const hasGround = "ground" in (frames[0].properties ?? {});
  await writeFloodZarr(store, {
    grid: { lngStep: 0.0001, latStep: 0.0001, lngOffset: 139, latOffset: 35 },
    times: Float64Array.from({ length: frameCount }, (_, k) => k * 60),
    frames,
    attributes: hasGround ? { ground: "ground" } : {},
  });
  return store;
};

/** Outward from the middle, at 1 m/s. */
const outward = ({ x, y }: Cell) => {
  const length = Math.hypot(x - CENTER, y - CENTER) || 1;
  return { east: (x - CENTER) / length, north: (y - CENTER) / length };
};

/**
 * A Zarr v2 group of 2 frames over 4 × 4 cells in chunks of 2 × 2, without a
 * fill value, at level 10 over ground 9, its first level chunk missing.
 */
const zarrV2Group = () => {
  const store = new Map<string, Uint8Array>();
  const json = (key: string, value: unknown) =>
    store.set(key, new TextEncoder().encode(JSON.stringify(value)));
  const bytes = (values: Float32Array | Float64Array) =>
    new Uint8Array(values.buffer);
  const array = (
    name: string,
    shape: number[],
    chunks: number[],
    dtype: string,
    attrs: object = {},
  ) => {
    json(`/${name}/.zarray`, {
      zarr_format: 2,
      shape,
      chunks,
      dtype,
      compressor: null,
      fill_value: null,
      order: "C",
      filters: null,
    });
    json(`/${name}/.zattrs`, attrs);
  };
  json("/.zgroup", { zarr_format: 2 });
  json("/.zattrs", { ground: "ground" });
  array("time", [2], [2], "<f8", { units: "seconds since 1970-01-01" });
  store.set("/time/0", bytes(Float64Array.from([0, 60])));
  array("lat", [4], [4], "<f8");
  store.set(
    "/lat/0",
    bytes(Float64Array.from([35, 35.0001, 35.0002, 35.0003])),
  );
  array("lon", [4], [4], "<f8");
  store.set(
    "/lon/0",
    bytes(Float64Array.from([139, 139.0001, 139.0002, 139.0003])),
  );
  array("water_level", [2, 4, 4], [2, 2, 2], "<f4");
  array("ground", [4, 4], [2, 2], "<f4");
  for (const [y, x] of [
    [0, 0],
    [0, 1],
    [1, 0],
    [1, 1],
  ]) {
    if (y || x) {
      store.set(
        `/water_level/0.${y}.${x}`,
        bytes(new Float32Array(8).fill(10)),
      );
    }
    store.set(`/ground/${y}.${x}`, bytes(new Float32Array(4).fill(9)));
  }
  return store;
};

/**
 * A Zarr v2 group of 3 frames over 4 × 4 cells in chunks of a frame by 4 × 2
 * cells, without a fill value: water at level 10 on the left half in the
 * first frame, over ground 9, and on the right half in the others, over
 * ground 11, whose dry first frame is a chunk left out.
 */
const timeChunkedV2Group = () => {
  const store = new Map<string, Uint8Array>();
  const json = (key: string, value: unknown) =>
    store.set(key, new TextEncoder().encode(JSON.stringify(value)));
  const bytes = (values: Float32Array | Float64Array) =>
    new Uint8Array(values.buffer);
  const array = (
    name: string,
    shape: number[],
    chunks: number[],
    dtype: string,
    attrs: object = {},
  ) => {
    json(`/${name}/.zarray`, {
      zarr_format: 2,
      shape,
      chunks,
      dtype,
      compressor: null,
      fill_value: null,
      order: "C",
      filters: null,
    });
    json(`/${name}/.zattrs`, attrs);
  };
  json("/.zgroup", { zarr_format: 2 });
  json("/.zattrs", { ground: "ground" });
  array("time", [3], [3], "<f8", { units: "seconds since 1970-01-01" });
  store.set("/time/0", bytes(Float64Array.from([0, 60, 120])));
  array("lat", [4], [4], "<f8");
  store.set(
    "/lat/0",
    bytes(Float64Array.from([35, 35.0001, 35.0002, 35.0003])),
  );
  array("lon", [4], [4], "<f8");
  store.set(
    "/lon/0",
    bytes(Float64Array.from([139, 139.0001, 139.0002, 139.0003])),
  );
  array("water_level", [3, 4, 4], [1, 4, 2], "<f4");
  for (let k = 0; k < 3; k++) {
    store.set(
      `/water_level/${k}.0.0`,
      bytes(new Float32Array(8).fill(k ? NaN : 10)),
    );
    if (k)
      store.set(`/water_level/${k}.0.1`, bytes(new Float32Array(8).fill(10)));
  }
  array("ground", [4, 4], [4, 2], "<f4");
  store.set("/ground/0.0", bytes(new Float32Array(8).fill(9)));
  store.set("/ground/0.1", bytes(new Float32Array(8).fill(11)));
  return store;
};

/** The notices of `result`, after checking it has no error. */
const notices = (result: CheckResult) => {
  expect(errors(result)).toEqual([]);
  return result.findings.filter((f) => f.level === "notice");
};

const errors = (result: CheckResult) =>
  result.findings.filter((f) => f.level === "error");

describe("checkFloodZarr", SLOW, () => {
  const saved = structuredClone(DEVICE_PROFILES);
  afterEach(() => {
    Object.assign(DEVICE_PROFILES.desktop, saved.desktop);
    Object.assign(DEVICE_PROFILES.mobile, saved.mobile);
  });
  /** Lowers a profile's limits for a test. */
  const limit = (name: "desktop" | "mobile", limits: Partial<DeviceProfile>) =>
    Object.assign(DEVICE_PROFILES[name] as DeviceProfile, limits);

  it("passes water spreading over the ground with the flow along it", async () => {
    const store = await spreading((c) => ({
      level: 11,
      ground: 10,
      ...outward(c),
    }));
    const result = await checkFloodZarr({ store });
    expect(result.findings).toEqual([]);
    expect(result.lines.join("\n")).toMatch(
      /^desktop: 1 of 8192 texture rows, 17 of 2048 layers/m,
    );
    expect(result.lines.join("\n")).toMatch(
      /^mobile: 1 of 4096 texture rows, 17 of 256 layers/m,
    );
    expect(result.lines.join("\n")).toMatch(
      /flow along the spreading water: (0\.9\d|1\.00) east, (0\.9\d|1\.00) north/,
    );
  });

  it("fails a series of more frames than a profile's texture layers hold, naming the frames to keep", async () => {
    const store = await spreading(() => ({ level: 11 }), 256);
    const result = await checkFloodZarr({ store });
    expect(errors(result)).toHaveLength(1);
    const [error] = errors(result);
    expect(error.message).toBe(
      "256 frames need 257 texture layers; mobile GPUs allow 256, so at most 255 frames",
    );
    expect(error.cause).toBe("config");
    expect(error.tries[0]).toMatch(/255 or fewer.*"interval".*"maxLevelError"/);
    expect(error.tries[1]).toMatch(/--profile=desktop/);
    // A series no profile checked holds is not unpacked: its frames are
    // known from the metadata.
    const mobile = await checkFloodZarr({ store }, { profiles: ["mobile"] });
    expect(mobile.lines).toEqual(["mobile: 257 of 256 layers"]);
    expect(errors(mobile)).toHaveLength(1);
    // A profile left out is not checked.
    const desktop = await checkFloodZarr({ store }, { profiles: ["desktop"] });
    expect(desktop.findings).toEqual([]);
  });

  it("fails nodes over a profile's texture rows, suggesting a coarser resolution", async () => {
    const store = await spreading(() => ({ level: 11 }));
    // 441 nodes take one row of 2048.
    limit("mobile", { maxTextureSize: 0 });
    const [error, ...rest] = errors(await checkFloodZarr({ store }));
    expect(rest).toEqual([]);
    expect(error.message).toMatch(
      /^\d+ nodes need 1 texture rows; mobile GPUs allow 0/,
    );
    expect(error.tries[0]).toMatch(/coarser "resolution"/);
    // So does the lookup a colorBy without interpolation needs.
    const notices = (await checkFloodZarr({ store })).findings.filter(
      (f) => f.level === "notice",
    );
    expect(notices.map((f) => f.message)).toEqual([
      expect.stringMatching(
        /^a colorBy without interpolation .* mobile GPUs cannot hold$/,
      ),
    ]);
  });

  it("fails textures over a profile's GPU memory, listing what takes it", async () => {
    const store = await spreading((c) => ({ level: 11, ...outward(c) }));
    limit("desktop", { gpuBytes: 1000 });
    const [error, ...rest] = errors(
      await checkFloodZarr({ store }, { profiles: ["desktop"] }),
    );
    expect(rest).toEqual([]);
    expect(error.message).toMatch(
      /^the textures take [\d.]+ MB of GPU memory \([\d.]+ MB for the water surface, [\d.]+ MB for the flow, .*\); desktop allows 0\.0 MB$/,
    );
    // With one profile checked, there is no other to suggest.
    expect(error.tries.join("\n")).not.toMatch(/--profile/);
  });

  it.each([
    [
      "terrain",
      "config",
      [
        /^the levels are on another vertical datum than the ellipsoidal heights of "terrain": set "datum"/,
      ],
    ],
    [
      "source",
      "source data",
      [
        /^the source's ground and levels count from different zeros, which "datum" and "datumOffset" move together/,
      ],
    ],
    [
      undefined,
      "config or the source data",
      [
        /^with the ground from "terrain": /,
        /^with the ground from the source: /,
      ],
    ],
  ] as const)(
    "takes water far below the ground everywhere by one height for another datum, with the ground from %s",
    async (groundFrom, cause, tries) => {
      // Levels on T.P. over a ground above the ellipsoid, 37 m apart.
      const store = await spreading(({ x }) => ({
        level: 11 + x * 0.1,
        ground: 47,
      }));
      const [error, ...rest] = errors(
        await checkFloodZarr({ store }, { groundFrom }),
      );
      expect(rest).toEqual([]);
      expect(error.message).toMatch(
        /below the ground in 100% of the wet cells, by about 3\d\.\d m everywhere/,
      );
      expect(error.cause).toBe(cause);
      expect(error.tries).toEqual(tries.map((t) => expect.stringMatching(t)));
    },
  );

  it.each([
    [100, "centimeters", "0.01"],
    [1000, "millimeters", "0.001"],
  ])(
    "takes a ground rising %d times as fast as the water for one in %s, past the datum's offset",
    async (factor, unit, scale) => {
      // Both raised by the geoid, as the default datum does.
      const store = await spreading(({ x, y }) => {
        const ground = 3 + ((x + y) % 10);
        return { level: 37 + ground + 1, ground: 37 + ground * factor };
      });
      const [error] = errors(await checkFloodZarr({ store }));
      expect(error.tries[0]).toBe(
        `the ground rises about ${factor} times as fast as the water over it: if it is in ${unit}, convert it to meters (a netCDF ground raster takes "groundScale": ${scale})`,
      );
    },
  );

  it("reads a group without its own metadata, as the viewer does", async () => {
    const store = await spreading(() => ({ level: 11, ground: 10 }));
    store.delete("/zarr.json");
    const result = await checkFloodZarr({ store });
    expect(errors(result)).toEqual([]);
    expect(result.lines[0]).toMatch(/^desktop: /);
  });

  it("reports the memory loading takes on each profile, limited on phones only", async () => {
    const store = await spreading((c) => ({ level: 11, ...outward(c) }));
    const lines = (await checkFloodZarr({ store })).lines.join("\n");
    expect(lines).toMatch(
      /^desktop: .*, ([\d.]+) MB of [\d.]+ MB GPU memory, ([\d.]+) MB memory while loading$/m,
    );
    expect(lines).toMatch(
      /^mobile: .*, [\d.]+ MB of 300\.0 MB GPU memory, [\d.]+ MB of 300\.0 MB memory while loading$/m,
    );
    // At least the textures, which a CPU copy is uploaded from.
    const [, gpu, memory] =
      /^desktop: .*, ([\d.]+) MB of [\d.]+ MB GPU memory, ([\d.]+) MB/m.exec(
        lines,
      ) ?? [];
    expect(Number(memory)).toBeGreaterThan(Number(gpu));
  });

  it("fails loading over a phone's memory, suggesting fewer frames first", async () => {
    const store = await spreading((c) => ({ level: 11, ...outward(c) }));
    limit("mobile", { memoryBytes: 1000 });
    const [error, ...rest] = errors(await checkFloodZarr({ store }));
    expect(rest).toEqual([]);
    const [, memory, peak, uploaded] =
      /^loading takes ([\d.]+) MB of memory \(([\d.]+) MB at its peak, ([\d.]+) MB once the textures are uploaded\); mobile allows 0\.0 MB$/.exec(
        error.message,
      ) ?? [];
    // The larger of the two.
    expect(Number(memory)).toBe(Math.max(Number(peak), Number(uploaded)));
    expect(error.tries[0]).toMatch(/raise "interval"/);
    expect(error.tries[1]).toMatch(/leave the flow out/);
    expect(error.tries.join("\n")).toMatch(/--profile=desktop/);
  });

  it("prints both a phone's GPU error and its memory error, the textures taking memory too", async () => {
    const store = await spreading((c) => ({ level: 11, ...outward(c) }));
    // Equal budgets, as the mobile profile's.
    limit("mobile", { gpuBytes: 1000, memoryBytes: 1000 });
    const messages = errors(
      await checkFloodZarr({ store }, { profiles: ["mobile"] }),
    ).map((e) => e.message);
    expect(messages).toEqual([
      expect.stringMatching(/^the textures take .*; mobile allows 0\.0 MB$/),
      expect.stringMatching(/^loading takes .*; mobile allows 0\.0 MB$/),
    ]);
  });

  it("suggests leaving out the flow only for a group with one", async () => {
    const store = await spreading(() => ({ level: 11 }));
    limit("mobile", { memoryBytes: 1000 });
    const [error] = errors(await checkFloodZarr({ store }));
    expect(error.message).toMatch(/^loading takes/);
    expect(error.tries.join("\n")).not.toMatch(/flow/);
  });

  it("suggests no other profile for a desktop error, the phones' limits being lower", async () => {
    const store = await spreading(() => ({ level: 11 }));
    limit("desktop", { gpuBytes: 1000 });
    const [error] = errors(await checkFloodZarr({ store }));
    expect(error.message).toMatch(/desktop allows/);
    expect(error.tries.join("\n")).not.toMatch(/--profile/);
  });

  it("reads an array stored in Fortran order by its strides", async () => {
    // Level 10 + y over ground 9 + y: 1 m of water everywhere.
    const store = new Map<string, Uint8Array>();
    const json = (key: string, value: unknown) =>
      store.set(key, new TextEncoder().encode(JSON.stringify(value)));
    const bytes = (values: Float32Array | Float64Array) =>
      new Uint8Array(values.buffer);
    const array = (
      name: string,
      shape: number[],
      dtype: string,
      attrs: object = {},
    ) => {
      json(`/${name}/.zarray`, {
        zarr_format: 2,
        shape,
        chunks: shape,
        dtype,
        compressor: null,
        fill_value: null,
        order: "F",
        filters: null,
      });
      json(`/${name}/.zattrs`, attrs);
    };
    json("/.zgroup", { zarr_format: 2 });
    json("/.zattrs", { ground: "ground" });
    array("time", [2], "<f8", { units: "seconds since 1970-01-01" });
    store.set("/time/0", bytes(Float64Array.from([0, 60])));
    array("lat", [4], "<f8");
    store.set(
      "/lat/0",
      bytes(Float64Array.from([35, 35.0001, 35.0002, 35.0003])),
    );
    array("lon", [4], "<f8");
    store.set(
      "/lon/0",
      bytes(Float64Array.from([139, 139.0001, 139.0002, 139.0003])),
    );
    array("water_level", [2, 4, 4], "<f4");
    const level = new Float32Array(32);
    for (let k = 0; k < 2; k++) {
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) level[k + 2 * y + 8 * x] = 10 + 3 * y + x;
      }
    }
    store.set("/water_level/0.0.0", bytes(level));
    array("ground", [4, 4], "<f4");
    const ground = new Float32Array(16);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) ground[y + 4 * x] = 9 + 3 * y + x;
    }
    store.set("/ground/0.0", bytes(ground));
    const { lines } = await checkFloodZarr({ store });
    expect(lines.join("\n")).toMatch(
      /water over the ground: median 1\.00 m, 99th percentile 1\.00 m; 0\.0% /,
    );
  });

  it("reads a group chunked along time chunk by chunk, a missing chunk missing alone", async () => {
    const store = timeChunkedV2Group();
    const result = await checkFloodZarr({ store });
    expect(result.lines.join("\n")).toMatch(/; 66\.7% of the wet cells/);
  });

  it("fails a ground without any value where the water is, as the source data's", async () => {
    const store = await spreading(() => ({ level: 11, ground: NaN }));
    const [error, ...rest] = errors(await checkFloodZarr({ store }));
    expect(rest).toEqual([]);
    expect(error.message).toMatch(
      /^the group has a ground height but no depth/,
    );
    expect(error.cause).toBe("source data");
    expect(error.tries[0]).toMatch(/covers the flooded area/);
  });

  it("leaves out the flow of the water there from the first frame", async () => {
    // A pond of radius 6 draining inward, from which the water spreads.
    const store = await spreading(
      (c) => {
        const { east, north } = outward(c);
        const pond = Math.round(Math.hypot(c.x - CENTER, c.y - CENTER)) <= 6;
        return pond
          ? { level: 11, east: -east, north: -north }
          : { level: 11, east, north };
      },
      16,
      6,
    );
    const result = await checkFloodZarr({ store });
    expect(result.findings).toEqual([]);
    expect(result.lines.join("\n")).toMatch(
      /flow along the spreading water: (0\.9\d|1\.00) east, (0\.9\d|1\.00) north/,
    );
  });

  it("leaves the flow unchecked over too few cells where the water spreads", async () => {
    // Two frames after the first: the water reaches a few rings. Its flow
    // runs inward, which a check would fail.
    const store = await spreading((c) => {
      const { east, north } = outward(c);
      return { level: 11, east: -east, north: -north };
    }, 3);
    const result = await checkFloodZarr({ store });
    expect(result.findings).toEqual([]);
    expect(result.lines.join("\n")).toMatch(
      /^flow: \d+ cells where the water spreads, too few/m,
    );
  });

  it("takes water below the ground by varying heights for a ground that does not match the levels", async () => {
    const store = await spreading(({ x, y }) => ({
      level: 11,
      ground: 12 + ((x * 7 + y * 13) % 20),
    }));
    const [error] = errors(await checkFloodZarr({ store }));
    expect(error.cause).toBe("source data");
    expect(error.tries[0]).toMatch(/the simulation's own/);
  });

  it("passes water below the ground in fewer than half of the wet cells", async () => {
    // A shallow strip below a ground model coarser than the levels'.
    const store = await spreading(({ x }) => ({
      level: 11,
      ground: x < 5 ? 12 : 10,
    }));
    const result = await checkFloodZarr({ store });
    expect(result.findings).toEqual([]);
    expect(result.lines.join("\n")).toMatch(
      /% of the wet cells over the frames more than 0.5 m below the ground/,
    );
  });

  type Flow = { east: number; north: number };
  it.each<[string, (flow: Flow) => Flow, RegExp]>([
    [
      "north",
      ({ east, north }) => ({ east, north: -north }),
      /^flow_north runs against/,
    ],
    [
      "east",
      ({ east, north }) => ({ east: -east, north }),
      /^flow_east runs against/,
    ],
    [
      "both",
      ({ east, north }) => ({ east: -east, north: -north }),
      /^flow_east and flow_north run against/,
    ],
  ])(
    "notes a flow whose %s component runs against the spreading water, suggesting to negate it",
    async (_, mistake, message) => {
      const store = await spreading((c) => ({
        level: 11,
        ...mistake(outward(c)),
      }));
      const [error, ...rest] = notices(await checkFloodZarr({ store }));
      expect(rest).toEqual([]);
      expect(error.message).toMatch(message);
      expect(error.cause).toBe("config");
      expect(error.tries[0]).toMatch(/^negate /);
      expect(error.tries[1]).toMatch(/rain on the grid/);
    },
  );

  it("passes a flow drifting across water that spreads along one axis by a ragged front", async () => {
    // A valley 9 cells wide filling eastward a cell per frame, its front
    // stepping back and forth across the valley, the water drifting north.
    const store = new Map<string, Uint8Array>();
    const frames: FloodFrame[] = [];
    for (let k = 0; k < 30; k++) {
      const cells: Cell[] = [];
      for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 40; x++) {
          if (x <= k - ((y * 7) % 3)) cells.push({ x, y });
        }
      }
      frames.push({
        x: Int32Array.from(cells, (c) => c.x),
        y: Int32Array.from(cells, (c) => c.y),
        level: new Float32Array(cells.length).fill(11),
        properties: {
          flow_east: new Float32Array(cells.length).fill(1),
          flow_north: new Float32Array(cells.length).fill(0.3),
        },
      });
    }
    await writeFloodZarr(store, {
      grid: { lngStep: 0.0001, latStep: 0.0001, lngOffset: 139, latOffset: 35 },
      times: Float64Array.from({ length: 30 }, (_, k) => k * 60),
      frames,
      attributes: {},
    });
    const result = await checkFloodZarr({ store });
    expect(result.findings).toEqual([]);
    expect(result.lines.join("\n")).toMatch(/flow along the spreading water: /);
  });

  it("notes a flow whose components are swapped, suggesting to swap them", async () => {
    const store = await spreading((c) => {
      const { east, north } = outward(c);
      return { level: 11, east: north, north: east };
    });
    const [error, ...rest] = notices(await checkFloodZarr({ store }));
    expect(rest).toEqual([]);
    expect(error.message).toMatch(/look swapped/);
    expect(error.tries[0]).not.toMatch(/negate/);
  });

  it("names the component to negate once swapped, for components swapped and one reversed", async () => {
    // A model's vx east and vy south, given as flow_east: vy, flow_north: vx.
    const store = await spreading((c) => {
      const { east, north } = outward(c);
      return { level: 11, east: -north, north: east };
    });
    const [error] = notices(await checkFloodZarr({ store }));
    expect(error.message).toMatch(/look swapped/);
    expect(error.tries[0]).toMatch(/, then negate flow_north \(/);
  });

  it("counts the cells wet from the first frame as where the water came from", async () => {
    // A pond of radius 6 that spreads one ring, into cells never wet beyond.
    const store = await spreading((c) => ({ level: 11, ...outward(c) }), 8, 6);
    const { lines } = await checkFloodZarr({ store });
    const cells = /^flow: (\d+) cells where the water spreads/m.exec(
      lines.join("\n"),
    );
    expect(Number(cells?.[1])).toBeGreaterThan(0);
  });

  it("reports an error the viewer would throw on loading as a finding", async () => {
    const store = await spreading(() => ({ level: 11 }));
    store.delete("/water_level/zarr.json");
    const [error] = errors(await checkFloodZarr({ store }));
    expect(error.message).toMatch(/^the viewer cannot load the group: /);
    expect(error.cause).toBe("source data");
    expect(error.tries[0]).toMatch(/the group's directory/);
  });

  it("fails a ground without any value as the source data's, also where a depth is stored", async () => {
    // seaLevel stores a depth, empty without the ground.
    const store = await spreading(() => ({
      level: 11,
      ground: NaN,
      depth: NaN,
    }));
    const [error, ...rest] = errors(await checkFloodZarr({ store }));
    expect(rest).toEqual([]);
    expect(error.message).toMatch(
      /^the group has a ground height but no depth/,
    );
    expect(error.cause).toBe("source data");
  });

  it("notes a stored depth left empty over a ground with values, naming seaLevel", async () => {
    // Every wet cell below the sea level, with seaDepth "none".
    const store = await spreading(() => ({
      level: 11,
      ground: 10,
      depth: NaN,
    }));
    const result = await checkFloodZarr({ store });
    expect(errors(result)).toEqual([]);
    const [notice] = result.findings;
    expect(notice).toMatchObject({ level: "notice", cause: "config" });
    expect(notice.tries[0]).toMatch(/below "seaLevel"/);
  });

  it.each([
    ["v3", () => spreading((c) => ({ level: 11, ground: 10, ...outward(c) }))],
    ["v2", async () => zarrV2Group()],
  ])(
    "reads a %s group at a URL whose host answers 403 for missing metadata, as S3 does",
    async (_, group) => {
      const store = await group();
      vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const value = store.get(url.pathname.slice("/group.zarr".length));
        return Promise.resolve(
          value
            ? new Response(new Uint8Array(value))
            : // Missing chunks answer 404, as the viewer needs.
              new Response(null, {
                status: /(zarr\.json|\.z\w+)$/.test(url.pathname) ? 403 : 404,
              }),
        );
      });
      try {
        const result = await checkFloodZarr({
          url: "https://flood.test/group.zarr",
        });
        expect(errors(result)).toEqual([]);
        expect(result.lines.join("\n")).toMatch(/^water over the ground/m);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("reads a chunk a Zarr v2 store lacks as missing, not as heights of 0", async () => {
    const store = zarrV2Group();
    const { lines } = await checkFloodZarr({ store });
    expect(lines.join("\n")).toMatch(
      /water over the ground: median 1\.00 m.*; 0\.0% of the wet cells/,
    );
  });
});

describe("formatCheck", () => {
  const result: CheckResult = {
    lines: ["mobile: 1 of 4096 texture rows"],
    findings: [
      {
        level: "error",
        message: "too many",
        cause: "config",
        tries: ["fewer"],
      },
      { level: "notice", message: "by the way", tries: [] },
    ],
  };

  it("prints the lines, then each finding with its cause and what to try", () => {
    expect(formatCheck(result, false)).toBe(
      [
        "check: mobile: 1 of 4096 texture rows",
        "error: too many",
        "  cause: likely the config",
        "  try: fewer",
        "notice: by the way",
      ].join("\n"),
    );
  });

  it("prints the errors as warnings with --warn-only", () => {
    expect(formatCheck(result, true)).toMatch(/^warning: too many$/m);
  });
});
