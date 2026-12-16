import type { CompositeFeatures } from "./types";

const OFF: CompositeFeatures = {
  hasHillshade: false,
  hasWater: false,
  hasElevationHeatmap: false,
  hasWatermask: false,
};
const ALL: CompositeFeatures = {
  hasHillshade: true,
  hasWater: true,
  hasElevationHeatmap: true,
  hasWatermask: true,
};

/**
 * Slot counts and feature combinations of the composite shader whose GLSL
 * differs: `CompositeShader.snapshot.test.ts` pins the generated text of
 * each, and `internalShaders.browser.test.ts` compiles each on a WebGL2
 * driver. Arguments of `generateCompositeFragmentShader`: raster count,
 * vector count, boundary, features.
 */
export const COMPOSITE_SHADER_CASES: {
  name: string;
  args: [number, number, number, CompositeFeatures];
}[] = [
  { name: "raster+vector, all features off", args: [2, 2, 2, OFF] },
  { name: "raster+single vector, boundary 24", args: [2, 1, 24, OFF] },
  { name: "single raster+2 vector, boundary 24", args: [1, 2, 24, OFF] },
  {
    name: "hillshade only",
    args: [2, 0, 24, { ...OFF, hasHillshade: true }],
  },
  { name: "water only", args: [2, 0, 24, { ...OFF, hasWater: true }] },
  {
    name: "elevation heatmap only",
    args: [2, 0, 24, { ...OFF, hasElevationHeatmap: true }],
  },
  {
    name: "watermask only feature, with slots",
    args: [2, 0, 24, { ...OFF, hasWatermask: true }],
  },
  { name: "all features on, mixed raster+vector", args: [2, 2, 2, ALL] },
  { name: "vector-only (rasterCount 0)", args: [0, 2, 24, OFF] },
  {
    name: "watermask-only shader (no slots)",
    args: [0, 0, 24, { ...OFF, hasWatermask: true }],
  },
];
