import type { Color } from "../../../../Color";

/**
 * Most stops a line gradient takes: the shader's uniform arrays hold this
 * many (`NVR_LINE_GRADIENT_MAX_STOPS`).
 */
export const MAX_LINE_GRADIENT_STOPS = 16;

/**
 * A stop of a line gradient, as MapLibre's `line-gradient` takes it over
 * `["line-progress"]`.
 */
export type LineGradientStop = {
  /**
   * Where the stop lies along the line, from `0` at its first position to `1`
   * at its last, by length.
   */
  progress: number;
  color: Color;
  /** Opacity of the line at the stop, from `0` to `1`. Defaults to `1`. */
  opacity?: number;
};

/** A line gradient as the polyline shader takes it. */
export type PackedLineGradient = Readonly<{
  /** Number of stops, from 1 to {@link MAX_LINE_GRADIENT_STOPS}. */
  count: number;
  /**
   * The stops' progress in ascending order, padded to
   * {@link MAX_LINE_GRADIENT_STOPS} (`vec4[MAX / 4]`).
   */
  progress: Float32Array;
  /**
   * The stops' straight-alpha sRGB colors, RGBA per stop, padded to
   * {@link MAX_LINE_GRADIENT_STOPS} (`vec4[MAX]`).
   */
  colors: Float32Array;
  /** Whether a stop has an opacity below 1, which only blending draws. */
  translucent: boolean;
}>;

/**
 * Validates `stops` and packs them for the shader, or returns `undefined` for
 * no stops (no gradient).
 *
 * @throws When there are more than {@link MAX_LINE_GRADIENT_STOPS} stops, a
 *   progress or an opacity lies outside `[0, 1]`, or a progress is below the
 *   one before it.
 */
export function packLineGradient(
  stops: readonly LineGradientStop[],
): PackedLineGradient | undefined {
  if (stops.length === 0) return undefined;
  if (stops.length > MAX_LINE_GRADIENT_STOPS) {
    throw new RangeError(
      `gradient: ${stops.length} stops, at most ${MAX_LINE_GRADIENT_STOPS} are supported`,
    );
  }

  const progress = new Float32Array(MAX_LINE_GRADIENT_STOPS);
  const colors = new Float32Array(MAX_LINE_GRADIENT_STOPS * 4);
  let translucent = false;
  stops.forEach((stop, index) => {
    const opacity = stop.opacity ?? 1;
    if (!(stop.progress >= 0 && stop.progress <= 1)) {
      throw new RangeError(
        `gradient: stop ${index} has progress ${stop.progress}, outside [0, 1]`,
      );
    }
    if (index > 0 && stop.progress < stops[index - 1].progress) {
      throw new RangeError(
        `gradient: stop ${index} has progress ${stop.progress}, below the ${stops[index - 1].progress} of the stop before it`,
      );
    }
    if (!(opacity >= 0 && opacity <= 1)) {
      throw new RangeError(
        `gradient: stop ${index} has opacity ${opacity}, outside [0, 1]`,
      );
    }
    progress[index] = stop.progress;
    const [r, g, b] = stop.color.srgb().toArray();
    colors.set([r, g, b, opacity], index * 4);
    translucent ||= opacity < 1;
  });

  return { count: stops.length, progress, colors, translucent };
}
