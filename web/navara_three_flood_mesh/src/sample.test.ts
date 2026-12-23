import * as fc from "fast-check";
import { Temporal } from "temporal-polyfill";
import { beforeAll, describe, expect, it } from "vitest";

import { writeFloodZarr, type FloodZarrInfo } from "./convert/zarr";
import { frameToTime, sampleTimeSeriesFlood, timeToFrame } from "./sample";
import { loadTimeSeriesFlood, type TimeSeriesFloodSeries } from "./series";
import { loadRow, rowCell } from "./testing/rowSeries";

// Three frames, an hour then two apart, over cells 0 and 1 of a row:
// cell 0 is wet in the first two, cell 1 in the last two.
const writeSeries = async () => {
  const store = new Map<string, Uint8Array>();
  const info = await writeFloodZarr(store, {
    grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
    times: Float64Array.from([0, 3600, 10800]),
    frames: [
      {
        x: Int32Array.from([0]),
        y: Int32Array.from([0]),
        level: Float32Array.from([10]),
        properties: {
          ground: Float32Array.from([9]),
          speed: Float32Array.from([0.5]),
        },
      },
      {
        x: Int32Array.from([0, 1]),
        y: Int32Array.from([0, 0]),
        level: Float32Array.from([11, 10.5]),
        properties: {
          ground: Float32Array.from([9, 9.5]),
          speed: Float32Array.from([1, 0.25]),
        },
      },
      {
        x: Int32Array.from([1]),
        y: Int32Array.from([0]),
        level: Float32Array.from([10.25]),
        properties: {
          ground: Float32Array.from([9.5]),
          speed: Float32Array.from([0.25]),
        },
      },
    ],
    attributes: { ground: "ground" },
    precision: { ground: 0.01 },
    units: { speed: "m/s" },
    labels: { speed: "flow speed" },
  });
  return { store, info };
};

const cell0 = { lng: 0.0005, lat: 0.0005 };
const cell1 = { lng: 0.0015, lat: 0.0005 };

describe("loadTimeSeriesFlood", () => {
  let store: Map<string, Uint8Array>;
  let info: FloodZarrInfo;
  let series: TimeSeriesFloodSeries;
  beforeAll(async () => {
    ({ store, info } = await writeSeries());
    series = await loadTimeSeriesFlood({ store });
  });

  it("uploads as many bytes as the converter estimates", () => {
    expect(info.textureBytes.water).toBe(series.texels.byteLength);
    expect(info.textureBytes.properties.speed).toBe(
      series.fields.get("speed")?.data.byteLength,
    );
  });

  it("reads the ground height for the depth without offering it", () => {
    expect(Object.keys(series.properties).sort()).toEqual([
      "arrival",
      "depth",
      "duration",
      "rate",
      "speed",
    ]);
    expect(series.properties.depth).toMatchObject({ max: 2, units: "m" });
    expect(series.properties.speed).toMatchObject({
      max: 1,
      units: "m/s",
      label: "flow speed",
    });
  });

  it("gives the area the water reaches", () => {
    const { west, south, east, north } = series.bounds;
    expect([west, south, east, north].map((v) => v.toFixed(6))).toEqual(
      [0, 0, 0.002, 0.001].map((v) => v.toFixed(6)),
    );
  });

  it("reports its progress up to 1", async () => {
    const reported: number[] = [];
    await loadTimeSeriesFlood({ store, onProgress: (f) => reported.push(f) });
    expect(reported.length).toBeGreaterThan(1);
    expect(reported[reported.length - 1]).toBe(1);
    expect(reported).toEqual([...reported].sort((a, b) => a - b));
  });

  it("advances its progress through the properties it derives after the last read, then reaches 1", async () => {
    const log: (number | "read")[] = [];
    const reading = {
      get: async (key: string) => {
        log.push("read");
        return store.get(key);
      },
    };
    await loadTimeSeriesFlood({
      store: reading,
      onProgress: (f) => log.push(f),
    });
    const derived = log.slice(log.lastIndexOf("read") + 1);
    expect(derived.length).toBeGreaterThan(1);
    expect(derived[0]).toBeLessThan(1);
    expect(derived[derived.length - 1]).toBe(1);
  });

  it("rejects once aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      loadTimeSeriesFlood({ store, signal: controller.signal }),
    ).rejects.toThrow();
  });

  it("survives structured cloning, as from a worker", () => {
    const clone = structuredClone(series);
    expect(sampleTimeSeriesFlood(clone, cell0, 1)).toEqual(
      sampleTimeSeriesFlood(series, cell0, 1),
    );
  });

  describe("sampleTimeSeriesFlood", () => {
    it("gives the level and the properties where wet", () => {
      const sample = sampleTimeSeriesFlood(series, cell0, 1);
      expect(sample?.wet).toBe(true);
      expect(sample?.level).toBeCloseTo(11);
      expect(sample?.properties.depth).toBeCloseTo(2);
      expect(sample?.properties.arrival).toBe(0);
    });

    it("keeps only the values that do not change over time where dry", () => {
      const sample = sampleTimeSeriesFlood(series, cell0, 2);
      expect(sample).toMatchObject({ wet: false, level: undefined });
      expect(Object.keys(sample?.properties ?? {}).sort()).toEqual([
        "arrival",
        "duration",
      ]);
      expect(
        sampleTimeSeriesFlood(series, cell0, "max")?.properties.speed,
      ).toBe(1);
      expect(sampleTimeSeriesFlood(series, cell1, 0)?.properties.arrival).toBe(
        1,
      );
    });

    it("interpolates the shoreline to the next frame", () => {
      // Cell 0 is dry in the last frame, so 1.75 interpolates it dry.
      expect(sampleTimeSeriesFlood(series, cell0, 1)?.wet).toBe(true);
      expect(sampleTimeSeriesFlood(series, cell0, 1.75)?.wet).toBe(false);
    });

    it("holds a rate over its interval", () => {
      // Cell 0 rises 1 m in the first hour.
      for (const frame of [0, 0.5, 0.9]) {
        expect(
          sampleTimeSeriesFlood(series, cell0, frame)?.properties.rate,
        ).toBeCloseTo(1);
      }
    });

    it("gives the maxima over the series", () => {
      const sample = sampleTimeSeriesFlood(series, cell1, "max");
      expect(sample?.wet).toBe(true);
      expect(sample?.level).toBeCloseTo(10.5);
      expect(sample?.properties.depth).toBeCloseTo(1);
    });

    it("gives nothing where the water never reaches", () => {
      expect(
        sampleTimeSeriesFlood(series, { lng: 0.0025, lat: 0.0005 }, 1),
      ).toBeUndefined();
      expect(
        sampleTimeSeriesFlood(series, { lng: 1, lat: 1 }, 1),
      ).toBeUndefined();
    });
  });

  describe("timeToFrame and frameToTime", () => {
    it("map times between unevenly spaced frames", () => {
      expect(timeToFrame(series, 1_800_000)).toBeCloseTo(0.5);
      expect(timeToFrame(series, new Date(7_200_000))).toBeCloseTo(1.5);
      expect(
        timeToFrame(series, Temporal.Instant.fromEpochMilliseconds(7_200_000)),
      ).toBeCloseTo(1.5);
      expect(frameToTime(series, 1.5).getTime()).toBe(7_200_000);
    });

    it("clamp to the series", () => {
      expect(timeToFrame(series, -1)).toBe(0);
      expect(timeToFrame(series, 1e12)).toBe(2);
      expect(frameToTime(series, 5).getTime()).toBe(10_800_000);
    });
  });
});

describe("sampleTimeSeriesFlood without interpolation", () => {
  // Cell 0 wet throughout, category 1 then 3; cell 1 dry in the first frame.
  let series: TimeSeriesFloodSeries;
  beforeAll(async () => {
    series = await loadRow([
      { cells: [0], level: [10], properties: { kind: [1] } },
      { cells: [0, 1], level: [10, 10], properties: { kind: [3, 5] } },
    ]);
  });

  it("takes the value of the frame shown, not a blend", () => {
    expect(
      sampleTimeSeriesFlood(series, rowCell(0), 0.5)?.properties.kind,
    ).toBe(2);
    expect(
      sampleTimeSeriesFlood(series, rowCell(0), 0.5, { interpolate: false })
        ?.properties.kind,
    ).toBe(1);
  });

  it("takes the next frame's value where the cell is still dry in the frame shown", () => {
    const sample = sampleTimeSeriesFlood(series, rowCell(1), 0.9, {
      interpolate: false,
    });
    expect(sample?.wet).toBe(true);
    expect(sample?.properties.kind).toBe(5);
  });
});

describe("sampleTimeSeriesFlood with an invalid input", () => {
  let series: TimeSeriesFloodSeries;
  beforeAll(async () => {
    series = await loadRow([{ cells: [0], level: [10] }]);
  });

  it("throws for a frame that is not a number", () => {
    expect(() => sampleTimeSeriesFlood(series, rowCell(0), NaN)).toThrow(
      RangeError,
    );
  });

  it("gives nothing just past each side of the cells it holds", () => {
    // The row's window: cells -1 to 1, with a node on every one of them.
    const { grid } = series;
    const lng = (x: number) => grid.lng0 + x * grid.lngStep;
    const lat = (y: number) => grid.lat0 + y * grid.latStep;
    for (const position of [
      { lng: lng(-1), lat: lat(1) },
      { lng: lng(grid.width), lat: lat(1) },
      { lng: lng(1), lat: lat(-1) },
      { lng: lng(1), lat: lat(grid.height) },
    ]) {
      expect(sampleTimeSeriesFlood(series, position, 0)).toBeUndefined();
    }
  });

  it("gives nothing for a position that is not a number", () => {
    expect(
      sampleTimeSeriesFlood(series, { lng: NaN, lat: 0.0005 }, 0),
    ).toBeUndefined();
    expect(
      sampleTimeSeriesFlood(series, { lng: 0.0005, lat: NaN }, 0),
    ).toBeUndefined();
  });

  it("throws in timeToFrame and frameToTime for a time or frame that is not a number", () => {
    expect(() => timeToFrame(series, NaN)).toThrow(RangeError);
    expect(() => timeToFrame(series, new Date(NaN))).toThrow(RangeError);
    expect(() => frameToTime(series, NaN)).toThrow(RangeError);
  });
});

describe("timeToFrame and frameToTime over any frame times", () => {
  /** Strictly increasing whole milliseconds, as decoded times are. */
  const times = fc
    .array(fc.integer({ min: 1, max: 1e9 }), { minLength: 1, maxLength: 12 })
    .map((gaps) => {
      let t = -5e8;
      return gaps.map((gap) => new Date((t += gap)));
    });
  const seriesOf = (dates: Date[]) =>
    ({ times: dates }) as unknown as TimeSeriesFloodSeries;

  /** Mapping a time to a frame and back gives the time, and a later time never a lower frame. */
  it("are inverse within a millisecond and keep the order of times", async () => {
    await fc.assert(
      fc.property(
        times,
        fc.array(fc.double({ min: 0, max: 1, noNaN: true })),
        (dates, fractions) => {
          const series = seriesOf(dates);
          const first = dates[0].getTime();
          const span = dates[dates.length - 1].getTime() - first;
          const picked = fractions
            .map((f) => first + f * span)
            .sort((a, b) => a - b);
          let previous = -Infinity;
          for (const t of picked) {
            const frame = timeToFrame(series, t);
            expect(frame).toBeGreaterThanOrEqual(previous);
            previous = frame;
            expect(
              Math.abs(frameToTime(series, frame).getTime() - t),
            ).toBeLessThanOrEqual(1);
          }
          for (let k = 0; k < dates.length; k++) {
            expect(timeToFrame(series, frameToTime(series, k))).toBe(k);
          }
        },
      ),
      { seed: 7, numRuns: 300 },
    );
  });

  it("give the only frame of a single-frame series", () => {
    const series = seriesOf([new Date(1000)]);
    for (const t of [-1e12, 1000, 1e12]) expect(timeToFrame(series, t)).toBe(0);
    for (const f of [-1, 0, 0.5, 3])
      expect(frameToTime(series, f).getTime()).toBe(1000);
  });
});
