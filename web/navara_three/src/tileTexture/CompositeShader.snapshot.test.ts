import { describe, expect, it } from "vitest";

import { generateCompositeFragmentShader } from "./CompositeShader";
import { COMPOSITE_SHADER_CASES } from "./compositeShaderCases";

/**
 * Characterization snapshots: pin the exact generated GLSL across a matrix of
 * slot counts and feature combinations. The composite-pass refactor (extracting
 * the base skeleton + per-layer enhancers) must keep output byte-identical —
 * these snapshots fail loudly if any character drifts.
 */
describe("generateCompositeFragmentShader snapshots", () => {
  for (const { name, args } of COMPOSITE_SHADER_CASES) {
    it(name, () => {
      expect(generateCompositeFragmentShader(...args)).toMatchSnapshot();
    });
  }
});
