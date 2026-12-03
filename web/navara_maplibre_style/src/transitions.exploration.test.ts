/**
 * Every sequence of runtime paint changes, timing changes, clock advances,
 * zoom steps and new features, up to a fixed length, played against the
 * plugin (with a mocked view) and checked against a model of
 * maplibre-gl-js's transitioning values.
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { initSync } from "@navaramap/engine";
import type ThreeView from "@navaramap/three";
import type { Color, ViewContext } from "@navaramap/three";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { MapLibreStylePlugin } from "./MapLibreStylePlugin";

vi.mock("@navaramap/core", () => ({
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  Plugin: class Plugin {},
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  Color: class Color {},
}));
// The engine's Color and curves: the plugin compares and blends what they hold.
vi.mock("@navaramap/three", async () => ({
  default: class {
    addSource() {}
  },
  Color: (await import("../../navara_three/src/Color")).Color,
  TERRARIUM_ELEVATION_DECODER: () => ({}),
  MAPBOX_ELEVATION_DECODER: () => ({}),
  radianToDegree: (rad: number) => (rad * 180) / Math.PI,
  ease: (await import("../../navara_three/src/batchTexture/easing")).ease,
}));
vi.mock("@navaramap/three-plugins", () => ({
  TileJsonPlugin: class {
    init = async () => {};
    addSource = async () => ({ delete: () => {} });
    dispose = () => {};
  },
}));

// ---------------------------------------------------------------------------
// Oracle: maplibre-gl-js `TransitioningPropertyValue`, a tree of prior and
// final values, with Navara's documented differences: a change made during a
// blend starts from the value shown at that moment ("frozen"), a change from
// a value that reads feature data applies at once, and colors blend in linear
// RGB.
// ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L277-L328

type Expr = number | string | unknown[];
type Node =
  | { kind: "value"; expr: Expr }
  | { kind: "blend"; prior: Node; final: Expr; begin: number; end: number }
  | { kind: "frozen"; node: Node; at: number };

const PROPERTIES = { w: 7 };

/** A width as [w], a "#rrggbb" color as its linear RGB components. */
function evalExpr(expr: Expr, zoom: number): number[] {
  if (typeof expr === "number") return [expr];
  if (typeof expr === "string") {
    return [1, 3, 5].map((i) => {
      const c = parseInt(expr.slice(i, i + 2), 16) / 255;
      return c < 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
  }
  if (expr[0] === "get") return [PROPERTIES.w];
  // ["interpolate", ["linear"], ["zoom"], 0, 1, 20, 21]: zoom + 1
  return [zoom + 1];
}

const lerp = (a: number[], b: number[], t: number) =>
  a.map((v, i) => v + (b[i] - v) * t);

function glEaseCubicInOut(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const t2 = t * t;
  const t3 = t2 * t;
  return 4 * (t < 0.5 ? t3 : 3 * (t - t2) + t3 - 0.75);
}

function shown(node: Node, zoom: number, now: number): number[] {
  switch (node.kind) {
    case "value":
      return evalExpr(node.expr, zoom);
    case "frozen":
      return shown(node.node, zoom, node.at);
    case "blend": {
      const final = evalExpr(node.final, zoom);
      if (now >= node.end) return final;
      if (now < node.begin) return shown(node.prior, zoom, now);
      const t = (now - node.begin) / (node.end - node.begin);
      return lerp(shown(node.prior, zoom, now), final, glEaseCubicInOut(t));
    }
  }
}

const readsData = (expr: Expr) => Array.isArray(expr) && expr[0] === "get";

class Oracle {
  node: Node;
  expr: Expr;
  timing = { duration: 300, delay: 0 };
  constructor(expr: Expr) {
    this.expr = expr;
    this.node = { kind: "value", expr };
  }
  set(expr: Expr, now: number) {
    if (JSON.stringify(expr) === JSON.stringify(this.expr)) return;
    const old = this.expr;
    this.expr = expr;
    const { duration, delay } = this.timing;
    if (readsData(old) || readsData(expr) || !(duration > 0 || delay > 0)) {
      this.node = { kind: "value", expr };
      return;
    }
    const running = this.node.kind === "blend" && now < this.node.end;
    const prior: Node = running
      ? { kind: "frozen", node: this.node, at: now }
      : { kind: "value", expr: old };
    this.node = {
      kind: "blend",
      prior,
      final: expr,
      begin: now + delay,
      end: now + delay + duration,
    };
  }
}

// ---------------------------------------------------------------------------
// The engine's side: what a feature shows at `now` after its last
// evaluation (FeatureEvaluator docs: a transition with `from` starts when
// the evaluation is applied, plus its `delay`).

type Evaluation = {
  at: number;
  value: number[];
  transition?: { duration: number; delay?: number; from: number[] };
};

/**
 * Colors blend on linear RGB components, as the GPU blends them.
 */
function engineShows(evaluation: Evaluation, now: number): number[] {
  const t = evaluation.transition;
  if (!t) return evaluation.value;
  const from = t.from;
  const start = evaluation.at + (t.delay ?? 0);
  const linear =
    t.duration > 0
      ? Math.min(Math.max((now - start) / t.duration, 0), 1)
      : now >= start
        ? 1
        : 0;
  return lerp(from, evaluation.value, glEaseCubicInOut(linear));
}

/** A width or an engine `Color` as the components the oracle uses. */
function components(value: unknown): number[] {
  if (typeof value === "number") return [value];
  return (value as Color).toArray();
}

// ---------------------------------------------------------------------------

/** `value`, failing the test when it is missing. */
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing value");
  return value;
}

const ZOOM_EXPR = ["interpolate", ["linear"], ["zoom"], 0, 1, 20, 21];

type Action =
  | { set: Expr }
  | { color: string }
  | { timing: { duration: number; delay?: number } }
  | { advance: number }
  | { zoom: number }
  | "newFeature";

const ACTIONS: Action[] = [
  { set: 3 },
  { set: 9 },
  { set: ZOOM_EXPR },
  { set: ["get", "w"] },
  { color: "#ff8000" },
  { color: "#0040ff" },
  { timing: { duration: 600, delay: 100 } },
  { advance: 150 },
  { advance: 700 },
  { zoom: 2 },
  "newFeature",
];
const DEPTH = 4;
/** Times after the last action at which the shown values are compared. */
const PROBES = [0, 50, 120, 260, 450, 800, 2000];

function* sequences(depth: number): Generator<Action[]> {
  if (depth === 0) {
    yield [];
    return;
  }
  for (const rest of sequences(depth - 1)) {
    for (const action of ACTIONS) yield [...rest, action];
  }
}

async function setup() {
  let now = 1000;
  const camera = { zoom: 10, on: vi.fn(), off: vi.fn() };
  const layer = { delete() {}, on: vi.fn(), forceUpdate: vi.fn(), update() {} };
  const view = {
    addSource: () => ({ delete() {} }),
    addLayer: () => layer,
    addFontFamily() {},
    on() {},
    off() {},
    globe: { color: undefined, opacity: 1, transparent: false },
    camera,
    getZoomLevel: () => camera.zoom,
    setCamera() {},
    zoomLevelToCameraDistance: () => 1,
  } as unknown as ThreeView;
  const style: StyleSpecification = {
    version: 8,
    sources: {
      lines: {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      },
    },
    layers: [
      {
        id: "roads",
        type: "line",
        source: "lines",
        paint: { "line-width": 1, "line-color": "#000000" },
      },
    ],
  };
  const plugin = new MapLibreStylePlugin(style);
  await plugin.init(view, {} as ViewContext);
  const moveListener = must(
    camera.on.mock.calls.find((c) => c[0] === "move"),
  )[1];
  moveListener();
  const handler = must(
    layer.on.mock.calls.find((c) => c[0] === "featureUpdated"),
  )[1] as (event: unknown) => void;
  const evaluate = (): Record<"width" | "color", Evaluation> => {
    let result: Record<string, unknown> = {};
    handler({
      evaluator: {
        evaluate: (fn: (info: unknown) => Record<string, unknown>) => {
          result = fn({
            properties: PROPERTIES,
            featureId: 1,
            meshGeomType: "polyline",
          });
        },
      },
    });
    const transition = result.transition as
      | Record<string, { duration: number; delay?: number; from: unknown }>
      | undefined;
    const read = (key: "width" | "color"): Evaluation => {
      const t = transition?.[key];
      return {
        at: now,
        value: components(result[key]),
        transition: t && { ...t, from: components(t.from) },
      };
    };
    return { width: read("width"), color: read("color") };
  };
  return {
    plugin,
    layer,
    camera,
    moveListener,
    evaluate,
    get now() {
      return now;
    },
    set now(t: number) {
      now = t;
    },
  };
}

describe("paint transitions under every order of events", () => {
  beforeAll(() => {
    const dir = dirname(fileURLToPath(import.meta.url));
    initSync({
      module: readFileSync(
        join(dir, "../../wasm/navara_engine/navara_wasm_bg.wasm"),
      ),
    });
  });

  // standard: MapLibre Style Spec root transition (a feature shows the value maplibre-gl-js shows, whenever it was last evaluated)
  // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L277-L328
  // user: transition-blends-or-applies-at-once
  it(`matches the model for every sequence of ${DEPTH} actions`, async () => {
    let checked = 0;
    const nowSpy = vi.spyOn(performance, "now");
    for (const sequence of sequences(DEPTH)) {
      const h = await setup();
      nowSpy.mockImplementation(() => h.now);
      const oracles = { width: new Oracle(1), color: new Oracle("#000000") };
      // The feature loaded with the layer, re-evaluated whenever the plugin
      // asks for it, and one that appears later.
      let existing = h.evaluate();
      let added: ReturnType<typeof h.evaluate> | undefined;
      for (const action of sequence) {
        h.layer.forceUpdate.mockClear();
        if (action === "newFeature") {
          added = h.evaluate();
        } else if ("set" in action) {
          h.plugin.setPaintProperty("roads", "line-width", action.set);
          oracles.width.set(action.set, h.now);
        } else if ("color" in action) {
          h.plugin.setPaintProperty("roads", "line-color", action.color);
          oracles.color.set(action.color, h.now);
        } else if ("timing" in action) {
          h.plugin.setPaintProperty(
            "roads",
            "line-width-transition",
            action.timing,
          );
          oracles.width.timing = { delay: 0, ...action.timing };
        } else if ("advance" in action) {
          h.now += action.advance;
        } else {
          h.camera.zoom += action.zoom;
          h.moveListener();
        }
        if (h.layer.forceUpdate.mock.calls.length > 0) {
          existing = h.evaluate();
          if (added) added = h.evaluate();
        }
      }
      for (const dt of PROBES) {
        const t = h.now + dt;
        for (const key of ["width", "color"] as const) {
          const expected = shown(oracles[key].node, h.camera.zoom, t);
          for (const feature of added ? [existing, added] : [existing]) {
            const actual = engineShows(feature[key], t);
            if (actual.some((v, i) => Math.abs(v - expected[i]) > 1e-5)) {
              throw new Error(
                `${JSON.stringify(sequence)} ${key} at +${dt} ms: shows ${actual}, expected ${expected} (${JSON.stringify(feature[key])})`,
              );
            }
          }
        }
        checked++;
      }
    }
    nowSpy.mockRestore();
    expect(checked).toBe(ACTIONS.length ** DEPTH * PROBES.length);
  }, 120_000);
});
