import { describe, expect, it, vi } from "vitest";

import cases from "../../../../crates/navara_parser/src/property_path_cases.json";

import { TREE_DEFAULTS, TreesPlugin, propertyText, treesGrowIn } from "./index";

// The real @navaramap/three loads WASM at import. The plugin needs `Plugin`
// as a base class, `Color` and `scatterModelTopColor` at run time.
const topColors = vi.hoisted(() => new Map<string, [number, number, number]>());
vi.mock("@navaramap/three", () => {
  class Color {
    rgb: [number, number, number] = [0, 0, 0];
    setRGBLinear(r: number, g: number, b: number) {
      this.rgb = [r, g, b];
      return this;
    }
    toArray() {
      return this.rgb;
    }
  }
  return {
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class
    default: class ThreeView {},
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class
    Plugin: class Plugin {},
    Color,
    scatterModelTopColor: vi.fn(async (url: string) => {
      const rgb = topColors.get(url);
      return rgb && new Color().setRGBLinear(...rgb);
    }),
  };
});

type Handler = (arg: unknown) => void;

/** A view that records the layers added and their events. */
function fakeView() {
  const layers: {
    desc: Record<string, unknown>;
    updates: Record<string, unknown>[];
    forceUpdate: ReturnType<typeof vi.fn>;
    handlers: Map<string, Handler[]>;
    emit(event: string, arg?: unknown): void;
  }[] = [];
  const view = {
    addLayer: vi.fn((desc: Record<string, unknown>) => {
      const handlers = new Map<string, Handler[]>();
      const on = (event: string, f: Handler) =>
        handlers.set(event, [...(handlers.get(event) ?? []), f]);
      const layer = {
        desc,
        updates: [] as Record<string, unknown>[],
        handlers,
        emit: (event: string, arg?: unknown) =>
          handlers.get(event)?.forEach((f) => f(arg)),
        on,
        once: on,
        update: (u: Record<string, unknown>) => layer.updates.push(u),
        forceUpdate: vi.fn(),
      };
      layers.push(layer);
      return layer;
    }),
  };
  return { view, layers };
}

async function plugin() {
  const { view, layers } = fakeView();
  const trees = new TreesPlugin();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await trees.init(view as any, {} as any);
  return { trees, layers };
}

/** Runs an evaluator callback on `properties` and returns its result. */
function evaluateOn(
  layer: { emit(event: string, arg?: unknown): void },
  properties: Record<string, unknown>,
) {
  let result: unknown;
  layer.emit("featureCreated", {
    evaluator: {
      evaluate: (cb: (f: unknown) => unknown, options: unknown) => {
        result = { values: cb({ properties }), options };
      },
    },
  });
  return result;
}

describe("TreesPlugin", () => {
  it("throws before view.init()", () => {
    expect(() =>
      new TreesPlugin().addLayer({ source: "s", trees: { url: "a.glb" } }),
    ).toThrow(/after view.init/);
  });

  it("adds a scatter layer whose own fields win over the tree defaults", async () => {
    const { trees, layers } = await plugin();
    const added = trees.addLayer({
      source: "s",
      sourceLayers: ["landcover"],
      trees: { url: "a.glb", size: 20 },
    });
    expect(added.canopy).toBeUndefined();
    expect(layers.map((l) => l.desc)).toEqual([
      {
        type: "vector",
        source: "s",
        sourceLayers: ["landcover"],
        scatter: { ...TREE_DEFAULTS, url: "a.glb", size: 20 },
      },
    ]);
  });

  it("adds a canopy of a given color over the same source layers", async () => {
    const { trees, layers } = await plugin();
    const color = { toArray: () => [0, 1, 0] };
    trees.addLayer({
      source: "s",
      sourceLayers: ["landcover"],
      trees: { url: "a.glb" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      canopy: { color: color as any },
    });
    expect(layers[1].desc).toEqual({
      type: "vector",
      source: "s",
      sourceLayers: ["landcover"],
      polygon: { clampToGround: true, color, show: true },
    });
    expect(evaluateOn(layers[1], {})).toMatchObject({
      values: { show: true },
    });
  });

  it("colors the canopy by the models' top colors mixed by weight, shown once loaded", async () => {
    topColors.set("oak.glb", [0, 0.4, 0]);
    topColors.set("pine.glb", [0.4, 0, 0]);
    const { trees, layers } = await plugin();
    trees.addLayer({
      source: "s",
      trees: {
        models: [
          { url: "oak.glb", weight: 3 },
          { url: "pine.glb" },
          { url: "missing.glb", weight: 10 },
        ],
      },
      canopy: true,
    });
    expect(layers[1].desc.polygon).toEqual({
      clampToGround: true,
      color: undefined,
      show: false,
    });
    await vi.waitFor(() => expect(layers[1].updates).toHaveLength(1));
    const update = layers[1].updates[0] as {
      polygon: { color: { toArray(): number[] }; show: boolean };
    };
    expect(update.polygon.show).toBe(true);
    const [r, g, b] = update.polygon.color.toArray();
    expect([r, g, b].map((c) => c.toFixed(3))).toEqual([
      "0.100",
      "0.300",
      "0.000",
    ]);
  });

  it("leaves the canopy's show to the user once they set it", async () => {
    topColors.set("oak.glb", [0, 0.4, 0]);
    const { trees, layers } = await plugin();
    trees.addLayer({ source: "s", trees: { url: "oak.glb" }, canopy: true });
    layers[1].emit("updated", { type: "vector", polygon: { show: false } });
    await vi.waitFor(() => expect(layers[1].updates).toHaveLength(1));
    expect(layers[1].updates[0]).not.toHaveProperty("polygon.show");
  });

  it("hides the canopy when the trees' new models cannot load", async () => {
    topColors.set("oak.glb", [0, 0.4, 0]);
    const { trees, layers } = await plugin();
    trees.addLayer({ source: "s", trees: { url: "oak.glb" }, canopy: true });
    await vi.waitFor(() => expect(layers[1].updates).toHaveLength(1));
    layers[0].emit("updated", {
      type: "vector",
      scatter: { url: "missing.glb" },
    });
    await vi.waitFor(() => expect(layers[1].updates).toHaveLength(2));
    expect(layers[1].updates[1]).toEqual({
      type: "vector",
      polygon: { show: false },
    });
  });

  it("keeps a tree default that the trees leave undefined", async () => {
    const { trees, layers } = await plugin();
    trees.addLayer({ source: "s", trees: { url: "a.glb", size: undefined } });
    expect(layers[0].desc.scatter).toMatchObject({ size: 12 });
  });

  it("keeps the canopy hidden when no model loads, and after it is deleted", async () => {
    topColors.set("oak.glb", [0, 0.4, 0]);
    const { trees, layers } = await plugin();
    trees.addLayer({
      source: "s",
      trees: { url: "missing.glb" },
      canopy: true,
    });
    trees.addLayer({ source: "s", trees: { url: "oak.glb" }, canopy: true });
    layers[3].emit("deleted");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(layers[1].updates).toEqual([]);
    expect(layers[3].updates).toEqual([]);
  });

  it("shows the canopy only where the trees grow, reading only modelProperty", async () => {
    const { trees, layers } = await plugin();
    trees.addLayer({
      source: "s",
      trees: {
        modelProperty: "class",
        models: [{ url: "a.glb", values: ["wood", "3"] }],
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      canopy: { color: {} as any },
    });
    const canopy = layers[1];
    expect(evaluateOn(canopy, { class: "wood" })).toEqual({
      values: { show: true },
      options: { filters: ["class"] },
    });
    expect(evaluateOn(canopy, { class: "grass" })).toMatchObject({
      values: { show: false },
    });
    expect(canopy.handlers.get("featureUpdated")).toHaveLength(1);
  });

  it("reads only the top-level property of a nested modelProperty", async () => {
    const { trees, layers } = await plugin();
    trees.addLayer({
      source: "s",
      trees: {
        modelProperty: ["attrs", "class"],
        models: [{ url: "a.glb", values: ["wood"] }],
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      canopy: { color: {} as any },
    });
    expect(
      evaluateOn(layers[1], { attrs: JSON.stringify({ class: "wood" }) }),
    ).toEqual({ values: { show: true }, options: { filters: ["attrs"] } });
  });
});

describe("TreesPlugin canopy after trees.update", () => {
  async function forest() {
    const { trees, layers } = await plugin();
    trees.addLayer({
      source: "s",
      trees: {
        modelProperty: "class",
        models: [{ url: "a.glb", values: ["wood"] }],
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      canopy: { color: {} as any },
    });
    const [treesLayer, canopy] = layers;
    return { treesLayer, canopy };
  }

  it("re-reads the trees' merged fields", async () => {
    const { treesLayer, canopy } = await forest();
    treesLayer.emit("updated", {
      type: "vector",
      scatter: { models: [{ url: "a.glb", values: ["grass"] }] },
    });
    expect(canopy.forceUpdate).toHaveBeenCalledOnce();
    expect(evaluateOn(canopy, { class: "grass" })).toMatchObject({
      values: { show: true },
    });
    expect(evaluateOn(canopy, { class: "wood" })).toMatchObject({
      values: { show: false },
    });
  });

  it("is not re-evaluated when no field it reads changed", async () => {
    const { treesLayer, canopy } = await forest();
    treesLayer.emit("updated", { type: "vector", scatter: { size: 5 } });
    treesLayer.emit("updated", { type: "vector", point: { show: true } });
    expect(canopy.forceUpdate).not.toHaveBeenCalled();
  });

  it("keeps a field an update leaves undefined or null, as the engine", async () => {
    const { treesLayer, canopy } = await forest();
    treesLayer.emit("updated", {
      type: "vector",
      scatter: { modelProperty: undefined, models: null, density: 200 },
    });
    expect(evaluateOn(canopy, { class: "grass" })).toMatchObject({
      values: { show: false },
    });
  });

  it("is not re-evaluated for an equal list given again", async () => {
    const { treesLayer, canopy } = await forest();
    treesLayer.emit("updated", {
      type: "vector",
      scatter: { models: [{ url: "a.glb", values: ["wood"] }] },
    });
    expect(canopy.forceUpdate).not.toHaveBeenCalled();
  });

  it("hides where the trees no longer fill polygons", async () => {
    for (const scatter of [{ geometryTypes: ["point"] }, { density: 0 }]) {
      const { treesLayer, canopy } = await forest();
      treesLayer.emit("updated", { type: "vector", scatter });
      expect(evaluateOn(canopy, { class: "wood" })).toMatchObject({
        values: { show: false },
      });
    }
  });

  it("recolors after the models change, the older result dropped", async () => {
    topColors.set("oak.glb", [0, 0.4, 0]);
    topColors.set("pine.glb", [0.4, 0, 0]);
    const { trees, layers } = await plugin();
    trees.addLayer({ source: "s", trees: { url: "oak.glb" }, canopy: true });
    layers[0].emit("updated", { type: "vector", scatter: { url: "pine.glb" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const colors = layers[1].updates.map((u) =>
      (u as { polygon: { color: { toArray(): number[] } } }).polygon.color
        .toArray()
        .slice(0, 3),
    );
    expect(colors).toEqual([[0.4, 0, 0]]);
  });
});

describe("propertyText", () => {
  it("reads every shared case as the engine's reader does", () => {
    const read = cases.cases.map(({ path }) => [
      path,
      propertyText(cases.properties, path),
    ]);
    const listed = cases.cases.map(({ path, text }) => [
      path,
      text ?? undefined,
    ]);
    expect(read).toEqual(listed);
  });
});

describe("treesGrowIn", () => {
  const models = [{ url: "a.glb", values: ["wood", "3", "true"] }];

  it("is every feature without modelProperty", () => {
    expect(treesGrowIn({ url: "a.glb" }, undefined)).toBe(true);
    // One model is no choice: its values are not read.
    expect(treesGrowIn({ models }, { class: "grass" })).toBe(true);
  });

  it("is no feature for models that list values, without modelProperty", () => {
    // As the engine: with no property, no feature has a value to match.
    const trees = { models: [...models, { url: "b.glb", values: ["x"] }] };
    expect(treesGrowIn(trees, { class: "wood" })).toBe(false);
    expect(
      treesGrowIn({ models: [...trees.models, { url: "c.glb" }] }, {}),
    ).toBe(true);
  });

  it("matches the value's text as the engine does", () => {
    const trees = { modelProperty: "class", models };
    expect(treesGrowIn(trees, { class: "wood" })).toBe(true);
    expect(treesGrowIn(trees, { class: 3 })).toBe(true);
    expect(treesGrowIn(trees, { class: true })).toBe(true);
    expect(treesGrowIn(trees, { class: "grass" })).toBe(false);
    expect(treesGrowIn(trees, {})).toBe(false);
  });

  it("is every feature when a model lists no values", () => {
    for (const values of [undefined, []]) {
      const trees = {
        modelProperty: "class",
        models: [{ url: "a.glb", values }],
      };
      expect(treesGrowIn(trees, { class: "grass" })).toBe(true);
      expect(treesGrowIn(trees, {})).toBe(true);
    }
  });

  it("reads a path into nested objects, also in JSON text, as the engine does", () => {
    const trees = { modelProperty: ["attrs", "tree", "species"], models };
    const nested = { attrs: { tree: { species: "wood" } } };
    expect(treesGrowIn(trees, nested)).toBe(true);
    expect(treesGrowIn(trees, { attrs: JSON.stringify(nested.attrs) })).toBe(
      true,
    );
    expect(
      treesGrowIn(trees, { attrs: { tree: JSON.stringify({ species: 3 }) } }),
    ).toBe(true);
    expect(treesGrowIn(trees, { attrs: { tree: { species: "grass" } } })).toBe(
      false,
    );
    expect(treesGrowIn(trees, { attrs: "not json" })).toBe(false);
    expect(treesGrowIn(trees, { attrs: { tree: [1] } })).toBe(false);
    expect(
      treesGrowIn({ ...trees, modelProperty: ["attrs", "tree"] }, nested),
    ).toBe(false);
    expect(treesGrowIn({ ...trees, modelProperty: [] }, nested)).toBe(false);
  });

  it("skips models of weight 0", () => {
    const trees = {
      modelProperty: "class",
      models: [{ url: "a.glb", weight: 0 }, ...models],
    };
    expect(treesGrowIn(trees, { class: "grass" })).toBe(false);
    expect(treesGrowIn(trees, { class: "wood" })).toBe(true);
  });
});
