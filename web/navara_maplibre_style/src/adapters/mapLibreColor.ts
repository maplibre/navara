import { Color as MapLibreColor } from "@maplibre/maplibre-gl-style-spec";

import { isMapLibreColor } from "../engine/types";

/**
 * A color string or an evaluated color, as a (premultiplied) MapLibre `Color`.
 * Engines differ: JsStyleEngine returns a `Color` instance, already
 * premultiplied; RustStyleEngine returns a plain straight-alpha
 * `{ r, g, b, a }` object (maplibre-expr's `Color`), premultiplied here.
 */
export function toMapLibreColor(value: unknown): MapLibreColor | undefined {
  if (typeof value === "string") return MapLibreColor.parse(value);
  if (value instanceof MapLibreColor) return value;
  if (isMapLibreColor(value)) {
    return new MapLibreColor(value.r, value.g, value.b, value.a ?? 1, false);
  }
  return undefined;
}

/** RGBA color, each component in [0, 1]. */
export type RGBA = [number, number, number, number];

/**
 * A premultiplied color (a MapLibre `Color`) as straight-alpha RGBA. A fully
 * transparent color contributes no color, so it is `[0, 0, 0, 0]`.
 */
export function toStraightRGBA({
  r,
  g,
  b,
  a,
}: {
  r: number;
  g: number;
  b: number;
  a: number;
}): RGBA {
  return a > 0 ? [r / a, g / a, b / a, a] : [0, 0, 0, 0];
}
