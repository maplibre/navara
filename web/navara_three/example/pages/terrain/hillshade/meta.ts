import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/**/*illshade*",
    "crates/navara_tile/src/hillshade",
    "shaders/glsl/chunks/hillshade*",
    "web/navara_three/src/tileTexture/**",
    "web/navara_three/src/material/enhancer/tileComposite/**",
    "web/navara_three/src/material/macro/tileShader*",
  ],
  lookFor:
    "A hillshade raster layer from the Mapterhorn DEM over its terrain and OpenStreetMap; enable should add or remove the hillshade layer, exaggeration should deepen the shading without seams between tiles, and opacity (`raster.opacity`) should fade it to the shading without the hillshade at 0.",
  params: {
    opacity: "`raster.opacity` of the hillshade layer, 0 to 1 (default 1)",
    hillshade: "`0` starts without the hillshade layer",
  },
  evidenceFor: [607, 1028],
} satisfies DevPageMeta;
