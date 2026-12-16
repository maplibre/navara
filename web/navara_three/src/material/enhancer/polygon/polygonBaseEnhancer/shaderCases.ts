import { POLYGON_BATCH_SUPPORT } from "../../../../batchTexture";
import { defineShaderCases } from "../../test-utils/shaderCases";

import { POLYGON_BASE_SHADER_MARKERS } from "./markers";

import { createPolygonBaseEnhancer, type SupportedMaterial } from ".";

export const POLYGON_BASE_SHADER_CASES = defineShaderCases({
  enhancerName: "polygonBaseEnhancer",
  createEnhancer: (material) =>
    createPolygonBaseEnhancer(material as SupportedMaterial),
  propsTests: [
    { name: "With RTE", props: { useRTE: true } },
    { name: "Without RTE", props: { useRTE: false } },
    {
      name: "Sides shaded as the surface",
      props: { useRTE: true, shadeSidesAsSurface: true },
    },
  ],
  markers: POLYGON_BASE_SHADER_MARKERS,
  batchSupport: POLYGON_BATCH_SUPPORT,
});
