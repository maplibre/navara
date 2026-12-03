import { describe, expect, it, vi } from "vitest";

import {
  featureTransition,
  interpolatePaintValue,
  resolveTransition,
  runningTransitions,
  startPaintTransition,
  type PaintTransition,
} from "./transitions";

// The engine's curves, which the shaders compute too.
vi.mock("@navaramap/three", async () => ({
  ease: (await import("../../navara_three/src/batchTexture/easing")).ease,
}));

// Oracle: maplibre-gl-js `easeCubicInOut` and `TransitioningPropertyValue`,
// written out independently of the plugin.
// ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/util/util.ts#L360-L366
function glEaseCubicInOut(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const t2 = t * t;
  const t3 = t2 * t;
  return 4 * (t < 0.5 ? t3 : 3 * (t - t2) + t3 - 0.75);
}

/** The value maplibre-gl-js shows at `now` for a number changed at `changedAt`. */
function glValue(
  prior: number,
  final: number,
  changedAt: number,
  timing: { duration: number; delay: number },
  now: number,
): number {
  const begin = changedAt + timing.delay;
  const end = begin + timing.duration;
  // At the instant a zero-length transition ends, maplibre-gl-js divides 0
  // by 0; the final value is taken there.
  if (now > end || (timing.duration === 0 && now >= end)) return final;
  if (now < begin) return prior;
  const t = (now - begin) / (end - begin);
  return prior + (final - prior) * glEaseCubicInOut(t);
}

/**
 * The value the engine shows at `now` for a property evaluated at
 * `evaluatedAt` with `transition` (FeatureEvaluator docs: a transition
 * starts when the evaluation is applied, plus its `delay`).
 */
function engineValue(
  to: number,
  transition: { duration: number; delay?: number; from?: unknown },
  evaluatedAt: number,
  now: number,
): number {
  const from = transition.from as number;
  const start = evaluatedAt + (transition.delay ?? 0);
  const t = Math.min(Math.max((now - start) / transition.duration, 0), 1);
  return from + (to - from) * glEaseCubicInOut(t);
}

/** `value`, failing the test when it is missing. */
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing value");
  return value;
}

const constant = (value: unknown) => (): unknown => value;

describe("resolveTransition", () => {
  // standard: MapLibre Style Spec root transition (default 300 ms, no delay; `*-transition` overrides per key)
  // ref: https://maplibre.org/maplibre-style-spec/transition/
  it("takes the spec default, the root transition, then the property's own", () => {
    expect(resolveTransition(undefined, undefined)).toEqual({
      duration: 300,
      delay: 0,
    });
    expect(resolveTransition({ duration: 1000, delay: 50 }, undefined)).toEqual(
      { duration: 1000, delay: 50 },
    );
    expect(
      resolveTransition({ duration: 1000, delay: 50 }, { duration: 200 }),
    ).toEqual({ duration: 200, delay: 50 });
  });
});

describe("startPaintTransition", () => {
  // standard: MapLibre Style Spec root transition (no blend without a duration or delay)
  // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L293
  it("starts nothing when the timing has neither a duration nor a delay", () => {
    const prior = { value: constant(1), followsZoom: false };
    expect(
      startPaintTransition(
        undefined,
        prior,
        constant(2),
        { duration: 0, delay: 0 },
        0,
      ),
    ).toBeUndefined();
    expect(
      startPaintTransition(
        undefined,
        prior,
        constant(2),
        { duration: 0, delay: 10 },
        0,
      ),
    ).toMatchObject({ begin: 10, end: 10 });
  });

  // standard: MapLibre Style Spec root transition (a change during a transition starts from the value shown)
  // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L319-L326
  it("starts a change made during a transition from the value it shows then", () => {
    const timing = { duration: 1000, delay: 0 };
    const first = must(
      startPaintTransition(
        undefined,
        { value: constant(0), followsZoom: false },
        constant(10),
        timing,
        0,
      ),
    );
    const second = must(
      startPaintTransition(
        first,
        { value: constant(10), followsZoom: false },
        constant(20),
        timing,
        250,
      ),
    );
    expect(second.from({ properties: undefined })).toBeCloseTo(
      glValue(0, 10, 0, timing, 250),
      10,
    );
    // Before the first transition begins, its prior value is shown.
    const delayed = must(
      startPaintTransition(
        undefined,
        { value: constant(0), followsZoom: false },
        constant(10),
        { duration: 1000, delay: 500 },
        0,
      ),
    );
    const replaced = must(
      startPaintTransition(
        delayed,
        { value: constant(10), followsZoom: true },
        constant(20),
        timing,
        100,
      ),
    );
    expect(replaced.from({ properties: undefined })).toBe(0);
    expect(replaced.fromFollowsZoom).toBe(true);
  });
});

describe("interpolatePaintValue", () => {
  it("blends numbers, number arrays and colors, and switches anything else at the end", () => {
    expect(interpolatePaintValue(0, 10, 0.25)).toBe(2.5);
    expect(interpolatePaintValue([0, 0], [4, 8], 0.5)).toEqual([2, 4]);
    // Half way from black to magenta is linear 0.5, sRGB 0.7354.
    const color = interpolatePaintValue(
      "#000000",
      { r: 1, g: 0, b: 1, a: 1 },
      0.5,
    ) as { r: number; g: number; b: number; a: number };
    expect(color.r).toBeCloseTo(0.7354, 3);
    expect(color).toMatchObject({ g: 0, a: 1 });
    // Colors from the style engine are straight sRGB; they blend in linear
    // RGB, as the GPU blends a transition's colors.
    const translucent = interpolatePaintValue(
      { r: 1, g: 0, b: 0, a: 1 },
      { r: 0, g: 0, b: 1, a: 0 },
      0.5,
    ) as { r: number; g: number; b: number; a: number };
    expect(translucent.r).toBeCloseTo(0.7354, 3);
    expect(translucent.g).toBe(0);
    expect(translucent.b).toBeCloseTo(0.7354, 3);
    expect(translucent.a).toBe(0.5);
    expect(interpolatePaintValue("a", "b", 0.5)).toBe("a");
    expect(interpolatePaintValue("a", "b", 1)).toBe("b");
  });
});

describe("runningTransitions", () => {
  it("drops the transitions that ended", () => {
    const transitions = new Map<string, PaintTransition>([
      [
        "a",
        {
          begin: 0,
          end: 100,
          from: constant(0),
          to: constant(1),
          fromFollowsZoom: false,
        },
      ],
      [
        "b",
        {
          begin: 0,
          end: 300,
          from: constant(0),
          to: constant(1),
          fromFollowsZoom: false,
        },
      ],
    ]);
    expect(runningTransitions(transitions, 100).map(([name]) => name)).toEqual([
      "b",
    ]);
    expect([...transitions.keys()]).toEqual(["b"]);
  });
});

describe("featureTransition", () => {
  const toResult = (paint: Record<string, unknown>) => ({
    width: paint["line-width"] as number,
    opacity: (paint["line-opacity"] as number) * (paint["alpha"] as number),
  });
  const ctx = { properties: undefined };

  // standard: MapLibre Style Spec root transition (a feature evaluated any time during the blend shows the value maplibre-gl-js shows)
  // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L298-L327
  it("places each evaluation on the transition's timeline", () => {
    for (const timing of [
      { duration: 300, delay: 0 },
      { duration: 1000, delay: 200 },
      { duration: 0, delay: 100 },
    ]) {
      const changedAt = 1000;
      const transition = must(
        startPaintTransition(
          undefined,
          { value: constant(2), followsZoom: false },
          constant(8),
          timing,
          changedAt,
        ),
      );
      // Evaluated at the change, part way, and in the delay; shown later.
      for (const evaluatedAt of [1000, 1050, 1150, 1290, 1400]) {
        const running = runningTransitions(
          new Map([["line-width", transition]]),
          evaluatedAt,
        );
        if (running.length === 0) continue;
        const paint = { "line-width": 8, "line-opacity": 1, alpha: 1 };
        const out = featureTransition(
          running,
          ctx,
          paint,
          toResult(paint),
          toResult,
          evaluatedAt,
        );
        expect(out?.width?.easing).toBe("cubic-in-out");
        expect(out?.opacity).toBeUndefined();
        for (let now = evaluatedAt; now <= changedAt + 1500; now += 25) {
          const expected = glValue(2, 8, changedAt, timing, now);
          const shown =
            timing.duration > 0
              ? engineValue(8, must(out?.width), evaluatedAt, now)
              : now >= evaluatedAt + (must(out?.width).delay ?? 0)
                ? 8
                : 2;
          expect(shown).toBeCloseTo(expected, 6);
        }
      }
    }
  });

  // Like @navaramap/three's Color: the value is private, read by toArray().
  class OpaqueColor {
    #rgb: [number, number, number];
    constructor(r: number, g: number, b: number) {
      this.#rgb = [r, g, b];
    }
    toArray() {
      return [...this.#rgb];
    }
  }

  it("leaves a color out of a transition that does not change it", () => {
    const opacity: PaintTransition = {
      begin: 0,
      end: 300,
      from: constant(0),
      to: constant(1),
      fromFollowsZoom: false,
    };
    const color: PaintTransition = { ...opacity, end: 1000, from: constant(0) };
    const toColorResult = (paint: Record<string, unknown>) => ({
      color: new OpaqueColor(paint["c"] as number, 0, 0),
      opacity: paint["o"] as number,
    });
    const paint = { c: 1, o: 1 };
    const out = featureTransition(
      [
        ["o", opacity],
        ["c", color],
      ],
      ctx,
      paint,
      toColorResult(paint),
      toColorResult,
      0,
    );
    expect(out?.color).toMatchObject({ duration: 1000 });
    expect(out?.opacity).toMatchObject({ duration: 300 });

    const onlyOpacity = featureTransition(
      [["o", opacity]],
      ctx,
      paint,
      toColorResult(paint),
      toColorResult,
      0,
    );
    expect(onlyOpacity?.color).toBeUndefined();
  });

  it("gives a value made from two properties the timing that ends last", () => {
    const short: PaintTransition = {
      begin: 0,
      end: 100,
      from: constant(0),
      to: constant(1),
      fromFollowsZoom: false,
    };
    const long: PaintTransition = { ...short, end: 500, from: constant(1) };
    const paint = { "line-width": 4, "line-opacity": 1, alpha: 0.5 };
    const out = featureTransition(
      [
        ["line-opacity", short],
        ["alpha", long],
      ],
      ctx,
      paint,
      toResult(paint),
      toResult,
      0,
    );
    expect(out?.opacity).toMatchObject({ duration: 500, delay: 0, from: 0 });
    expect(out?.width).toBeUndefined();
  });
});
