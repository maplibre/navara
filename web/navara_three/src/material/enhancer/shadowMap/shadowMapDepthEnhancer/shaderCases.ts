import { defineShaderCases } from "../../test-utils/shaderCases";

import { SHADOW_MAP_DEPTH_SHADER_MARKERS } from "./markers";

import { createShadowMapDepthEnhancer, type SupportedMaterial } from ".";

export const SHADOW_MAP_DEPTH_SHADER_CASES = defineShaderCases({
  enhancerName: "shadowMapDepthEnhancer",
  createEnhancer: (material) =>
    createShadowMapDepthEnhancer(material as SupportedMaterial),
  propsTests: [{ name: "Default props", props: {} }],
  markers: SHADOW_MAP_DEPTH_SHADER_MARKERS,
});
