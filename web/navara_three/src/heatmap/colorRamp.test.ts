import { describe, expect, it } from "vitest";

import {
  createHeatmapRampTexture,
  defaultHeatmapColorMap,
  HEATMAP_RAMP_WIDTH,
  heatmapRampTexels,
} from "./colorRamp";

const texel = (texels: Float32Array, i: number) =>
  Array.from(texels.subarray(i * 4, i * 4 + 4));

describe("defaultHeatmapColorMap", () => {
  // standard: MapLibre Style Spec layers heatmap-color (default)
  // ref: https://maplibre.org/maplibre-style-spec/layers/#heatmap-color
  it("is MapLibre's default ramp: transparent blue at 0, red at 1", () => {
    const map = defaultHeatmapColorMap();
    expect(map.length).toBe(HEATMAP_RAMP_WIDTH * 4);
    expect(texel(map, 0)).toEqual([0, 0, 1, 0]);
    expect(texel(map, 255)).toEqual([1, 0, 0, 1]);
    // Density 0.5 is between entries 127 and 128, both close to lime.
    const [r, g, b, a] = texel(map, 128);
    expect(r).toBeCloseTo(0.02, 1);
    expect(g).toBeCloseTo(1, 5);
    expect(b).toBeCloseTo(0, 5);
    expect(a).toBeCloseTo(1, 5);
  });
});

describe("heatmapRampTexels", () => {
  it("converts straight-alpha sRGB to premultiplied linear RGBA", () => {
    const colorMap = new Float32Array(HEATMAP_RAMP_WIDTH * 4);
    for (let i = 0; i < HEATMAP_RAMP_WIDTH; i++) {
      colorMap.set([0.5, 1, 0, 0.5], i * 4);
    }
    const [r, g, b, a] = texel(heatmapRampTexels(colorMap), 10);
    // sRGB 0.5 is linear 0.21404.
    expect(r).toBeCloseTo(0.21404 * 0.5, 4);
    expect(g).toBeCloseTo(0.5, 6);
    expect(b).toBe(0);
    expect(a).toBeCloseTo(0.5, 6);
  });

  it("resamples a colorMap of another length linearly over density 0..1", () => {
    // Two entries: black transparent at 0, white opaque at 1.
    const texels = heatmapRampTexels(
      new Float32Array([0, 0, 0, 0, 1, 1, 1, 1]),
    );
    expect(texels.length).toBe(HEATMAP_RAMP_WIDTH * 4);
    expect(texel(texels, 0)).toEqual([0, 0, 0, 0]);
    expect(texel(texels, 255)).toEqual([1, 1, 1, 1]);
    expect(texels[51 * 4 + 3]).toBeCloseTo(51 / 255, 6);
  });

  it("uses the default ramp when the colorMap is missing or empty", () => {
    const fallback = heatmapRampTexels(defaultHeatmapColorMap());
    expect(heatmapRampTexels(undefined)).toEqual(fallback);
    expect(heatmapRampTexels(new Float32Array(0))).toEqual(fallback);
  });
});

describe("createHeatmapRampTexture", () => {
  it("is a 256 x 1 half-float texture filtered linearly", () => {
    const texture = createHeatmapRampTexture(undefined);
    expect(texture.image.width).toBe(HEATMAP_RAMP_WIDTH);
    expect(texture.image.height).toBe(1);
    expect(texture.image.data).toBeInstanceOf(Uint16Array);
    texture.dispose();
  });
});
