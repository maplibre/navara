// @vitest-environment node
// The zstd decoder rejects the Node buffers FileSystemStore reads as
// Uint8Arrays of another realm under jsdom.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import FileSystemStore from "@zarrita/storage/fs";
import { afterAll, describe, expect, it } from "vitest";
import * as zarr from "zarrita";

import { sampleTimeSeriesFlood } from "../sample";
import { loadTimeSeriesFlood } from "../series";

import { writeFloodZarr } from "./zarr";

const dir = mkdtempSync(join(tmpdir(), "flood-zarr-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const decode = async (path: string, name: string) => {
  const array = await zarr.open.v3(
    zarr.root(new FileSystemStore(path)).resolve(name),
    { kind: "array" },
  );
  const { data } = await zarr.get(array);
  const scale =
    typeof array.attrs.scale_factor === "number" ? array.attrs.scale_factor : 1;
  const offset =
    typeof array.attrs.add_offset === "number" ? array.attrs.add_offset : 0;
  const values = Array.from(data as ArrayLike<number>, (v) =>
    v === array.fillValue ? NaN : v * scale + offset,
  );
  return { array, values };
};

/** Its many cases take seconds; the default 5 s fails it on a loaded machine. */
const SLOW = { timeout: 30_000 };

describe("writeFloodZarr", () => {
  it("writes the properties, packed and without time when constant", async () => {
    const output = join(dir, "series.zarr");
    // Two frames over a 2 × 1 grid: cell 0 wet in both, cell 1 in the second.
    await writeFloodZarr(new FileSystemStore(output), {
      grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
      times: Float64Array.from([0, 3600]),
      frames: [
        {
          x: Int32Array.from([0]),
          y: Int32Array.from([0]),
          level: Float32Array.from([10]),
          properties: {
            ground: Float32Array.from([9]),
            speed: Float32Array.from([0.25]),
          },
        },
        {
          x: Int32Array.from([0, 1]),
          y: Int32Array.from([0, 0]),
          level: Float32Array.from([11, 10.5]),
          properties: {
            ground: Float32Array.from([9, 9.5]),
            speed: Float32Array.from([0.5, NaN]),
          },
        },
      ],
      attributes: { source: "test" },
      precision: { ground: 0.1, speed: 0.001 },
    });

    const group = await zarr.open.v3(zarr.root(new FileSystemStore(output)), {
      kind: "group",
    });
    expect(group.attrs).toMatchObject({
      source: "test",
      signed_distance: "signed_distance",
      properties: ["ground", "speed"],
    });

    const level = await decode(output, "water_level");
    // A 1 m range at 0.01 m fits a byte.
    expect(level.array.dtype).toBe("uint8");
    // The window pads the wet cells by one dry cell on each side.
    expect(level.array.shape).toEqual([2, 3, 4]);
    expect(level.values[1 * 12 + 1 * 4 + 1]).toBeCloseTo(11, 5);
    expect(level.values[1 * 12 + 1 * 4 + 2]).toBeCloseTo(10.5, 5);
    expect(level.values[0 * 12 + 1 * 4 + 2]).toBeNaN();

    const ground = await decode(output, "ground");
    expect(ground.array.shape).toEqual([3, 4]);
    expect(ground.array.dtype).toBe("uint8");
    expect(ground.values[1 * 4 + 1]).toBeCloseTo(9, 5);
    expect(ground.values[1 * 4 + 2]).toBeCloseTo(9.5, 5);

    const speed = await decode(output, "speed");
    expect(speed.array.shape).toEqual([2, 3, 4]);
    expect(speed.array.dtype).toBe("uint8");
    expect(speed.values[0 * 12 + 1 * 4 + 1]).toBeCloseTo(0.25, 5);
    expect(speed.values[1 * 12 + 1 * 4 + 1]).toBeCloseTo(0.5, 5);
    expect(speed.values[1 * 12 + 1 * 4 + 2]).toBeNaN();
    // The range of the values, for a reader to take as is.
    expect(speed.array.attrs.actual_range).toEqual([0.25, 0.5]);
    expect(speed.array.attrs.robust_range).toEqual([0.25, 0.5]);
  });

  it("writes to an in-memory store, as a browser does", async () => {
    const store = new Map<string, Uint8Array>();
    await writeFloodZarr(store, {
      grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
      times: Float64Array.from([0]),
      frames: [
        {
          x: Int32Array.from([0]),
          y: Int32Array.from([0]),
          level: Float32Array.from([10]),
        },
      ],
      attributes: {},
    });
    expect([...store.keys()]).toContain("/water_level/zarr.json");
    const array = await zarr.open.v3(zarr.root(store).resolve("water_level"), {
      kind: "array",
    });
    // The level is the offset, so it packs to 0.
    expect(await zarr.get(array, [0, 1, 1])).toBe(0);
  });

  /**
   * What is written reads back within the precision it is stored at, in the
   * partial chunks of a grid that is not a whole number of chunks too.
   */
  it("reads back every value of a grid of partial chunks", SLOW, async () => {
    // 200 × 150 wet cells, so 202 × 152 with the dry rim: neither a
    // multiple of the 128-cell chunks.
    const WIDTH = 200;
    const HEIGHT = 150;
    const STEP = 0.0001;
    const level = (k: number, x: number, y: number) =>
      10 + ((x * 7 + y * 13 + k * 5) % 200) / 100;
    const speed = (k: number, x: number, y: number) =>
      (x + y) % 17 === 0 ? NaN : ((x + 3 * y + k) % 150) / 75;
    const ground = (x: number, y: number) => 9 + ((x * y) % 50) / 100;
    // Frame 1 is dry west of column 20.
    const wet = (k: number, x: number) => k !== 1 || x >= 20;
    const frames = [0, 1, 2].map((k) => {
      const cells: [number, number][] = [];
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) if (wet(k, x)) cells.push([x, y]);
      }
      return {
        x: Int32Array.from(cells, ([x]) => x),
        y: Int32Array.from(cells, ([, y]) => y),
        level: Float32Array.from(cells, ([x, y]) => level(k, x, y)),
        properties: {
          speed: Float32Array.from(cells, ([x, y]) => speed(k, x, y)),
          ground: Float32Array.from(cells, ([x, y]) => ground(x, y)),
        },
      };
    });
    const store = new Map<string, Uint8Array>();
    const info = await writeFloodZarr(store, {
      grid: { lngStep: STEP, latStep: STEP, lngOffset: 0, latOffset: 0 },
      times: Float64Array.from([0, 600, 1200]),
      frames,
      attributes: {},
      precision: { speed: 0.01, ground: 0.01 },
    });
    expect([info.width, info.height]).toEqual([WIDTH + 2, HEIGHT + 2]);
    const series = await loadTimeSeriesFlood({ store });
    // The stored step, and the half floats the viewer holds them in.
    const within = (precision: number, magnitude: number) =>
      precision / 2 + magnitude * 2 ** -11;
    // Whether `value` is `expected` within `tolerance`.
    const near = (
      value: number | undefined,
      expected: number,
      tolerance: number,
    ) => Math.abs((value ?? NaN) - expected) <= tolerance;
    const wrong: string[] = [];
    let checked = 0;
    for (let k = 0; k < 3; k++) {
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          const sample = sampleTimeSeriesFlood(
            series,
            { lng: (x + 0.5) * STEP, lat: (y + 0.5) * STEP },
            k,
          );
          const s = speed(k, x, y);
          const right = !wet(k, x)
            ? sample?.wet === false
            : sample?.wet === true &&
              near(sample.level, level(k, x, y), within(0.01, 2)) &&
              near(sample.properties.ground, ground(x, y), within(0.01, 0.5)) &&
              (Number.isNaN(s) ||
                near(sample.properties.speed, s, within(0.01, 2)));
          if (!right) wrong.push(`frame ${k} at ${x}, ${y}`);
          checked++;
        }
      }
    }
    expect(checked).toBe(3 * WIDTH * HEIGHT);
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it("refuses a frame time that is not a number", async () => {
    const frame = {
      x: Int32Array.from([0]),
      y: Int32Array.from([0]),
      level: Float32Array.from([10]),
    };
    await expect(
      writeFloodZarr(new Map(), {
        grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
        times: Float64Array.from([0, NaN]),
        frames: [frame, frame],
        attributes: {},
      }),
    ).rejects.toThrow(/frame times must be numbers/);
  });

  /** Frames of the same water over one cell, a minute apart. */
  const manyFrames = (count: number) => ({
    grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
    times: Float64Array.from({ length: count }, (_, k) => k * 60),
    frames: Array.from({ length: count }, (_, k) => ({
      x: Int32Array.from([0]),
      y: Int32Array.from([0]),
      level: Float32Array.from([10 + (k % 5)]),
    })),
    attributes: {},
  });

  it("refuses more frames than a chunk the viewer reads holds, before writing anything", async () => {
    const store = new Map<string, Uint8Array>();
    await expect(writeFloodZarr(store, manyFrames(8193))).rejects.toThrow(
      /8193 frames.*at most 8192.*interval.*maxLevelError/,
    );
    expect(store.size).toBe(0);
  });

  it(
    "writes as many frames as the viewer reads, which it then loads",
    SLOW,
    async () => {
      const store = new Map<string, Uint8Array>();
      await writeFloodZarr(store, manyFrames(4097));
      const series = await loadTimeSeriesFlood({ store });
      expect(series.times).toHaveLength(4097);
    },
  );

  it("refuses frames without a wet cell", async () => {
    const empty = {
      x: new Int32Array(0),
      y: new Int32Array(0),
      level: new Float32Array(0),
    };
    await expect(
      writeFloodZarr(new Map(), {
        grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
        times: Float64Array.from([0]),
        frames: [empty],
        attributes: {},
      }),
    ).rejects.toThrow("No wet cells.");
  });
});
