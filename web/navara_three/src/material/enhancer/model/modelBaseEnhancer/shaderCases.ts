import { defineShaderCases } from "../../test-utils/shaderCases";

import { MODEL_BASE_SHADER_MARKERS } from "./markers";

import { createModelBaseEnhancer, type SupportedMaterial } from ".";

export const MODEL_BASE_SHADER_CASES = defineShaderCases({
  enhancerName: "modelBaseEnhancer",
  createEnhancer: (material) =>
    createModelBaseEnhancer(material as SupportedMaterial),
  propsTests: [{ name: "Default props", props: {} }],
  markers: MODEL_BASE_SHADER_MARKERS,
});
