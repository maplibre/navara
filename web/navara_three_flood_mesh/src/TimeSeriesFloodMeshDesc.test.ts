import { Color } from "@navaramap/three";
import fc from "fast-check";
import {
  Color as ThreeColor,
  DataUtils,
  HalfFloatType,
  type DataTexture,
} from "three";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { TimeSeriesFloodSeries } from "./series";
import { createFakeView, flush } from "./testing/fakeView";
import { loadRow } from "./testing/rowSeries";
import type {
  TimeSeriesFloodColorBy,
  TimeSeriesFloodMeshDesc,
} from "./TimeSeriesFloodMeshDesc";

vi.mock("@navaramap/three", () => import("./testing/threeStub"));
const loader = vi.hoisted(() => ({
  fake: undefined as
    | undefined
    | ReturnType<typeof import("./testing/fakeLoader").createFakeLoader>,
}));
vi.mock("./loadInWorker", async () => {
  const { createFakeLoader } = await import("./testing/fakeLoader");
  loader.fake = createFakeLoader();
  return { loadInWorker: loader.fake.loadInWorker };
});

const workers = () => loader.fake?.workers ?? [];
const lastWorker = () => workers()[workers().length - 1];

/** What a mesh shows: its slots and textures, read off its private state. */
const shown = (desc: TimeSeriesFloodMeshDesc) => {
  const internal = desc as unknown as {
    contents: ({ property: string; lut: DataTexture | null } | null)[];
    uniforms: { uWaterFrame: { value: number }; uPropMix: { value: number } };
    transition?: unknown;
  };
  return {
    property: internal.contents[0]?.property ?? null,
    lut: internal.contents[0]?.lut ?? null,
    frame: internal.uniforms.uWaterFrame.value,
    fading: internal.transition !== undefined,
  };
};

const color = (style: string) => new Color().setStyle(style);
const byArrival = (
  property = "arrival",
  transition?: number,
): TimeSeriesFloodColorBy => ({
  property,
  scale: {
    type: "linear",
    stops: [
      [0, color("#000000")],
      [1, color("#ffffff")],
    ],
  },
  transition,
});

let series: TimeSeriesFloodSeries;
beforeAll(async () => {
  series = await loadRow([
    { cells: [0, 1], level: [10, 10] },
    { cells: [0, 1, 2], level: [10, 10, 10] },
  ]);
});

describe("TimeSeriesFloodMeshDesc loading a url", () => {
  beforeEach(() => workers().splice(0));

  it("shows the series without a colorBy naming a property it lacks, given while loading, and reports it", async () => {
    const { addMesh } = createFakeView();
    const { desc, events } = addMesh({ url: "/flood.zarr" });
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy: byArrival("none") } });
    lastWorker().done(series);
    await flush();
    expect(desc.raw).toBeDefined();
    expect(events.loads).toBe(1);
    expect(events.errors).toHaveLength(1);
    expect(String(events.errors[0])).toMatch(/no property "none"/);
    expect(shown(desc).property).toBeNull();
    // Later updates apply.
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy: byArrival() } });
    expect(shown(desc).property).toBe("arrival");
  });

  it("rejects another series while the url loads, as after", async () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ url: "/flood.zarr" });
    expect(() => desc.onUpdateConfig({ timeSeriesFlood: { series } })).toThrow(
      /cannot change/,
    );
    lastWorker().done(series);
    await flush();
    expect(() =>
      desc.onUpdateConfig({ timeSeriesFlood: { series: { ...series } } }),
    ).toThrow(/cannot change/);
    expect(() =>
      desc.onUpdateConfig({ timeSeriesFlood: { series } }),
    ).not.toThrow();
  });

  it("loads within the GPU's texture limits", () => {
    const { addMesh } = createFakeView({ maxTextureSize: 4096, maxLayers: 8 });
    addMesh({ url: "/flood.zarr" });
    expect(lastWorker().limits).toEqual({ maxTextureSize: 4096, maxLayers: 8 });
  });

  /** The mesh's events in order, with the progress and whether a surface exists. */
  const record = (desc: TimeSeriesFloodMeshDesc) => {
    const log: (number | "load" | "error")[] = [];
    const withSurface: number[] = [];
    desc.on("progress", (fraction) => {
      log.push(fraction);
      if (desc.raw) withSurface.push(fraction);
    });
    desc.on("load", () => log.push("load"));
    desc.on("error", () => log.push("error"));
    return { log, withSurface };
  };

  it("reports a progress below 1 until the surface exists, then 1 right before load", async () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ url: "/flood.zarr" });
    const { log, withSurface } = record(desc);
    lastWorker().progress(0.5);
    lastWorker().progress(1);
    expect(log.every((event) => typeof event === "number" && event < 1)).toBe(
      true,
    );
    lastWorker().done(series);
    await flush();
    expect(log.slice(-2)).toEqual([1, "load"]);
    expect(withSurface).toEqual([1]);
  });

  it("emits no load once a progress listener deletes the mesh on 1", async () => {
    const { addMesh } = createFakeView();
    const { desc, events } = addMesh({ url: "/flood.zarr" });
    desc.on("progress", (fraction) => {
      if (fraction === 1) desc.onDestroy();
    });
    lastWorker().done(series);
    await flush();
    expect(events.loads).toBe(0);
    expect(desc.raw).toBeUndefined();
    expect(desc.series).toBeUndefined();
  });

  it("reports no progress of 1 when the surface cannot be created, only error", async () => {
    // Two frames need three texture layers.
    const { addMesh } = createFakeView({ maxLayers: 2 });
    const { desc } = addMesh({ url: "/flood.zarr" });
    const { log } = record(desc);
    lastWorker().progress(1);
    lastWorker().done(series);
    await flush();
    expect(desc.raw).toBeUndefined();
    expect(log).not.toContain(1);
    expect(log[log.length - 1]).toBe("error");
  });

  /**
   * The progress never decreases, stays below 1 while no surface exists, and
   * reaches 1 only once a surface does, right before `load`, whatever the
   * worker reports and however the loading ends. The worker's fractions
   * rise, as its loader drops one no greater than the last.
   */
  it("never decreases, and reaches 1 only with the surface, right before load", async () => {
    let tooLarge: TimeSeriesFloodSeries | undefined;
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.double({ min: 0, max: 1, noNaN: true }), {
          maxLength: 6,
        }),
        fc.boolean(),
        fc.constantFrom("fits", "tooLarge", "fails", "deleted"),
        async (fractions, reachesOne, end) => {
          // Two frames need three texture layers; three need four.
          tooLarge ??= await loadRow([
            { cells: [0], level: [10] },
            { cells: [0], level: [10] },
            { cells: [0], level: [10] },
          ]);
          const { addMesh } = createFakeView({ maxLayers: 3 });
          const { desc } = addMesh({ url: "/flood.zarr" });
          const { log, withSurface } = record(desc);
          const rising = [...fractions].sort((a, b) => a - b);
          if (reachesOne && rising[rising.length - 1] !== 1) rising.push(1);
          for (const fraction of rising) lastWorker().progress(fraction);
          if (end === "fits") lastWorker().done(series);
          else if (end === "tooLarge") lastWorker().done(tooLarge);
          else if (end === "fails") lastWorker().fail(new Error("failed"));
          else desc.onDestroy();
          await flush();
          const progress = log.filter((e) => typeof e === "number");
          expect(progress).toEqual([...progress].sort((a, b) => a - b));
          expect(progress.every((f) => f >= 0 && f <= 1)).toBe(true);
          const loaded = end === "fits";
          expect({
            ones: progress.filter((f) => f === 1).length,
            loads: log.filter((e) => e === "load").length,
            beforeLoad: log[log.indexOf("load") - 1] ?? null,
            withSurface,
          }).toEqual({
            ones: loaded ? 1 : 0,
            loads: loaded ? 1 : 0,
            beforeLoad: loaded ? 1 : null,
            withSurface: loaded ? [1] : [],
          });
        },
      ),
      { seed: 7, numRuns: 200 },
    );
  });

  it("forgets the series once deleted", async () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ url: "/flood.zarr" });
    lastWorker().done(series);
    await flush();
    expect(desc.series).toBe(series);
    desc.onDestroy();
    expect(desc.series).toBeUndefined();
  });
});

describe("TimeSeriesFloodMeshDesc updates", () => {
  it("leave the caller's configuration as it was", () => {
    const { addMesh } = createFakeView();
    const style = { series, frame: 0 };
    const { desc } = addMesh(style);
    desc.onUpdateConfig({ timeSeriesFlood: { frame: 1, heightOffset: 2 } });
    expect(style).toEqual({ series, frame: 0 });
  });

  it("throw for a frame that is not a number, which never reaches the shader", () => {
    const { addMesh } = createFakeView();
    expect(() => addMesh({ series, frame: NaN })).toThrow(RangeError);
    const { desc } = addMesh({ series, frame: 1 });
    expect(() =>
      desc.onUpdateConfig({ timeSeriesFlood: { frame: NaN } }),
    ).toThrow(RangeError);
    expect(shown(desc).frame).toBe(1);
  });

  it("change nothing when colorBy stays null", () => {
    const { addMesh } = createFakeView();
    const { desc, events } = addMesh({ series });
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy: null } });
    expect(shown(desc).fading).toBe(false);
    // No fade asks for more frames.
    const asked = events.needsUpdate;
    desc.update();
    expect(events.needsUpdate).toBe(asked);
  });

  it("fade out to water over the transition of the colorBy shown", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series, colorBy: byArrival("arrival", 0) });
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy: null } });
    expect(shown(desc)).toMatchObject({ property: null, fading: false });
    desc.onUpdateConfig({
      timeSeriesFlood: { colorBy: byArrival("arrival", 500) },
    });
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy: null } });
    expect(
      (desc as unknown as { transition?: { duration: number } }).transition
        ?.duration,
    ).toBe(500);
  });

  it("upload the node lookup only for a colorBy that does not interpolate", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series, colorBy: byArrival() });
    const lookup = () =>
      (desc as unknown as { uniforms: { uWaterNodeAt: { value: unknown } } })
        .uniforms.uWaterNodeAt.value;
    expect(lookup()).toBeNull();
    desc.onUpdateConfig({
      timeSeriesFlood: { colorBy: { ...byArrival(), interpolate: false } },
    });
    expect(lookup()).not.toBeNull();
  });

  it("accept a category scale of distinct values", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series });
    desc.onUpdateConfig({
      timeSeriesFlood: {
        colorBy: {
          property: "arrival",
          scale: {
            type: "category",
            values: [0, 1],
            colors: [color("#000000"), color("#ffffff")],
          },
        },
      },
    });
    expect(shown(desc).property).toBe("arrival");
  });

  it("report a colorBy naming a property the given series lacks to a listener attached after the mesh is added", async () => {
    const { addMesh } = createFakeView();
    const { desc, events } = addMesh({ series, colorBy: byArrival("none") });
    expect(desc.raw).toBeDefined();
    expect(shown(desc).property).toBeNull();
    await flush();
    expect(events.errors).toHaveLength(1);
    expect(String(events.errors[0])).toMatch(/no property "none"/);
  });

  it("re-apply the same colorBy object once it changed", () => {
    const { addMesh } = createFakeView();
    const colorBy = byArrival("arrival", 0);
    const { desc } = addMesh({ series, colorBy });
    colorBy.property = "duration";
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy } });
    expect(shown(desc).property).toBe("duration");
  });

  it("drop a colorBy naming a property the series lacks and report it", () => {
    const { addMesh } = createFakeView();
    const { desc, events } = addMesh({ series, colorBy: byArrival() });
    desc.onUpdateConfig({ timeSeriesFlood: { colorBy: byArrival("none") } });
    expect(events.errors).toHaveLength(1);
    expect(shown(desc).property).toBeNull();
  });

  it("reject a scale with a break or value that is not finite or a repeated category", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series });
    const colors = [color("#000000"), color("#ffffff")];
    for (const scale of [
      { type: "threshold", breaks: [NaN], colors },
      { type: "category", values: [1, Infinity], colors },
      { type: "category", values: [1, 1], colors },
      {
        type: "linear",
        stops: [
          [0, colors[0]],
          [NaN, colors[1]],
        ],
      },
    ] as TimeSeriesFloodColorBy["scale"][]) {
      expect(() =>
        desc.onUpdateConfig({
          timeSeriesFlood: { colorBy: { property: "arrival", scale } },
        }),
      ).toThrow();
    }
  });
});

describe("the cells without a value of a colorBy", () => {
  /**
   * The missing color of slot `s` (0 shown, 1 fading out) as the shader reads
   * it: red, green, blue and an alpha of 0 where it draws nothing.
   */
  const missingOf = (desc: TimeSeriesFloodMeshDesc, s = 0) =>
    (
      desc as unknown as {
        slots: { Missing: { value: { toArray(): number[] } } }[];
      }
    ).slots[s].Missing.value.toArray();
  const rgb = (style: string) => new ThreeColor(color(style).toHex()).toArray();

  it("are drawn grey without a missing color, in the one given, and not at all with null", () => {
    const { addMesh } = createFakeView();
    expect(missingOf(addMesh({ series, colorBy: byArrival() }).desc)).toEqual([
      ...rgb("#808080"),
      1,
    ]);
    expect(
      missingOf(
        addMesh({
          series,
          colorBy: { ...byArrival(), missing: color("#ff0000") },
        }).desc,
      ),
    ).toEqual([...rgb("#ff0000"), 1]);
    expect(
      missingOf(
        addMesh({ series, colorBy: { ...byArrival(), missing: null } }).desc,
      )[3],
    ).toBe(0);
  });

  it("are hidden and shown again by an update, the colorBy fading out keeping its own", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series, colorBy: byArrival("arrival", 0) });
    desc.onUpdateConfig({
      timeSeriesFlood: {
        colorBy: { ...byArrival("arrival", 500), missing: null },
      },
    });
    expect(missingOf(desc, 0)[3]).toBe(0);
    expect(missingOf(desc, 1)[3]).toBe(1);
    desc.onUpdateConfig({
      timeSeriesFlood: { colorBy: byArrival("duration", 500) },
    });
    expect(missingOf(desc, 0)).toEqual([...rgb("#808080"), 1]);
    expect(missingOf(desc, 1)[3]).toBe(0);
  });
});

describe("TimeSeriesFloodMeshDesc given a scale it refuses at creation", () => {
  const colors = (n: number) =>
    Array.from({ length: n }, (_, i) => color(i % 2 ? "#ffffff" : "#000000"));
  const refused: [string, TimeSeriesFloodColorBy["scale"]][] = [
    [
      "a break that is not a number",
      { type: "threshold", breaks: [NaN], colors: colors(2) },
    ],
    ["a linear scale without stops", { type: "linear", stops: [] }],
    [
      "more than 32 breaks",
      {
        type: "threshold",
        breaks: Array.from({ length: 33 }, (_, i) => i),
        colors: colors(34),
      },
    ],
  ];

  for (const [what, scale] of refused) {
    it(`drops a colorBy with ${what} and reports it, showing the water, given a series`, async () => {
      const { addMesh } = createFakeView();
      const { desc, events } = addMesh({
        series,
        colorBy: { property: "arrival", scale },
      });
      expect(desc.raw).toBeDefined();
      expect(shown(desc).property).toBeNull();
      await flush();
      expect(events.errors).toHaveLength(1);
    });

    it(`drops a colorBy with ${what} and reports it, showing the water, given a url`, async () => {
      workers().splice(0);
      const { addMesh } = createFakeView();
      const { desc, events } = addMesh({
        url: "/flood.zarr",
        colorBy: { property: "arrival", scale },
      });
      lastWorker().done(series);
      await flush();
      expect(desc.raw).toBeDefined();
      expect(events.loads).toBe(1);
      expect(events.errors).toHaveLength(1);
      expect(shown(desc).property).toBeNull();
    });
  }
});

describe("TimeSeriesFloodMeshDesc and the GPU's limits", () => {
  describe("with a nearest-cell lookup larger than the GPU's textures", () => {
    // Water 3000 cells apart: 18 nodes take one row, the 3003 × 3 cells
    // around them five.
    let sparse: TimeSeriesFloodSeries;
    beforeAll(async () => {
      sparse = await loadRow([{ cells: [0, 3000], level: [10, 10] }]);
    });
    const lookup = (desc: TimeSeriesFloodMeshDesc) =>
      (desc as unknown as { uniforms: { uWaterNodeAt: { value: unknown } } })
        .uniforms.uWaterNodeAt.value;

    it("shows the water", () => {
      const { addMesh } = createFakeView({ maxTextureSize: 2 });
      const { desc } = addMesh({ series: sparse });
      expect(desc.raw).toBeDefined();
    });

    it("drops a colorBy that does not interpolate and reports it, never allocating the lookup", async () => {
      const { addMesh } = createFakeView({ maxTextureSize: 2 });
      const nearest = { ...byArrival(), interpolate: false };
      const { desc, events } = addMesh({ series: sparse, colorBy: nearest });
      await flush();
      expect(events.errors).toHaveLength(1);
      expect(String(events.errors[0])).toMatch(/5 texture rows/);
      expect(shown(desc).property).toBeNull();
      desc.onUpdateConfig({ timeSeriesFlood: { colorBy: nearest } });
      expect(events.errors).toHaveLength(2);
      expect(shown(desc).property).toBeNull();
      expect(lookup(desc)).toBeNull();
    });

    it("shows a colorBy that interpolates", () => {
      const { addMesh } = createFakeView({ maxTextureSize: 2 });
      const { desc, events } = addMesh({
        series: sparse,
        colorBy: byArrival(),
      });
      expect(shown(desc).property).toBe("arrival");
      expect(events.errors).toHaveLength(0);
    });
  });

  it("rejects a series with more frames than texture layers, and takes one that fills them", () => {
    expect(() => createFakeView({ maxLayers: 2 }).addMesh({ series })).toThrow(
      /layers/,
    );
    expect(() =>
      createFakeView({ maxLayers: 3, maxTextureSize: 1 }).addMesh({ series }),
    ).not.toThrow();
  });
});

describe("a linear scale's lookup texture", () => {
  it("is half floats, which filter linearly on every WebGL 2 GPU", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series, colorBy: byArrival() });
    expect(shown(desc).lut?.type).toBe(HalfFloatType);
  });

  it("holds the stops' colors at its ends and blends them in linear RGB between", () => {
    const { addMesh } = createFakeView();
    const { desc } = addMesh({ series, colorBy: byArrival() });
    const data = shown(desc).lut?.image.data as Uint16Array;
    const entry = (i: number) =>
      Array.from(data.subarray(i * 4, i * 4 + 4), DataUtils.fromHalfFloat);
    const size = data.length / 4;
    expect(entry(0)).toEqual([0, 0, 0, 1]);
    expect(entry(size - 1)).toEqual([1, 1, 1, 1]);
    // Entry i is the color at i / (size - 1) of the way.
    for (const value of entry(64).slice(0, 3)) {
      expect(value).toBeCloseTo(64 / (size - 1), 2);
    }
  });
});
