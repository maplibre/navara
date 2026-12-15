import { defineShaderCases } from "../../test-utils/shaderCases";

import { PNTS_SHADER_MARKERS } from "./markers";

import { createPntsEnhancer, type SupportedMaterial } from ".";

export const PNTS_SHADER_CASES = defineShaderCases({
  enhancerName: "pntsEnhancer",
  createEnhancer: (material) =>
    createPntsEnhancer(material as SupportedMaterial),
  propsTests: [
    { name: "Default props", props: {} },
    {
      name: "With all props",
      props: {
        color: 0xff0000,
        pointSize: 5,
        height: 100,
        geodeticNormal: { x: 0.1, y: 0.2, z: 0.97 },
      },
    },
    { name: "With srgbVertexColor", props: { srgbVertexColor: true } },
  ],
  markers: PNTS_SHADER_MARKERS,
});
