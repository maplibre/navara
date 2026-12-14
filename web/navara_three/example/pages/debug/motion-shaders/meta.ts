import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/mesh/instanceMotion.ts",
    "web/navara_three/src/core/MotionDesc.ts",
    "web/navara_three/src/material/overrideMaterialsForMRT.ts",
    "web/navara_three_default_descs/src/motions/**",
    "shaders/glsl/chunks/moving_object_*",
    "shaders/glsl/chunks/sampled_position_motion_pars_vertex.glsl",
  ],
  lookFor:
    "Three long boxes, drawn with the material chosen in the panel, are moved by a `sampledPositions` motion back and forth 100 m east, each 40 m ahead of its object by the instance's own matrix. Each box sits on its red cross (where the data puts it, computed without the motion), heads east and casts its shadow on the ground (the `shadow` switch turns the sun's shadow off). The status shows `moved`, the motion's refusal for `points`, `dashed` and `sprite`, or a shader error. `probeCheck.mjs` checks every material on the GPU the same way.",
  params: {
    material:
      "The material the boxes are drawn with when the page loads (default `standard`): a key of `MATERIALS` in `materialTarget.ts`.",
    direct:
      "`1` hides EXT_color_buffer_float from the view, so the objects are evaluated per vertex.",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
