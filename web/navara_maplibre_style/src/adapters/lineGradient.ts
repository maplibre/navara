/**
 * Converts a line layer's `line-gradient` into the `gradient` stops of a
 * Navara `polyline` material.
 */

import {
  createExpression,
  latest,
  type StylePropertySpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { Color, LINE_GRADIENT_RAMP_WIDTH } from "@navaramap/three";

import { isMapLibreColor, type StyleLayer } from "../engine/types";

/** A stop of a Navara `polyline` material's `gradient`. */
export type LineGradientStop = {
  progress: number;
  color: Color;
  opacity: number;
};

/** The style's source of a line layer, as far as `line-gradient` reads it. */
type SourceLike = { type: string; lineMetrics?: boolean } | undefined;

const LINE_GRADIENT_SPEC = (
  latest as unknown as Record<string, Record<string, unknown>>
).paint_line["line-gradient"] as StylePropertySpecification;

/** A straight-alpha stop from a MapLibre color, which is premultiplied. */
function toStop(progress: number, value: unknown): LineGradientStop {
  const alpha = isMapLibreColor(value) ? (value.a ?? 1) : 0;
  if (!isMapLibreColor(value) || !(alpha > 0)) {
    // MapLibre writes a fully transparent texel as transparent black.
    return { progress, color: new Color(0x000000), opacity: 0 };
  }
  const channel = (c: number) =>
    Math.min(Math.max(Math.round((c / alpha) * 255), 0), 255);
  return {
    progress,
    color: new Color(
      (channel(value.r) << 16) | (channel(value.g) << 8) | channel(value.b),
    ),
    opacity: alpha,
  };
}

/**
 * The `gradient` stops of a line layer's `line-gradient`, or `undefined` when
 * it has none or it cannot be drawn.
 *
 * As MapLibre's color ramp (`renderColorRamp`), the whole expression is
 * evaluated at the progress of every texel of a
 * {@link LINE_GRADIENT_RAMP_WIDTH}-texel ramp, `i / (width - 1)`, so every
 * interpolation type and color space comes out as MapLibre draws it. Two
 * forms keep their own stops instead, which stay exact when the material
 * bakes its ramp over a short part of the line, as MapLibre bakes one per
 * tile's piece: a `step` becomes a pair of stops at each of its inputs, which
 * the material samples without filtering as MapLibre samples a `step` ramp,
 * and a linear `interpolate` of opaque colors keeps its stops, between which
 * MapLibre's premultiplied interpolation is the straight one.
 *
 * MapLibre draws a gradient only for a `geojson` source with
 * `lineMetrics: true`; for any other source this warns and returns
 * `undefined`, so the line draws with `line-color`. A layer with a
 * `line-pattern` also gets none, as MapLibre draws the pattern instead.
 * `globalState` is the `{ key: value }` map `["global-state", key]` reads.
 */
export function toLineGradient(
  styleLayer: StyleLayer,
  source: SourceLike,
  globalState: Record<string, unknown> = {},
): LineGradientStop[] | undefined {
  if (styleLayer.type !== "line") return undefined;
  const paint = styleLayer.paint as Record<string, unknown> | undefined;
  const expression = paint?.["line-gradient"];
  if (expression === undefined) return undefined;
  // MapLibre draws a `line-pattern` instead (`draw_line.ts` picks the pattern
  // program first). With `line-dasharray` it colors the dashes by the
  // gradient (the `line-gradient-dasharray/*` render tests), as Navara does.
  if (paint?.["line-pattern"] !== undefined) return undefined;

  if (source?.type !== "geojson" || source.lineMetrics !== true) {
    console.warn(
      `Line layer "${styleLayer.id}": line-gradient needs a geojson source with "lineMetrics": true; drawing line-color instead.`,
    );
    return undefined;
  }

  const compiled = createExpression(
    expression,
    "paint",
    LINE_GRADIENT_SPEC,
    globalState,
  );
  if (compiled.result === "error") {
    console.warn(
      `Line layer "${styleLayer.id}": invalid line-gradient: ${compiled.value
        .map((e) => e.message)
        .join(", ")}`,
    );
    return undefined;
  }
  const evaluateAt = (progress: number): unknown =>
    compiled.value.evaluate(
      { zoom: 0, lineProgress: progress } as never,
      {
        type: "LineString",
        properties: {},
      } as never,
    );

  if (
    Array.isArray(expression) &&
    expression[0] === "step" &&
    Array.isArray(expression[1]) &&
    expression[1].length === 1 &&
    expression[1][0] === "line-progress"
  ) {
    return stepStops(expression, evaluateAt);
  }
  const linear = linearStops(expression, evaluateAt);
  if (linear) return linear;
  return Array.from({ length: LINE_GRADIENT_RAMP_WIDTH }, (_, i) => {
    const progress = i / (LINE_GRADIENT_RAMP_WIDTH - 1);
    return toStop(progress, evaluateAt(progress));
  });
}

/**
 * Stops for `["interpolate", ["linear"], ["line-progress"], input0, output0,
 * ...]` whose colors are all opaque: one at each input inside the line and at
 * its ends. `undefined` for any other expression.
 */
function linearStops(
  expression: unknown,
  evaluateAt: (progress: number) => unknown,
): LineGradientStop[] | undefined {
  if (
    !Array.isArray(expression) ||
    expression[0] !== "interpolate" ||
    JSON.stringify(expression[1]) !== '["linear"]' ||
    JSON.stringify(expression[2]) !== '["line-progress"]'
  ) {
    return undefined;
  }
  const inputs: number[] = [];
  for (let i = 3; i < expression.length; i += 2) {
    const input = expression[i];
    if (typeof input !== "number") return undefined;
    if (input > 0 && input < 1) inputs.push(input);
  }
  const stops = [0, ...inputs, 1].map((progress) =>
    toStop(progress, evaluateAt(progress)),
  );
  return stops.every((stop) => stop.opacity === 1) ? stops : undefined;
}

/**
 * Stops for a `["step", input, output0, input1, output1, ...]` expression: a
 * pair at each input inside the line, the later stop holding from there on.
 */
function stepStops(
  expression: unknown[],
  evaluateAt: (progress: number) => unknown,
): LineGradientStop[] {
  const inputs: number[] = [];
  for (let i = 3; i < expression.length; i += 2) {
    const input = expression[i];
    if (typeof input === "number" && input > 0 && input <= 1) {
      inputs.push(input);
    }
  }
  const stops = [toStop(0, evaluateAt(0))];
  for (const input of inputs) {
    stops.push({ ...stops[stops.length - 1], progress: input });
    stops.push(toStop(input, evaluateAt(input)));
  }
  stops.push({ ...stops[stops.length - 1], progress: 1 });
  return stops;
}
