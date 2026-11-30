import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/pick/**",
    "web/navara_three/src/passes/renderedCamera.ts",
  ],
  lookFor:
    "Only the bare WGS84 ellipsoid is drawn. Clicking it shows how far the `pickTerrainPosition` result lies from the analytic ellipsoid hit along the same camera ray (pick err) next to the same error for the drawn triangles (triangle err); the two agree within what the depth mode can represent at that distance.",
  params: {
    depth: "depth buffer: reversed | logarithmic | standard; default reversed",
    height: "initial camera height in meters; default 10000",
    pitch: "initial camera pitch in degrees; default -45",
  },
  evidenceFor: [1003],
} satisfies DevPageMeta;
