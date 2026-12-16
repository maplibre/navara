import { TEXT_BATCH_SUPPORT } from "../../../batchTexture";
import { defineShaderCases } from "../test-utils/shaderCases";

import { SDF_TEXT_BASE_SHADER_MARKERS } from "./sdfTextBaseEnhancer/markers";
import type { SupportedMaterial } from "./sdfTextBaseEnhancer/material";
import { createSdfTextMaterialEnhancer } from "./sdfTextMaterialEnhancer";

export const SDF_TEXT_SHADER_CASES = defineShaderCases({
  enhancerName: "sdfTextMaterialEnhancer",
  createEnhancer: (material) =>
    createSdfTextMaterialEnhancer(material as SupportedMaterial),
  propsTests: [
    { name: "SDF labels", props: { base: { useRTE: true } } },
    { name: "SDF labels without RTE", props: { base: { useRTE: false } } },
    { name: "MSDF labels", props: { base: { useRTE: true, useMsdf: true } } },
    {
      name: "Labels placed along a line",
      props: { base: { useRTE: true, linePlacement: true, pathSamples: 8 } },
    },
    {
      name: "MSDF labels placed along a line",
      props: {
        base: {
          useRTE: true,
          useMsdf: true,
          linePlacement: true,
          pathSamples: 8,
        },
      },
    },
  ],
  markers: SDF_TEXT_BASE_SHADER_MARKERS,
  batchSupport: TEXT_BATCH_SUPPORT,
});
