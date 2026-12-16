import { SPRITE_BATCH_SUPPORT } from "../../../batchTexture";
import { defineShaderCases } from "../test-utils/shaderCases";

import { INSTANCED_SPRITE_BASE_SHADER_MARKERS } from "./instancedSpriteBaseEnhancer/markers";
import type { SupportedMaterial } from "./instancedSpriteBaseEnhancer/material";
import { createInstancedSpriteMaterialEnhancer } from "./instancedSpriteMaterialEnhancer";

export const INSTANCED_SPRITE_SHADER_CASES = defineShaderCases({
  enhancerName: "instancedSpriteMaterialEnhancer",
  createEnhancer: (material) =>
    createInstancedSpriteMaterialEnhancer(material as SupportedMaterial),
  propsTests: [
    { name: "Billboards", props: { base: { useRTE: true, billboard: true } } },
    {
      name: "Billboards without RTE",
      props: { base: { useRTE: false, billboard: true } },
    },
    {
      name: "Billboards turned by their bearing",
      props: { base: { useRTE: true, billboard: true, instanceBearing: true } },
    },
    {
      name: "Flat sprites",
      props: { base: { useRTE: true, billboard: false } },
    },
    {
      name: "Flat sprites turned by their bearing",
      props: {
        base: { useRTE: true, billboard: false, instanceBearing: true },
      },
    },
  ],
  markers: INSTANCED_SPRITE_BASE_SHADER_MARKERS,
  batchSupport: SPRITE_BATCH_SUPPORT,
});
