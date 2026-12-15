import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_material/src/appearance.rs",
    "crates/navara_wasm_types/src/appearance.rs",
    "web/navara_three/src/heatmap/**",
    "web/navara_three/src/layers/effect/HeatmapEffectDesc.ts",
    "web/navara_three/src/event/features/point.ts",
    "shaders/glsl/heatmap*.glsl",
    "shaders/glsl/chunks/heatmap_kernel.glsl",
  ],
  lookFor:
    "Three clusters and a small one at the summit blur into blobs that keep their pixel size as the camera moves; `radius`, `weight`, `intensity`, `opacity`, the color ramp and `show` change them live; `weight from mag` and `radius from mag` size kernels per feature; from the oblique camera the south cluster hides behind the peak and adds nothing to the density.",
  params: {},
  evidenceFor: [],
} satisfies DevPageMeta;
