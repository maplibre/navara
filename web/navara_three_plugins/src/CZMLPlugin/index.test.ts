import type { MotionObject } from "@navaramap/three";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";

import { getTemporal, hasTemporal, loadTemporal } from "../temporal";

import type { CZMLPacket } from "./parse";

import { CZMLPlugin } from ".";

// Importing the real @navaramap/three touches WASM/os at module load, which
// fails in the test environment. The plugin only needs `Plugin` and `Color`
// as runtime values, so stub the module. The Color stub keeps what it was
// set to, taking linear and sRGB components as the same.
/* eslint-disable @typescript-eslint/no-extraneous-class */
vi.mock("../temporal", { spy: true });
vi.mock("@navaramap/three", () => ({
  default: class ThreeView {},
  Plugin: class Plugin {},
  Color: class Color {
    rgb: number[] = [];
    setRGB(r: number, g: number, b: number) {
      this.rgb = [r, g, b];
      return this;
    }
    setRGBLinear(r: number, g: number, b: number) {
      return this.setRGB(r, g, b);
    }
    toArray() {
      return [...this.rgb];
    }
  },
}));
/* eslint-enable @typescript-eslint/no-extraneous-class */

type Evaluated = {
  show?: boolean;
  image?: string;
  rotation?: number;
  width?: number;
  text?: string;
  size?: number;
  anchor?: string;
  offset?: { x: number; y: number };
  color?: { rgb: number[] };
  opacity?: number;
  height?: number;
  extrudedHeight?: number;
  transition?: Record<
    string,
    { duration: number; delay?: number; from?: unknown }
  >;
};

type FakeLayer = ReturnType<typeof makeFakeLayer>;

function makeFakeLayer() {
  const handlers = new Map<string, (params: unknown) => void>();
  return {
    on: vi.fn((event: string, handler: (params: unknown) => void) => {
      handlers.set(event, handler);
    }),
    forceUpdate: vi.fn(),
    delete: vi.fn(),
    /**
     * Runs the layer's `featureUpdated` handler for the given feature rows,
     * as a pass over some features only when `batchIds` is given.
     */
    evaluate(
      evaluator: object,
      indices: number[],
      batchIds?: ReadonlySet<number>,
    ) {
      let filters: string[] | undefined;
      const results: Evaluated[] = [];
      handlers.get("featureUpdated")?.({
        batchIds,
        evaluator: Object.assign(evaluator, {
          evaluate: (
            callback: (info: { properties: { index: number } }) => Evaluated,
            options?: { filters?: string[] },
          ) => {
            filters = options?.filters;
            for (const index of indices) {
              const result = callback({ properties: { index } });
              // The plugin reuses its color objects between features.
              results.push(structuredClone(result));
            }
          },
        }),
      });
      return { results, filters };
    },
  };
}

function makeFakeView() {
  const layers: FakeLayer[] = [];
  const sources: { delete: ReturnType<typeof vi.fn> }[] = [];
  type FakeHandle = {
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    ref: {
      destroyed: boolean;
      handlers: Map<string, (e: unknown) => void>;
      on: ReturnType<typeof vi.fn>;
    };
  };
  const fakeHandle = (): FakeHandle => {
    const handlers = new Map<string, (e: unknown) => void>();
    const handle: FakeHandle = {
      update: vi.fn(),
      delete: vi.fn(() => {
        handle.ref.destroyed = true;
      }),
      ref: {
        destroyed: false,
        handlers,
        on: vi.fn((event: string, h: (e: unknown) => void) => {
          handlers.set(event, h);
        }),
      },
    };
    return handle;
  };
  const meshes: FakeHandle[] = [];
  const motions: FakeHandle[] = [];
  const frameHandlers = new Set<() => void>();
  const view = {
    on: vi.fn((_event: "preUpdate", handler: () => void) => {
      frameHandlers.add(handler);
    }),
    off: vi.fn((_event: "preUpdate", handler: () => void) => {
      frameHandlers.delete(handler);
    }),
    /** Runs what the view runs before a frame at `performance.now()`. */
    frame() {
      for (const handler of frameHandlers) handler();
    },
    addSource: vi.fn((_desc: unknown) => {
      const source = { delete: vi.fn(() => true) };
      sources.push(source);
      return source;
    }),
    addLayer: vi.fn((_desc: unknown) => {
      const layer = makeFakeLayer();
      layers.push(layer);
      return layer;
    }),
    addMesh: vi.fn((_desc: unknown) => {
      const mesh = fakeHandle();
      meshes.push(mesh);
      return mesh;
    }),
    addMotion: vi.fn((_desc: unknown) => {
      const motion = fakeHandle();
      motions.push(motion);
      return motion;
    }),
  };
  return { view, layers, sources, meshes, motions };
}

// Awaited by `view.init()`, which the tests stand in for.
beforeAll(async () => {
  await loadTemporal();
});

function initPlugin(view: unknown) {
  const plugin = new CZMLPlugin();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  plugin.init(view as any, {} as any);
  return plugin;
}

const SQUARE = [139, 35, 0, 139, 36, 0, 140, 36, 0, 140, 35, 0, 139, 35, 0];
const T0 = "2011-03-03T23:00:00+09:00";
const T1 = "2011-03-04T00:00:00+09:00";
const T2 = "2011-03-04T02:00:00+09:00";

const POLYGONS: CZMLPacket[] = [
  { id: "document", version: "1.0" },
  {
    id: 1,
    polygon: {
      positions: { cartographicDegrees: SQUARE },
      extrudedHeight: { number: [T0, 0, T1, 100, T2, 50] },
      material: {
        solidColor: {
          color: {
            rgba: [T0, 255, 0, 0, 51, T1, 0, 255, 0, 51, T2, 0, 0, 255, 51],
          },
        },
      },
    },
  },
  {
    id: 2,
    polygon: {
      positions: { cartographicDegrees: SQUARE },
      extrudedHeight: { number: [T0, 1, T1, 2, T2, 3] },
    },
  },
];

const LINE: CZMLPacket = {
  id: "line",
  availability: `${T0}/${T1}`,
  polyline: {
    width: 2,
    positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
    material: { solidColor: { color: { rgba: [70, 134, 251, 255] } } },
  },
};

/** Sets what `performance.now()` returns. */
function setNow(now: number) {
  vi.spyOn(performance, "now").mockReturnValue(now);
}

const HOUR = 60 * 60 * 1000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CZMLPlugin.load", () => {
  it("waits for Temporal in init(), so that load() can read times", async () => {
    let resolve = () => {};
    vi.mocked(loadTemporal).mockReturnValueOnce(
      new Promise((done) => (resolve = () => done(getTemporal()))),
    );
    let ready = false;
    const init = new CZMLPlugin()
      .init({} as never, {} as never)
      .then(() => (ready = true));
    await new Promise((done) => setTimeout(done));
    expect(ready).toBe(false);
    resolve();
    await init;
    expect(ready).toBe(true);
  });

  it("starts the view without Temporal, and rejects where a document needs it", async () => {
    const failed = new Error("chunk not found");
    vi.mocked(loadTemporal)
      .mockRejectedValueOnce(failed)
      .mockRejectedValueOnce(failed);
    vi.mocked(hasTemporal).mockReturnValueOnce(false);
    const { view } = makeFakeView();
    const plugin = new CZMLPlugin();
    await expect(
      plugin.init(view as never, {} as never),
    ).resolves.toBeUndefined();
    await expect(plugin.load({ data: POLYGONS })).rejects.toBe(failed);
    await expect(plugin.load({ data: POLYGONS })).resolves.toBeDefined();
  });

  it("resolves for `data` even when the plugin is disposed right after", async () => {
    const { view } = makeFakeView();
    const plugin = initPlugin(view);
    const loading = plugin.load({ data: POLYGONS });
    plugin.dispose();
    await expect(loading).resolves.toBeDefined();
  });

  it("throws before the view is initialized", async () => {
    await expect(new CZMLPlugin().load({ data: POLYGONS })).rejects.toThrow(
      /after view\.init\(\)/,
    );
  });

  it("adds sampled polygons as one undraped, translucent layer", async () => {
    const { view } = makeFakeView();
    const doc = await initPlugin(view).load({ data: POLYGONS });

    expect(view.addSource).toHaveBeenCalledExactlyOnceWith({
      type: "geojson",
      data: expect.objectContaining({ type: "FeatureCollection" }),
    });
    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      polygon: {
        clampToGround: false,
        height: 0,
        extrudedHeight: 0,
        perPositionHeight: false,
        transparent: true,
        depthPrePass: true,
      },
    });
    expect(doc.layers).toHaveLength(1);
    expect(doc.times.map((time) => time.getTime())).toEqual(
      [T0, T1, T2].map((time) => Date.parse(time)),
    );
    expect(doc.bounds).toEqual({ west: 139, south: 35, east: 140, north: 36 });
  });

  it("gives the features of a paused document their values at its time, read by a constant filter key", async () => {
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({ data: POLYGONS });

    const { results, filters } = layers[0].evaluate({}, [0, 1]);

    expect(filters).toEqual(["index"]);
    expect(results[0]).toEqual({
      show: true,
      color: { rgb: [1, 0, 0] },
      opacity: expect.closeTo(0.2),
      extrudedHeight: 0,
    });
    // The second polygon has no material: CZML's opaque white.
    expect(results[1]).toEqual({
      show: true,
      color: { rgb: [1, 1, 1] },
      opacity: 1,
      extrudedHeight: 1,
    });
  });

  it("evaluates a feature set without samples or an availability once", async () => {
    const { view, layers } = makeFakeView();
    const { availability: _, ...line } = LINE;
    await initPlugin(view).load({ data: [line] });
    const evaluator = {};

    expect(layers[0].evaluate(evaluator, [0]).results).toHaveLength(1);
    expect(layers[0].evaluate(evaluator, [0]).results).toHaveLength(0);
  });

  it("adds a polyline with constant values as an unlit layer without transitions", async () => {
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({ data: [LINE] });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      polyline: { clampToGround: false, height: 0, lit: false },
    });
    const { results } = layers[0].evaluate({}, [0]);
    expect(results[0].width).toBe(2);
    expect(results[0].color?.rgb[0]).toBeCloseTo(70 / 255);
    expect(results[0].opacity).toBeUndefined();
    expect(results[0].transition).toBeUndefined();
  });

  it("blends a polyline whose color is not opaque", async () => {
    const { view } = makeFakeView();
    await initPlugin(view).load({
      data: [
        {
          id: "line",
          polyline: {
            positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
            material: { solidColor: { color: { rgba: [255, 0, 0, 128] } } },
          },
        },
      ],
    });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        polyline: expect.objectContaining({ transparent: true }),
      }),
    );
  });

  it("drapes the polylines on the ground as a layer of their own", async () => {
    const { view, layers } = makeFakeView();
    const draped: CZMLPacket = {
      id: "route",
      polyline: {
        width: 10,
        clampToGround: true,
        positions: { cartographicDegrees: [139, 35, 100, 140, 36, 100] },
        material: { solidColor: { color: { rgba: [69, 255, 4, 255] } } },
      },
    };
    await initPlugin(view).load({ data: [LINE, draped] });

    expect(view.addLayer).toHaveBeenCalledTimes(2);
    expect(view.addLayer).toHaveBeenLastCalledWith({
      type: "vector",
      source: view.addSource.mock.results[1].value,
      polyline: { clampToGround: true },
    });
    const { results } = layers[1].evaluate({}, [0]);
    expect(results[0].width).toBe(10);
    expect(results[0].color?.rgb[1]).toBe(1);
    expect(results[0].opacity).toBeUndefined();
  });

  it("adds polygons at the heights of their positions without an extruded height", async () => {
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({
      data: [
        {
          id: "water",
          polygon: {
            perPositionHeight: true,
            positions: {
              cartographicDegrees: [139, 35, 5, 139, 36, 6, 140, 36, 7],
            },
            material: { solidColor: { color: { rgba: [0, 0, 255, 255] } } },
          },
        },
      ],
    });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      polygon: {
        clampToGround: false,
        height: 0,
        extrudedHeight: 0,
        perPositionHeight: true,
      },
    });
    const { results } = layers[0].evaluate({}, [0]);
    expect(results[0]).toEqual({
      show: true,
      color: { rgb: [0, 0, 1] },
    });
  });

  it("extrudes polygons at their positions' heights down to a flat bottom", async () => {
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({
      data: [
        {
          id: "flood",
          polygon: {
            perPositionHeight: "True",
            extrudedHeight: { number: [T0, 0, T1, 5] },
            positions: {
              cartographicDegrees: [139, 35, 40, 139, 36, 41, 140, 36, 42],
            },
          },
        },
      ],
    });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      polygon: {
        clampToGround: false,
        height: 0,
        extrudedHeight: 0,
        perPositionHeight: true,
        extrusionBase: "ellipsoid",
      },
    });
    const { results } = layers[0].evaluate({}, [0]);
    expect(results[0].height).toBe(0);
    expect(results[0].extrudedHeight).toBeUndefined();
  });

  it("adds labels as a text layer in their font and gives each its text and style", async () => {
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({
      data: [
        {
          id: "shelter",
          position: { cartographicDegrees: [139.5, 35.5, 200] },
          label: {
            text: "Shelter",
            font: "12pt Lucida Console",
            fillColor: { rgba: [255, 0, 0, 255] },
            showBackground: true,
            backgroundColor: { rgba: [0, 255, 255, 255] },
            pixelOffset: { cartesian2: [8, 0] },
            horizontalOrigin: "LEFT",
          },
        },
      ],
    });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      text: {
        font: "Lucida Console",
        sizeInMeters: false,
        clampToGround: false,
        height: 0,
        declutter: false,
        textAlign: "auto",
        borderWidth: 0,
        backgroundColor: expect.objectContaining({ rgb: [0, 1, 1] }),
      },
    });
    const { results } = layers[0].evaluate({}, [0]);
    expect(results[0]).toEqual({
      show: true,
      text: "Shelter",
      size: 16,
      anchor: "left",
      offset: { x: 0.5, y: 0 },
      color: { rgb: [1, 0, 0] },
      opacity: 1,
    });
  });

  it("adds points as a point layer and gives each its size and color", async () => {
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({
      data: [
        {
          id: "stop",
          position: { cartographicDegrees: [139.5, 35.5, 20] },
          point: { pixelSize: 12, color: { rgba: [255, 0, 0, 255] } },
        },
      ],
    });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      point: {
        sizeInMeters: false,
        clampToGround: false,
        height: 0,
        declutter: false,
      },
    });
    const { results } = layers[0].evaluate({}, [0]);
    expect(results[0]).toEqual({
      show: true,
      size: 12,
      color: { rgb: [1, 0, 0] },
      opacity: 1,
    });
  });

  it("adds billboards as a billboard layer with their images resolved against the document URL", async () => {
    const pin = (id: string, image: string): CZMLPacket => ({
      id,
      position: { cartographicDegrees: [139.5, 35.5, 20] },
      billboard: {
        image,
        scale: 2,
        pixelOffset: { cartesian2: [0, -8] },
        verticalOrigin: "BOTTOM",
        rotation: Math.PI,
        color: { rgba: [0, 255, 0, 128] },
      },
    });
    const DOT = "data:image/png;base64,iVBORw0KGgo=";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [
          pin("relative", "icons/pin.png"),
          pin("inline", DOT),
        ],
      })),
    );
    const { view, layers } = makeFakeView();
    await initPlugin(view).load({ url: "https://example/docs/a.czml" });

    expect(view.addLayer).toHaveBeenCalledExactlyOnceWith({
      type: "vector",
      source: view.addSource.mock.results[0].value,
      billboard: {
        sizeInMeters: false,
        sizeRelativeToImage: true,
        clampToGround: false,
        height: 0,
        billboardFacing: "upright",
        rotateWithCamera: true,
        declutter: false,
        transparent: true,
      },
    });
    const { results } = layers[0].evaluate({}, [0, 1]);
    expect(results[0]).toEqual({
      show: true,
      image: "https://example/docs/icons/pin.png",
      size: 2,
      anchor: "bottom",
      offset: { x: 0, y: -8 },
      rotation: -180,
      color: { rgb: [0, 1, 0] },
      opacity: Math.fround(128 / 255),
    });
    expect(results[1].image).toBe(DOT);
  });

  it("warns about the packets it leaves out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { view } = makeFakeView();

    const doc = await initPlugin(view).load({
      data: [{ id: "ball", model: { gltf: "ball.glb" } }],
    });

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "CZMLPlugin: not shown in 1 packet(s): model.",
    );
    expect(doc.layers).toHaveLength(0);
  });

  it("fetches the document from a URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => POLYGONS })),
    );
    const { view } = makeFakeView();

    const doc = await initPlugin(view).load({ url: "https://example/a.czml" });

    expect(fetch).toHaveBeenCalledWith("https://example/a.czml");
    expect(doc.layers).toHaveLength(1);
  });

  it("rejects when the document cannot be fetched", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, statusText: "Not Found" })),
    );
    const { view } = makeFakeView();

    await expect(
      initPlugin(view).load({ url: "https://example/a.czml" }),
    ).rejects.toThrow(/https:\/\/example\/a\.czml \(404 Not Found\)/);
  });

  it("rejects without adding layers when disposed during the fetch", async () => {
    let respond: (response: unknown) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => (respond = resolve))),
    );
    const { view } = makeFakeView();
    const plugin = initPlugin(view);

    const loading = plugin.load({ url: "https://example/a.czml" });
    plugin.dispose();
    respond({ ok: true, json: async () => POLYGONS });

    await expect(loading).rejects.toThrow(/disposed while loading/);
    expect(view.addSource).not.toHaveBeenCalled();
    expect(view.addLayer).not.toHaveBeenCalled();
  });
});

describe("CZMLDocument.setTime", () => {
  it("re-evaluates the sampled layers at the time, between its samples", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: POLYGONS });
    // The document starts at its first sample.
    expect(doc.sample).toBe(0);

    doc.setTime(new Date("2011-03-04T01:00:00+09:00"));

    expect(layers[0].forceUpdate).toHaveBeenCalledOnce();
    expect(doc.sample).toBe(1.5);
    const [result] = layers[0].evaluate({}, [0]).results;
    expect(result.extrudedHeight).toBe(75);
    expect(result.color?.rgb).toEqual([0, 0.5, 0.5]);
    expect(result.transition).toBeUndefined();

    doc.setTime(Date.parse(T2) + 1);
    expect(doc.sample).toBe(2);
    expect(layers[0].evaluate({}, [0]).results[0].extrudedHeight).toBe(50);
  });

  it("starts at the start of a clock interval before the first sample, where the playback starts over", async () => {
    const { view } = makeFakeView();
    setNow(0);
    const start = Date.parse(T0) - HOUR;
    const doc = await initPlugin(view).load({
      data: [
        {
          id: "document",
          clock: { interval: `${new Date(start).toISOString()}/${T2}` },
        },
        ...POLYGONS.slice(1),
      ],
    });
    expect(doc.time?.getTime()).toBe(start);

    doc.setTime(Date.parse(T2) - 1);
    doc.play({ speed: 1 });
    setNow(2);
    view.frame();

    expect(doc.time?.getTime()).toBe(start);
  });

  it("re-evaluates visibility only when a time crosses an availability", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: [LINE] });
    const [layer] = layers;
    const evaluator = {};
    doc.setTime(Date.parse(T0));
    layer.forceUpdate.mockClear();
    expect(layer.evaluate(evaluator, [0]).results[0].show).toBe(true);

    doc.setTime(Date.parse(T0) + 60_000);
    expect(layer.forceUpdate).not.toHaveBeenCalled();

    doc.setTime(Date.parse(T1) + 1);
    expect(layer.forceUpdate).toHaveBeenCalledOnce();
    expect(layer.evaluate(evaluator, [0]).results).toEqual([{ show: false }]);
  });

  it("keeps a feature shown at the stop of its availability and hides it after", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: [LINE] });
    const [layer] = layers;
    const evaluator = {};
    doc.setTime(Date.parse(T0));
    layer.evaluate(evaluator, [0]);
    layer.forceUpdate.mockClear();

    doc.setTime(Date.parse(T1));
    expect(layer.forceUpdate).not.toHaveBeenCalled();
    expect(layer.evaluate(evaluator, [0]).results).toEqual([{ show: true }]);

    doc.setTime(Date.parse(T2));
    expect(layer.forceUpdate).toHaveBeenCalledOnce();
    expect(layer.evaluate(evaluator, [0]).results).toEqual([{ show: false }]);

    doc.setTime(Date.parse(T1));
    expect(layer.forceUpdate).toHaveBeenCalledTimes(2);
    expect(layer.evaluate(evaluator, [0]).results).toEqual([{ show: true }]);
  });
});

describe("a document whose only change over time is its availabilities", () => {
  const label = (id: string, availability: string): CZMLPacket => ({
    id,
    availability,
    position: { cartographicDegrees: [139, 35, 200] },
    label: { text: id },
  });
  const STEPS = [label("first", `${T0}/${T1}`), label("second", `${T1}/${T2}`)];

  it("starts at the start of the first availability", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: STEPS });

    expect(doc.times).toHaveLength(0);
    expect(doc.clock.interval).toEqual({
      start: new Date(T0),
      stop: new Date(T2),
    });
    expect(doc.time).toEqual(new Date(T0));
    expect(
      layers[0].evaluate({}, [0, 1]).results.map(({ show }) => show),
    ).toEqual([true, false]);
  });

  it("switches points on and off as the time passes their availabilities", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({
      data: STEPS.map(({ label: _, ...packet }) => ({ ...packet, point: {} })),
    });
    const [layer] = layers;
    const evaluator = {};
    expect(
      layer.evaluate(evaluator, [0, 1]).results.map(({ show }) => show),
    ).toEqual([true, false]);

    doc.setTime(Date.parse(T1) + 1);

    expect(layer.evaluate(evaluator, [0, 1]).results).toEqual([
      { show: false },
      { show: true },
    ]);
  });

  it("switches the labels shown as the time passes their availabilities", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: STEPS });
    const [layer] = layers;
    const evaluator = {};
    layer.evaluate(evaluator, [0, 1]);

    doc.setTime(Date.parse(T1) + 1);

    expect(layer.forceUpdate).toHaveBeenCalledOnce();
    expect(layer.evaluate(evaluator, [0, 1]).results).toEqual([
      { show: false },
      { show: true },
    ]);
  });
});

describe("re-evaluating a feature set", () => {
  it("gives a feature set evaluated again the visibility of every feature only", async () => {
    const line = (id: string, availability: string): CZMLPacket => ({
      id,
      availability,
      polyline: {
        positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
      },
    });
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({
      data: [line("early", `${T0}/${T1}`), line("whole", `${T0}/${T2}`)],
    });
    const evaluator = {};
    doc.setTime(Date.parse(T0));
    expect(
      layers[0].evaluate(evaluator, [0, 1]).results.map(({ show }) => show),
    ).toEqual([true, true]);

    doc.setTime(Date.parse(T1) + 1);

    expect(layers[0].evaluate(evaluator, [0, 1]).results).toEqual([
      { show: false },
      { show: true },
    ]);
  });

  it("gives every feature its visibility after an evaluation of some features only", async () => {
    const line = (id: string, availability: string): CZMLPacket => ({
      id,
      availability,
      polyline: {
        positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
      },
    });
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({
      data: [line("early", `${T0}/${T1}`), line("late", `${T0}/${T1}`)],
    });
    const evaluator = {};
    doc.setTime(Date.parse(T0));
    layers[0].evaluate(evaluator, [0, 1]);

    doc.setTime(Date.parse(T1) + 1);
    layers[0].evaluate(evaluator, [0], new Set([0]));

    expect(layers[0].evaluate(evaluator, [0, 1]).results).toEqual([
      { show: false },
      { show: false },
    ]);
  });

  it("gives a feature set evaluated for the first time its whole style", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: [LINE] });
    layers[0].evaluate({}, [0]);

    doc.setTime(Date.parse(T2));
    const { results } = layers[0].evaluate({}, [0]);

    expect(results[0].show).toBe(false);
    expect(results[0].width).toBe(2);
  });
});

describe("CZMLDocument.setSample", () => {
  it("moves the time to between its samples", async () => {
    const { view } = makeFakeView();
    const doc = await initPlugin(view).load({ data: POLYGONS });

    doc.setSample(1.5);
    expect(doc.sample).toBe(1.5);
    expect(doc.time).toEqual(new Date("2011-03-04T01:00:00+09:00"));

    doc.setSample(5);
    expect(doc.sample).toBe(2);
    expect(doc.time).toEqual(new Date(T2));
  });

  it("hides a feature whose availability the sample's time has left", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: [...POLYGONS, LINE] });
    const line = layers[1];
    line.forceUpdate.mockClear();

    doc.setSample(1.5);

    expect(line.forceUpdate).toHaveBeenCalledOnce();
    expect(line.evaluate({}, [0]).results[0].show).toBe(false);
  });

  it("does nothing on a document without samples", async () => {
    const { view, layers } = makeFakeView();
    const doc = await initPlugin(view).load({ data: [LINE] });

    doc.setSample(1);

    expect(doc.time).toEqual(new Date(T0));
    expect(layers[0].forceUpdate).not.toHaveBeenCalled();
  });
});

describe("playing", () => {
  it("moves each feature through the interval it plays in as a transition", async () => {
    const { view, layers } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });

    doc.play({ sampleDuration: 1000 });
    setNow(250);

    expect(doc.playing).toBe(true);
    expect(layers[0].forceUpdate).toHaveBeenCalledOnce();
    const [result] = layers[0].evaluate({}, [0]).results;
    const timing = { duration: 1000, delay: -250 };
    expect(result).toEqual({
      show: true,
      color: { rgb: [0, 1, 0] },
      opacity: expect.closeTo(0.2),
      extrudedHeight: 100,
      transition: {
        color: { ...timing, from: { rgb: [1, 0, 0] } },
        opacity: { ...timing, from: expect.closeTo(0.2) },
        extrudedHeight: { ...timing, from: 0 },
      },
    });
  });

  it("takes as long over an interval as its length at the speed", async () => {
    const { view, layers } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });

    // An hour per second; the second interval is two hours long.
    doc.play({ speed: HOUR / 1000 });
    setNow(1500);
    view.frame();

    expect(doc.sample).toBe(1.25);
    expect(layers[0].forceUpdate).toHaveBeenCalledTimes(2);
    const [result] = layers[0].evaluate({}, [0]).results;
    expect(result.transition?.extrudedHeight).toEqual({
      duration: 2000,
      delay: -500,
      from: 100,
    });
  });

  it("delays the first interval until the playback reaches the first sample", async () => {
    const { view, layers } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });

    doc.setTime(new Date(T0).getTime() - HOUR / 2);
    doc.play({ speed: HOUR / 1000 });

    const [result] = layers[0].evaluate({}, [0]).results;
    expect(result.transition?.extrudedHeight).toEqual({
      duration: 1000,
      delay: 500,
      from: 0,
    });
  });

  it("starts no transition at a speed that does not play forwards", async () => {
    const { view, layers } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });
    doc.setSample(0.5);

    for (const speed of [0, -1]) {
      doc.play({ speed });
      const [result] = layers[0].evaluate({}, [0]).results;
      expect(result.extrudedHeight).toBe(50);
      expect(result.transition).toBeUndefined();
    }
  });

  it("re-evaluates the sampled layers only when the playback passes a sample", async () => {
    const { view, layers } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });
    doc.play({ sampleDuration: 1000 });
    layers[0].forceUpdate.mockClear();

    setNow(900);
    view.frame();
    expect(layers[0].forceUpdate).not.toHaveBeenCalled();

    setNow(1100);
    view.frame();
    expect(layers[0].forceUpdate).toHaveBeenCalledOnce();
  });

  it("holds the values of the time it pauses at", async () => {
    const { view, layers } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });
    doc.play({ sampleDuration: 1000 });
    setNow(500);

    doc.pause();
    setNow(5000);

    expect(doc.playing).toBe(false);
    expect(doc.sample).toBe(0.5);
    const [result] = layers[0].evaluate({}, [0]).results;
    expect(result.extrudedHeight).toBe(50);
    expect(result.transition).toBeUndefined();
  });

  it("starts over at the end of the samples", async () => {
    const { view } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({ data: POLYGONS });
    doc.play({ sampleDuration: 1000 });

    setNow(2000);
    view.frame();

    expect(doc.sample).toBe(0);
    expect(doc.playing).toBe(true);
  });

  it("pauses at the end of a clock whose range is clamped", async () => {
    const { view } = makeFakeView();
    setNow(0);
    const doc = await initPlugin(view).load({
      data: [
        { id: "document", clock: { range: "CLAMPED" } },
        ...POLYGONS.slice(1),
      ],
    });
    doc.play({ sampleDuration: 1000 });

    setNow(2500);
    view.frame();

    expect(doc.sample).toBe(2);
    expect(doc.playing).toBe(false);
  });
});

describe("deleting", () => {
  it("removes a document's layer before its source", async () => {
    const { view, layers, sources } = makeFakeView();
    const doc = await initPlugin(view).load({ data: POLYGONS });

    doc.delete();

    expect(view.off).toHaveBeenCalledWith(
      "preUpdate",
      view.on.mock.calls[0][1],
    );
    expect(layers[0].delete).toHaveBeenCalledOnce();
    expect(sources[0].delete).toHaveBeenCalledOnce();
    expect(layers[0].delete.mock.invocationCallOrder[0]).toBeLessThan(
      sources[0].delete.mock.invocationCallOrder[0],
    );
  });

  it("removes every loaded document when the plugin is disposed", async () => {
    const { view, layers } = makeFakeView();
    const plugin = initPlugin(view);
    await plugin.load({ data: POLYGONS });
    await plugin.load({ data: [LINE] });

    plugin.dispose();

    expect(layers.map((layer) => layer.delete.mock.calls.length)).toEqual([
      1, 1,
    ]);
  });
});

describe("CZMLDocument moving packets", () => {
  const MOVING: CZMLPacket[] = [
    { id: "document", version: "1.0" },
    {
      id: "walker",
      position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
      point: { pixelSize: 5, color: { rgba: [255, 0, 0, 255] } },
    },
    {
      id: "ball",
      availability: `${T0}/${T2}`,
      position: { cartographicDegrees: [T0, 139, 35, 0, T2, 140, 36, 0] },
      model: { gltf: "ball.glb", scale: 2, minimumPixelSize: 3 },
      orientation: { velocityReference: "#position" },
    },
  ];

  type MotionConfig = {
    sampledPositions: {
      objects: {
        id: string;
        times: number[];
        properties: Record<string, unknown>;
      }[];
      time?: number;
      heading: number | "direction";
    };
    targets: { mesh: unknown; filter: (object: MotionObject) => boolean }[];
  };
  type MeshConfig = {
    points?: { pixelSize: number };
    scale?: { x: number; y: number; z: number };
    gltfModels?: { url: string; minimumPixelSize: number };
    pickable: boolean;
  };

  it("adds one motion per group, moving a points mesh and a mesh per glTF", async () => {
    const { view, meshes, motions } = makeFakeView();
    const plugin = initPlugin(view);
    const doc = await plugin.load({ data: MOVING });

    expect(doc.motions).toHaveLength(2);
    expect(motions).toHaveLength(2);
    // Each group has a points mesh; the model group adds its glTF.
    expect(doc.meshes).toHaveLength(3);
    const configs = view.addMotion.mock.calls.map(
      ([config]) => config as MotionConfig,
    );
    const point = configs.find((c) => c.sampledPositions.heading === 0);
    const model = configs.find(
      (c) => c.sampledPositions.heading === "direction",
    );
    expect(point?.sampledPositions.objects.map((o) => o.id)).toEqual([
      "walker",
    ]);
    expect(point?.sampledPositions.objects[0].properties).toEqual({
      id: "walker",
      model: "point",
    });
    expect(model?.sampledPositions.objects[0].properties).toEqual({
      id: "ball",
      model: "0",
    });
    expect(model?.sampledPositions.objects[0].times).toEqual([
      Date.parse(T0),
      Date.parse(T2),
    ]);
    expect(model?.sampledPositions.time).toBe(Date.parse(T0));

    const meshConfigs = view.addMesh.mock.calls.map(
      ([config]) => config as MeshConfig,
    );
    expect(meshConfigs.map((c) => c.points?.pixelSize)).toContain(5);
    const gltf = meshConfigs.find((c) => c.gltfModels);
    expect(gltf).toMatchObject({
      scale: { x: 2, y: 2, z: 2 },
      gltfModels: {
        url: new URL("ball.glb", document.baseURI).href,
        minimumPixelSize: 3,
      },
    });
    expect(meshConfigs.every((c) => c.pickable)).toBe(true);
    expect(
      model?.targets.map((t) => [
        meshes.indexOf(t.mesh as (typeof meshes)[number]) >= 0,
        ...["point", "0", "missing"].map((key) =>
          t.filter({ id: key, properties: { model: key } }),
        ),
      ]),
    ).toEqual([
      [true, true, false, false],
      [true, false, true, false],
    ]);
  });

  it("replaces the glTF of every model with the load option", async () => {
    const { view } = makeFakeView();
    const plugin = initPlugin(view);
    await plugin.load({ data: MOVING, model: { url: "other.glb" } });
    const urls = view.addMesh.mock.calls.flatMap(([config]) => {
      const gltf = (config as MeshConfig).gltfModels;
      return gltf ? [gltf.url] : [];
    });
    expect(urls).toEqual(["other.glb"]);
  });

  it("removes what it added when a motion cannot be added, and rejects", async () => {
    const { view, layers, sources, meshes, motions } = makeFakeView();
    view.addMotion.mockImplementationOnce((_desc: unknown) => {
      const motion = {
        update: vi.fn(),
        delete: vi.fn(),
        ref: { destroyed: false, handlers: new Map(), on: vi.fn() },
      };
      motions.push(motion);
      return motion;
    });
    view.addMotion.mockImplementationOnce(() => {
      throw new Error('Unknown motion type "sampledPositions"');
    });
    const plugin = initPlugin(view);

    await expect(plugin.load({ data: [...MOVING, LINE] })).rejects.toThrow(
      "sampledPositions",
    );
    expect(layers.every((l) => l.delete.mock.calls.length === 1)).toBe(true);
    expect(sources.every((s) => s.delete.mock.calls.length === 1)).toBe(true);
    expect(meshes.every((m) => m.delete.mock.calls.length === 1)).toBe(true);
    expect(motions.every((m) => m.delete.mock.calls.length === 1)).toBe(true);
    expect(layers.length + meshes.length + motions.length).toBeGreaterThan(3);
    expect(view.on).not.toHaveBeenCalled();
  });

  it("draws the packets of a glTF that does not load as points", async () => {
    const { view, meshes, motions } = makeFakeView();
    const plugin = initPlugin(view);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await plugin.load({ data: MOVING });
    const gltfIndex = view.addMesh.mock.calls.findIndex(
      ([config]) => (config as MeshConfig).gltfModels,
    );
    const motion = motions[view.addMotion.mock.calls.length - 1];
    meshes[gltfIndex].ref.handlers.get("error")?.(new Error("404"));
    const calls = motion.update.mock.calls;
    const [update] = calls[calls.length - 1] as [MotionConfig];
    const configs = view.addMotion.mock.calls;
    const [config] = configs[configs.length - 1] as [MotionConfig];
    const model = { id: "ball", properties: { model: "0" } };
    expect(config.targets[0].filter(model)).toBe(false);
    expect(update.targets[0].filter(model)).toBe(true);
    expect(
      update.targets[0].filter({ id: "point", properties: { model: "point" } }),
    ).toBe(true);
    expect(
      update.targets[0].filter({ id: "other", properties: { model: "other" } }),
    ).toBe(false);
    expect(update.targets[1].filter).toBe(config.targets[1].filter);
  });

  it("gives the motions the document time when it is set or plays, and deletes them with it", async () => {
    const { view, meshes, motions } = makeFakeView();
    const plugin = initPlugin(view);
    setNow(0);
    const doc = await plugin.load({ data: MOVING });

    doc.setTime(Date.parse(T1));
    for (const motion of motions) {
      expect(motion.update).toHaveBeenLastCalledWith({
        sampledPositions: { time: Date.parse(T1) },
      });
    }

    doc.play({ speed: 2 });
    setNow(1000);
    view.frame();
    for (const motion of motions) {
      expect(motion.update).toHaveBeenLastCalledWith({
        sampledPositions: { time: Date.parse(T1) + 2000 },
      });
    }

    doc.delete();
    for (const motion of motions) expect(motion.delete).toHaveBeenCalledOnce();
    for (const mesh of meshes) expect(mesh.delete).toHaveBeenCalledOnce();
  });

  it("keeps the motions' time when the document plays by samples it does not have", async () => {
    const { view, motions } = makeFakeView();
    const plugin = initPlugin(view);
    setNow(0);
    const doc = await plugin.load({ data: MOVING });
    doc.setTime(Date.parse(T1));
    doc.play({ sampleDuration: 500 });
    setNow(1000);
    view.frame();
    for (const motion of motions) {
      for (const [update] of motion.update.mock.calls) {
        expect(Number.isFinite(update.sampledPositions.time)).toBe(true);
      }
    }
  });
});
