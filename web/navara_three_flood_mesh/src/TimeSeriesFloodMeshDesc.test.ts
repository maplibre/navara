import { Color } from "@navaramap/three";
import { DataUtils, HalfFloatType, type DataTexture } from "three";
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
