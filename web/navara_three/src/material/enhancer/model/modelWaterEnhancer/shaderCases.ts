import { defineShaderCases } from "../../test-utils/shaderCases";
import {
  MODEL_BASE_SHADER_MARKERS,
  createModelBaseEnhancer,
} from "../modelBaseEnhancer";

import { createModelWaterEnhancer, type SupportedMaterial } from ".";

export const MODEL_WATER_SHADER_CASES = defineShaderCases({
  enhancerName: "modelWaterEnhancer",
  createEnhancer: (material) =>
    createModelWaterEnhancer(
      createModelBaseEnhancer(material as SupportedMaterial),
    ),
  propsTests: [
    { name: "With water", props: { water: { water: true } } },
    { name: "Without water", props: { water: { water: false } } },
  ],
  markers: MODEL_BASE_SHADER_MARKERS,
});
