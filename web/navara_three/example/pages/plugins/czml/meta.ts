import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three_plugins/src/CZMLPlugin/**",
    "web/navara_three/src/batchTexture/**",
  ],
  lookFor:
    "The chosen CZML dataset plays: stranded commuter polygons rise and change color, pedestrian volume polylines change color, and temperature anomaly cells rise and turn red, each value blending between samples. Pausing holds the current values, and dragging the progress slider moves to that time.",
  params: {
    url: "URL of a CZML document to show instead of the bundled datasets",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
