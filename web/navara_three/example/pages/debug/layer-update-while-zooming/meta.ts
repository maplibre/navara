import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_ecs/src/app.rs",
    "crates/navara_feature/src/lib.rs",
    "crates/navara_feature_component/src/batch.rs",
    "crates/navara_geojson/src/system.rs",
    "crates/navara_mvt/src/layer/system.rs",
    "crates/navara_mvt/src/geometry/async_finalize.rs",
    "crates/navara_mvt/src/lib.rs",
    "crates/navara_feature/src/polyline/system.rs",
    "crates/navara_feature/src/polygon/system.rs",
  ],
  lookFor:
    'Press "Zoom in and recolor": once the zoomed-in tiles settle, every draped line and polygon has the new color and "stalePixels" stays 0, also after "Zoom out".',
  params: {
    case: '"geojson" (default): railways GeoJSON lines and an inline polygon grid; "mvt": GSI vector tile roads and buildings',
    delay:
      "Milliseconds between starting the zoom and the color update (default 100)",
  },
  evidenceFor: [1072],
} satisfies DevPageMeta;
