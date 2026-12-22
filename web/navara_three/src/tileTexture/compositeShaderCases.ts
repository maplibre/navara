import type { CompositeFeatures } from "./types";

const OFF: CompositeFeatures = {
  hasHillshade: false,
  hasElevationHeatmap: false,
  hasWatermask: false,
};
const ALL: CompositeFeatures = {
  hasHillshade: true,
  hasElevationHeatmap: true,
  hasWatermask: true,
};

/**
 * Slot counts and feature combinations of the composite shader whose GLSL
 * differs: `CompositeShader.snapshot.test.ts` pins the generated text of
 * each, and `internalShaders.browser.test.ts` compiles each on a WebGL2
 * driver. Arguments of `generateCompositeFragmentShader`: slot count,
 * features. Whether a slot holds a raster or a vector layer changes uniforms
 * only.
 */
export const COMPOSITE_SHADER_CASES: {
  name: string;
  args: [number, CompositeFeatures];
}[] = [
  { name: "all features off", args: [4, OFF] },
  { name: "hillshade only", args: [2, { ...OFF, hasHillshade: true }] },
  {
    name: "elevation heatmap only",
    args: [2, { ...OFF, hasElevationHeatmap: true }],
  },
  {
    name: "watermask only feature, with slots",
    args: [2, { ...OFF, hasWatermask: true }],
  },
  { name: "all features on", args: [4, ALL] },
  {
    name: "watermask-only shader (no slots)",
    args: [0, { ...OFF, hasWatermask: true }],
  },
];
