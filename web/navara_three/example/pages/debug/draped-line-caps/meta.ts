import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_geojson_vt",
    "crates/navara_geojson/src/tile/**",
    "crates/navara_geometry/src/polyline/**",
    "crates/navara_feature_component/src/polyline/**",
    "web/navara_three/src/tasks/constructPolylineBatchedFeature.ts",
    "web/navara_three/src/mesh/polyline.ts",
  ],
  lookFor:
    "Seven 30 px draped GeoJSON lines with round caps and one 60 px line: five end on, 6 px east of, 6 px west of or 20 px east of the tile edge at longitude 0 (the red line), one crosses it and one lies far from it; the 60 px line starts 20 px east of the edge, so its cap reaches over it. Every line shows both round caps whole, and the crossing line has no cap at the edge.",
  params: {},
  evidenceFor: [],
} satisfies DevPageMeta;
