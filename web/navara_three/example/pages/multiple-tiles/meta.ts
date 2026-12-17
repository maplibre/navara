import type { DevPageMeta } from "../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/tileTexture/**",
    "web/navara_three/src/mesh/tile/rasterDrapeResolver*",
    "web/navara_three/src/material/enhancer/tileComposite/compose*",
    "web/navara_three/src/tasks/*uantizedMesh*",
    "crates/navara_ecs/src/lib.rs",
    "crates/navara_layer_event/src/event.rs",
  ],
  lookFor:
    'Three raster layers (OpenStreetMap, GSI standard, GSI seamless photo) composited on one quantized-mesh terrain, each with show, color and opacity in the pane. Look for the wrong stacking order, a layer\'s opacity or color not applying, or seams between tiles. Each "Update during reset" button (one per page load) must end as its "expected" says.',
  params: {
    scenario:
      'Runs one "Update during reset" scenario once the tiles load, over Tokyo: update-source-then-hide, update-source-hide-next-frame, re-point-and-back, re-point-then-update-source, re-point-then-hide, hide-without-reset',
    expect:
      "Builds the state that scenario ends in without a reset, over Tokyo, for an image comparison",
  },
  evidenceFor: [142, 715],
} satisfies DevPageMeta;
