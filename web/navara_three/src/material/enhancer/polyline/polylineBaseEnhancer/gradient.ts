import type { Color } from "../../../../Color";

/**
 * Texels of a line gradient's ramp, as MapLibre bakes a `line-gradient`: over
 * a progress range `[lo, hi]`, texel `i` of a ramp `width` texels wide holds
 * the color at progress `lo + (hi - lo) * i / (width - 1)`. A ramp has this
 * many texels unless {@link lineGradientRampWidth} needs more.
 */
export const LINE_GRADIENT_RAMP_WIDTH = 256;

/**
 * Most texels a ramp takes. WebGL 2 guarantees a texture 2048 texels wide
 * only, so the material also keeps a ramp within the device's
 * `MAX_TEXTURE_SIZE`.
 */
export const MAX_LINE_GRADIENT_RAMP_WIDTH = 4096;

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

/** A stop whose color is a straight-alpha sRGB `[r, g, b]` in `[0, 1]`. */
export type PackedLineGradientStop = {
  progress: number;
  srgb: readonly [number, number, number];
  opacity: number;
};

/** A line gradient's validated stops, which a ramp is baked from. */
export type PackedLineGradient = Readonly<{
  /** The stops, with straight-alpha sRGB colors. */
  stops: readonly PackedLineGradientStop[];
  /**
   * Whether the color is the same everywhere between two stops, so it only
   * changes in steps: the ramp is then sampled without filtering, as
   * MapLibre samples a `step` expression.
   */
  stepped: boolean;
  /** Whether a stop has an opacity below 1, which only blending draws. */
  translucent: boolean;
}>;

/**
 * Validates `stops` and packs them for the shader, or returns `undefined` for
 * no stops (no gradient).
 *
 * @throws When a progress or an opacity lies outside `[0, 1]`, or a progress
 *   is below the one before it.
 */
export function packLineGradient(
  stops: readonly LineGradientStop[],
): PackedLineGradient | undefined {
  return packPackedLineGradientStops(
    stops.map((stop) => ({
      progress: stop.progress,
      srgb: stop.color.srgb().toArray(),
      opacity: stop.opacity ?? 1,
    })),
  );
}

/**
 * {@link packLineGradient} for stops whose color is an sRGB hex `0xRRGGBB`,
 * as a layer's `polyline` material holds them.
 *
 * @throws As {@link packLineGradient}.
 */
export function packLineGradientHex(
  stops: readonly { progress: number; color: number; opacity?: number }[],
): PackedLineGradient | undefined {
  return packPackedLineGradientStops(
    stops.map((stop) => ({
      progress: stop.progress,
      srgb: [
        ((stop.color >> 16) & 0xff) / 255,
        ((stop.color >> 8) & 0xff) / 255,
        (stop.color & 0xff) / 255,
      ],
      opacity: stop.opacity ?? 1,
    })),
  );
}

function packPackedLineGradientStops(
  stops: readonly PackedLineGradientStop[],
): PackedLineGradient | undefined {
  if (stops.length === 0) return undefined;
  stops.forEach((stop, index) => {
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
    if (!(stop.opacity >= 0 && stop.opacity <= 1)) {
      throw new RangeError(
        `gradient: stop ${index} has opacity ${stop.opacity}, outside [0, 1]`,
      );
    }
  });

  let stepped = true;
  for (let i = 1; i < stops.length && stepped; i++) {
    const a = stops[i - 1];
    const b = stops[i];
    stepped =
      a.progress === b.progress ||
      (a.opacity === b.opacity && a.srgb.every((c, k) => c === b.srgb[k]));
  }

  return {
    stops,
    stepped,
    translucent: stops.some((stop) => stop.opacity < 1),
  };
}

/**
 * Texels of the ramp of `gradient` over the progress `range`: enough that the
 * closest two of its stops in the range, or a stop and an end of the range,
 * lie four texels apart, so stops close together on a long line keep their
 * places, as MapLibre widens a ramp where a line is seen up close. At least
 * {@link LINE_GRADIENT_RAMP_WIDTH} and at most `maxWidth`, in powers of two.
 *
 * @param maxWidth - The widest ramp the device takes; at most
 *   {@link MAX_LINE_GRADIENT_RAMP_WIDTH}.
 */
export function lineGradientRampWidth(
  gradient: PackedLineGradient,
  range: readonly [number, number] = [0, 1],
  maxWidth = MAX_LINE_GRADIENT_RAMP_WIDTH,
): number {
  const [lo, hi] = range;
  const cap = Math.min(maxWidth, MAX_LINE_GRADIENT_RAMP_WIDTH);
  if (!(hi > lo)) return Math.min(LINE_GRADIENT_RAMP_WIDTH, cap);
  let spacing = Infinity;
  let previous = lo;
  for (const { progress } of gradient.stops) {
    if (progress <= previous || progress >= hi) continue;
    spacing = Math.min(spacing, progress - previous);
    previous = progress;
  }
  spacing = Math.min(spacing, hi - previous);
  const width = 2 ** Math.ceil(Math.log2((4 * (hi - lo)) / spacing));
  return Math.min(Math.max(width, LINE_GRADIENT_RAMP_WIDTH), cap);
}

/**
 * Bakes `gradient` into RGBA8 texels of straight-alpha sRGB over the progress
 * `range`, as MapLibre bakes a `line-gradient` over the part of the line a
 * tile clipped out of it, so a line seen up close keeps the detail of its
 * stops.
 *
 * @param target - Texels to write into, four bytes per texel; a new array of
 *   {@link lineGradientRampWidth} texels when omitted.
 */
export function bakeLineGradientRamp(
  gradient: PackedLineGradient,
  range: readonly [number, number] = [0, 1],
  target: Uint8Array = new Uint8Array(
    lineGradientRampWidth(gradient, range) * 4,
  ),
): Uint8Array {
  const [lo, hi] = range;
  const width = target.length / 4;
  const { stops } = gradient;
  // The texels' progress ascends, so the stop after it only moves forward.
  let upper = 0;
  for (let texel = 0; texel < width; texel++) {
    const progress = lo + ((hi - lo) * texel) / (width - 1);
    while (upper < stops.length && stops[upper].progress <= progress) upper++;
    const rgba = colorBetween(stops, upper, progress);
    for (let k = 0; k < 4; k++) {
      target[texel * 4 + k] = Math.round(rgba[k] * 255);
    }
  }
  return target;
}

/**
 * The straight-alpha sRGB color of `gradient` at `progress`, as the ramp
 * bakes it.
 */
export function lineGradientColorAt(
  gradient: PackedLineGradient,
  progress: number,
): [number, number, number, number] {
  const upper = gradient.stops.findIndex((stop) => stop.progress > progress);
  return colorBetween(
    gradient.stops,
    upper === -1 ? gradient.stops.length : upper,
    progress,
  );
}

/**
 * The straight-alpha sRGB color at `progress`, given `upper`, the first stop
 * past it: linear between the stops on either side, clamped before the first
 * and after the last. Where two stops share a progress, the later one's color
 * starts there.
 */
function colorBetween(
  stops: readonly PackedLineGradientStop[],
  upper: number,
  progress: number,
): [number, number, number, number] {
  const rgba = (
    stop: PackedLineGradientStop,
  ): [number, number, number, number] => [...stop.srgb, stop.opacity];
  if (upper >= stops.length) return rgba(stops[stops.length - 1]);
  if (upper === 0) return rgba(stops[0]);
  const a = rgba(stops[upper - 1]);
  const b = rgba(stops[upper]);
  const t =
    (progress - stops[upper - 1].progress) /
    (stops[upper].progress - stops[upper - 1].progress);
  return a.map((x, k) => x + (b[k] - x) * t) as [
    number,
    number,
    number,
    number,
  ];
}
