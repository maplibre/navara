// test-floor: the composite has no water feature; a layer's water flag is in
// its settings row (layerSettings.test.ts).
import { describe, expect, it } from "vitest";

import type { CompositeFeatures } from "../../../tileTexture/types";

import {
  composeCompositeContributions,
  compositeFeatureKey,
  createCompositeLayerEnhancers,
} from "./compose";

const OFF: CompositeFeatures = {
  hasHillshade: false,
  hasElevationHeatmap: false,
  hasWatermask: false,
};

const compose = (features: CompositeFeatures, numTextures: number) =>
  composeCompositeContributions(
    createCompositeLayerEnhancers(features),
    numTextures,
  );

describe("compositeFeatureKey", () => {
  it("is unique per feature combination", () => {
    const keys = new Set<string>();
    for (let mask = 0; mask < 8; mask++) {
      keys.add(
        compositeFeatureKey({
          hasHillshade: !!(mask & 1),
          hasElevationHeatmap: !!(mask & 2),
          hasWatermask: !!(mask & 4),
        }),
      );
    }
    expect(keys.size).toBe(8);
  });
});

describe("composeCompositeContributions", () => {
  it("emits no feature GLSL when everything is off", () => {
    const c = compose(OFF, 2);
    expect(c.slotUniformDecls).not.toContain("uniform");
    expect(c.globalUniformDecls).toBe("");
    expect(c.includes).toBe("");
    expect(c.sampleProducer).toBeUndefined();
    expect(c.perSlotPostSample({ k: 0 })).toBe("");
  });

  it("orders slot uniform declarations hillshade before elevation", () => {
    const c = compose(
      {
        hasHillshade: true,
        hasElevationHeatmap: true,
        hasWatermask: false,
      },
      2,
    );
    const hill = c.slotUniformDecls.indexOf("uIsHillshades");
    const elev = c.slotUniformDecls.indexOf("uElevationHeatmapParams");
    expect(hill).toBeGreaterThanOrEqual(0);
    expect(hill).toBeLessThan(elev);
  });

  it("orders the post-loop blocks hillshade before watermask", () => {
    const c = compose({ ...OFF, hasHillshade: true, hasWatermask: true }, 1);
    const hill = c.postLoop.indexOf("hillshadeNormal");
    const mask = c.postLoop.indexOf("nvrWatermaskBSpline");
    expect(hill).toBeGreaterThanOrEqual(0);
    expect(hill).toBeLessThan(mask);
  });

  it("only the elevation heatmap overrides the per-slot sampler", () => {
    expect(compose(OFF, 1).sampleProducer).toBeUndefined();
    const c = compose({ ...OFF, hasElevationHeatmap: true }, 1);
    expect(c.sampleProducer).toBeDefined();
    expect(c.sampleProducer?.({ k: 0 })).toContain("sampleElevationBilinear");
    expect(c.includes).toContain("sampleElevationBilinear");
  });
});
