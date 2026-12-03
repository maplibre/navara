/**
 * Transitions of paint properties changed with `setPaintProperty`, timed as
 * maplibre-gl-js times them: a change blends from the value shown to the new
 * value between `begin = now + delay` and `end = begin + duration`, along
 * `cubic-in-out`, at the zoom of each evaluation.
 * ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L277-L328
 */
import {
  Color as StyleColor,
  interpolates,
  type TransitionSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { ease, type EvaluatedTransition } from "@navaramap/three";

import { memoByZoom } from "./adapters/toEvaluatedValue";
import { isMapLibreColor, type EvaluationContext } from "./engine/types";

export type PaintValueFn = (ctx: EvaluationContext) => unknown;

/** A paint property moving from the value it showed to a new value. */
export type PaintTransition = {
  /** `performance.now()` milliseconds. */
  begin: number;
  end: number;
  from: PaintValueFn;
  to: PaintValueFn;
  /** Whether `from` reads the zoom. */
  fromFollowsZoom: boolean;
};

export type TransitionTiming = { duration: number; delay: number };

/** The style spec's default of the root `transition`. */
const DEFAULT_TRANSITION: TransitionTiming = { duration: 300, delay: 0 };

/**
 * The timing of one paint property: the root `transition` over the spec
 * default, and the property's own `<name>-transition` over both.
 */
export function resolveTransition(
  root: TransitionSpecification | undefined,
  own: TransitionSpecification | undefined,
): TransitionTiming {
  return {
    duration: own?.duration ?? root?.duration ?? DEFAULT_TRANSITION.duration,
    delay: own?.delay ?? root?.delay ?? DEFAULT_TRANSITION.delay,
  };
}

/**
 * The transition a change from `prior` to `next` starts at `now`, or
 * undefined when the timing has neither a duration nor a delay. While
 * `previous` still runs, the new one starts from the value it shows at `now`.
 */
export function startPaintTransition(
  previous: PaintTransition | undefined,
  prior: { value: PaintValueFn; followsZoom: boolean },
  next: PaintValueFn,
  timing: TransitionTiming,
  now: number,
): PaintTransition | undefined {
  if (!(timing.duration > 0 || timing.delay > 0)) return undefined;
  const begin = now + Math.max(timing.delay, 0);
  let from = prior.value;
  let fromFollowsZoom = prior.followsZoom;
  if (previous && now < previous.end) {
    const shown = previous;
    const t = transitionProgress(shown, now);
    from = memoByZoom((ctx) =>
      interpolatePaintValue(shown.from(ctx), shown.to(ctx), t),
    );
    fromFollowsZoom ||= shown.fromFollowsZoom;
  }
  return {
    begin,
    end: begin + Math.max(timing.duration, 0),
    from,
    to: next,
    fromFollowsZoom,
  };
}

/** The eased progress of `transition` at `now`, 0 before it begins. */
export function transitionProgress(
  transition: PaintTransition,
  now: number,
): number {
  const duration = transition.end - transition.begin;
  if (duration <= 0) return now >= transition.begin ? 1 : 0;
  return ease("cubic-in-out", (now - transition.begin) / duration);
}

/**
 * `a` blended towards `b` by `t`, for the value types of transitionable
 * paint properties: numbers, colors and number arrays. Any other value
 * switches to `b` at the end.
 */
export function interpolatePaintValue(a: unknown, b: unknown, t: number) {
  if (t <= 0) return a;
  if (t >= 1) return b;
  if (typeof a === "number" && typeof b === "number") {
    return interpolates.number(a, b, t);
  }
  if (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((v) => typeof v === "number") &&
    b.every((v) => typeof v === "number")
  ) {
    return interpolates.array(a as number[], b as number[], t);
  }
  const colorA = toStraightColor(a);
  const colorB = toStraightColor(b);
  if (colorA && colorB) {
    // In linear RGB, as the GPU blends a transition's colors; straight sRGB
    // in and out, as the style engine returns colors.
    const [r, g, bl] = [0, 1, 2].map((i) =>
      linearToSrgb(
        interpolates.number(
          srgbToLinear(colorA[i]),
          srgbToLinear(colorB[i]),
          t,
        ),
      ),
    );
    return { r, g, b: bl, a: interpolates.number(colorA[3], colorB[3], t) };
  }
  return a;
}

/** A color value as straight sRGB `[r, g, b, a]`. */
function toStraightColor(
  value: unknown,
): [number, number, number, number] | undefined {
  if (value instanceof StyleColor) return value.rgb;
  if (typeof value === "string") return StyleColor.parse(value)?.rgb;
  if (isMapLibreColor(value)) {
    return [value.r, value.g, value.b, value.a ?? 1];
  }
  return undefined;
}

function srgbToLinear(c: number): number {
  return c < 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  return c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** The transitions still running at `now`; ended ones are removed. */
export function runningTransitions(
  transitions: Map<string, PaintTransition>,
  now: number,
): [string, PaintTransition][] {
  const running: [string, PaintTransition][] = [];
  for (const [name, transition] of transitions) {
    if (now < transition.end) running.push([name, transition]);
    else transitions.delete(name);
  }
  return running;
}

/**
 * The paint properties whose change can blend: their evaluated values are
 * among BLENDED_KEYS on every layer type.
 */
export const BLENDED_PAINT_PROPERTIES: ReadonlySet<string> = new Set([
  "fill-color",
  "fill-opacity",
  "fill-extrusion-color",
  "fill-extrusion-opacity",
  "fill-extrusion-base",
  "fill-extrusion-height",
  "line-color",
  "line-opacity",
  "line-width",
  "circle-color",
  "circle-opacity",
  "text-color",
  "text-opacity",
  "icon-color",
  "icon-opacity",
]);

/** The evaluated values a paint transition can blend. */
const BLENDED_KEYS = [
  "color",
  "opacity",
  "height",
  "extrudedHeight",
  "width",
] as const;

type BlendedKey = (typeof BLENDED_KEYS)[number];
type BlendedValues = Partial<Record<BlendedKey, unknown>>;

type HasToArray = { toArray(): number[] };

const hasToArray = (value: unknown): value is HasToArray =>
  typeof (value as HasToArray | null)?.toArray === "function";

/** Whether two evaluated values are equal; a `Color` keeps its value private. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (hasToArray(a) && hasToArray(b)) {
    const ca = a.toArray();
    const cb = b.toArray();
    return ca.length === cb.length && ca.every((v, i) => v === cb[i]);
  }
  return false;
}

/**
 * The `transition` of one feature's result while paint transitions run:
 * each evaluated value that differs from the one the transitions start from
 * gets their timing and that start value, placed on their timeline at `now`.
 * A value made from several paint properties (a color's alpha and an
 * opacity) whose transitions differ takes the timing of the one that ends
 * last.
 *
 * @param toResult - The evaluated values of a feature for paint values.
 */
export function featureTransition(
  running: readonly [string, PaintTransition][],
  ctx: EvaluationContext,
  paintValues: Record<string, unknown>,
  result: BlendedValues,
  toResult: (paintValues: Record<string, unknown>) => BlendedValues,
  now: number,
): EvaluatedTransition | undefined {
  const fromPaint = { ...paintValues };
  for (const [name, transition] of running) {
    fromPaint[name] = transition.from(ctx);
  }
  const fromResult = toResult(fromPaint);

  let singles: BlendedValues[] | undefined;
  let out: Record<string, unknown> | undefined;
  for (const key of BLENDED_KEYS) {
    const to = result[key];
    const from = fromResult[key];
    if (to === undefined || from === undefined || sameValue(to, from)) {
      continue;
    }
    let timing = running[0][1];
    if (running.length > 1) {
      singles ??= running.map(([name]) =>
        toResult({ ...paintValues, [name]: fromPaint[name] }),
      );
      let found: PaintTransition | undefined;
      for (const [i, [, transition]] of running.entries()) {
        if (sameValue(singles[i][key], to)) continue;
        if (!found || transition.end > found.end) found = transition;
      }
      timing =
        found ?? running.reduce((a, b) => (b[1].end > a[1].end ? b : a))[1];
    }
    out ??= {};
    out[key] = {
      duration: timing.end - timing.begin,
      delay: timing.begin - now,
      easing: "cubic-in-out",
      from,
    };
  }
  return out as EvaluatedTransition | undefined;
}
