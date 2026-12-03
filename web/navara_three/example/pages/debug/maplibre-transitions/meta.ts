import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_maplibre_style/src/MapLibreStylePlugin.ts",
    "web/navara_maplibre_style/src/transitions.ts",
  ],
  lookFor:
    "Toggle blends the ground color, the tower color and height, and the road width over the root `transition` with cubic-in-out; zooming while they blend keeps them on the same timeline, and the ground color follows the zoom before the first toggle.",
  params: {
    duration: "Milliseconds of the style's root `transition` (default 1500)",
    style:
      "`liberty` loads OpenFreeMap's Liberty style over Tokyo and toggles its water, park, building and motorway paint",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
