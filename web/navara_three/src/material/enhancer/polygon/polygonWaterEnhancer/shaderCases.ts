import { defineShaderCases } from "../../test-utils/shaderCases";
import {
  POLYGON_BASE_SHADER_MARKERS,
  createPolygonBaseEnhancer,
} from "../polygonBaseEnhancer";

import { createPolygonWaterEnhancer, type SupportedMaterial } from ".";

export const POLYGON_WATER_SHADER_CASES = defineShaderCases({
  enhancerName: "polygonWaterEnhancer",
  createEnhancer: (material) =>
    createPolygonWaterEnhancer(
      createPolygonBaseEnhancer(material as SupportedMaterial),
    ),
  propsTests: [
    { name: "With water", props: { water: { water: true } } },
    { name: "Without water", props: { water: { water: false } } },
  ],
  markers: POLYGON_BASE_SHADER_MARKERS,
});
