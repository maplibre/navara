import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_geojson_vt",
    "crates/navara_geojson/src/tile/**",
    "crates/navara_wasm/src/source_types.rs",
    "crates/navara_geometry/src/polyline/**",
    "crates/navara_feature_component/src/polyline/**",
    "web/navara_three/src/tasks/constructPolylineBatchedFeature.ts",
    "web/navara_three/src/mesh/polyline.ts",
    "web/navara_three/src/tileTexture/TileTextureCompositor.ts",
  ],
  lookFor:
    "Seven 30 px draped GeoJSON lines with round caps and one 60 px line: five end on, 6 px east of, 6 px west of or 20 px east of the tile edge at longitude 0 (the red line), one crosses it and one lies far from it; the 60 px line starts 20 px east of the edge, so its cap reaches over it. Every line shows both round caps whole, and the crossing line has no cap at the edge.",
  params: {
    buffer:
      "The lines' source `buffer` in px of a 512 px tile; `0` keeps nothing past a tile, so every cap reaching over the edge from the other side is cut there.",
    case: "row-edge: 100 px lines ending 15, 25 and 35 px south of a WebMercator row edge on Geographic (quantized-mesh) terrain; west group from a layer keeping the 1/64 buffer, east group with the 1/4 buffer, each in the middle of its own z12 tile column. Every cap is round and whole across the red line, and every line has both sides whole.",
  },
  evidenceFor: [1084],
} satisfies DevPageMeta;
