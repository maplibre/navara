import { POLYLINE_BATCH_SUPPORT } from "../../../batchTexture";
import { Color } from "../../../Color";
import { defineShaderCases } from "../test-utils/shaderCases";

import { packLineGradient } from "./polylineBaseEnhancer/gradient";
import { POLYLINE_BASE_SHADER_MARKERS } from "./polylineBaseEnhancer/markers";
import type { SupportedMaterial } from "./polylineBaseEnhancer/material";
import { createPolylineMaterialEnhancer } from "./polylineMaterialEnhancer";

const GRADIENT = packLineGradient([
  { progress: 0, color: new Color().setStyle("#ff0000") },
  { progress: 1, color: new Color().setStyle("#0000ff"), opacity: 0.5 },
]);

// A row other than SOLID_DASH_ROW turns the dash pattern on.
const DASHED_ROW = 1;

export const POLYLINE_SHADER_CASES = defineShaderCases({
  enhancerName: "polylineMaterialEnhancer",
  createEnhancer: (material) =>
    createPolylineMaterialEnhancer(material as SupportedMaterial),
  propsTests: [
    { name: "Volume line", props: { base: { useRTE: true } } },
    {
      name: "Volume line without RTE",
      props: { base: { useRTE: false } },
      // Volume lines are dashed only with RTE (polyline.frag.glsl #error).
      batchOmits: ["lineDash"],
    },
    {
      name: "Dashed, blurred and graded volume line",
      props: {
        base: {
          useRTE: true,
          dashRow: DASHED_ROW,
          blur: 2,
          gradient: GRADIENT,
        },
      },
    },
    {
      name: "Ground line",
      props: { base: { useRTE: true, groundCulling: true } },
    },
    {
      name: "Ground line lit by the terrain normal",
      props: {
        base: { useRTE: true, groundCulling: true, useGroundNormals: true },
      },
    },
    {
      name: "Dashed, blurred and graded ground line",
      props: {
        base: {
          useRTE: true,
          groundCulling: true,
          useGroundNormals: true,
          dashRow: DASHED_ROW,
          blur: 2,
          gradient: GRADIENT,
        },
      },
    },
    { name: "Draped tile line", props: { base: { isTexturized: true } } },
    {
      name: "Dashed, blurred and graded draped tile line",
      props: {
        base: {
          isTexturized: true,
          dashRow: DASHED_ROW,
          blur: 2,
          gradient: GRADIENT,
        },
      },
    },
  ],
  markers: POLYLINE_BASE_SHADER_MARKERS,
  batchSupport: POLYLINE_BATCH_SUPPORT,
});
