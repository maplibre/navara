import {
  ClampToEdgeWrapping,
  DataTexture,
  DataUtils,
  HalfFloatType,
  LinearFilter,
  RGBAFormat,
} from "three";

/**
 * Texels of a heatmap color ramp texture, as MapLibre's: the ramp is
 * evaluated at `i / (RAMP_WIDTH - 1)` and sampled linearly with the density
 * as the texture coordinate.
 */
export const HEATMAP_RAMP_WIDTH = 256;

/**
 * MapLibre's default `heatmap-color`, as `[density, r, g, b, a]` stops in
 * straight-alpha sRGB 0..1: transparent blue, royalblue, cyan, lime, yellow,
 * red.
 */
const DEFAULT_STOPS: readonly (readonly number[])[] = [
  [0, 0, 0, 1, 0],
  [0.1, 65 / 255, 105 / 255, 225 / 255, 1],
  [0.3, 0, 1, 1, 1],
  [0.5, 0, 1, 0, 1],
  [0.7, 1, 1, 0, 1],
  [1, 1, 0, 0, 1],
];

/** MapLibre's default `heatmap-color` ramp, as a `colorMap`. */
export function defaultHeatmapColorMap(): Float32Array {
  const out = new Float32Array(HEATMAP_RAMP_WIDTH * 4);
  for (let i = 0; i < HEATMAP_RAMP_WIDTH; i++) {
    const t = i / (HEATMAP_RAMP_WIDTH - 1);
    let k = 1;
    while (k < DEFAULT_STOPS.length - 1 && DEFAULT_STOPS[k][0] < t) k++;
    const [t0, ...c0] = DEFAULT_STOPS[k - 1];
    const [t1, ...c1] = DEFAULT_STOPS[k];
    const f = Math.min(Math.max((t - t0) / (t1 - t0), 0), 1);
    for (let c = 0; c < 4; c++) {
      out[i * 4 + c] = c0[c] + (c1[c] - c0[c]) * f;
    }
  }
  return out;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * The ramp texels for `colorMap` (straight-alpha sRGB RGBA, entries evenly
 * spaced over density 0..1): premultiplied linear RGBA, so the composite
 * blends like MapLibre's premultiplied ramp in the linear pipeline. A
 * `colorMap` with other than {@link HEATMAP_RAMP_WIDTH} entries is resampled
 * linearly; fewer than one entry gives the default ramp.
 */
export function heatmapRampTexels(
  colorMap: Float32Array | undefined,
): Float32Array {
  const source =
    colorMap && colorMap.length >= 4 ? colorMap : defaultHeatmapColorMap();
  const entries = Math.floor(source.length / 4);
  const out = new Float32Array(HEATMAP_RAMP_WIDTH * 4);
  for (let i = 0; i < HEATMAP_RAMP_WIDTH; i++) {
    const position = (i / (HEATMAP_RAMP_WIDTH - 1)) * (entries - 1);
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, entries - 1);
    const f = position - lower;
    const rgba = [0, 0, 0, 0];
    for (let c = 0; c < 4; c++) {
      const a = source[lower * 4 + c];
      const b = source[upper * 4 + c];
      rgba[c] = Math.min(Math.max(a + (b - a) * f, 0), 1);
    }
    const alpha = rgba[3];
    for (let c = 0; c < 3; c++) {
      out[i * 4 + c] = srgbToLinear(rgba[c]) * alpha;
    }
    out[i * 4 + 3] = alpha;
  }
  return out;
}

/**
 * A ramp texture holding {@link heatmapRampTexels} of `colorMap`. Half float:
 * WebGL 2 filters it linearly everywhere, where a float texture needs
 * `OES_texture_float_linear`, which many phones lack.
 */
export function createHeatmapRampTexture(
  colorMap: Float32Array | undefined,
): DataTexture {
  const texels = heatmapRampTexels(colorMap);
  const half = new Uint16Array(texels.length);
  for (let i = 0; i < texels.length; i++) {
    half[i] = DataUtils.toHalfFloat(texels[i]);
  }
  const texture = new DataTexture(
    half,
    HEATMAP_RAMP_WIDTH,
    1,
    RGBAFormat,
    HalfFloatType,
  );
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearFilter;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}
