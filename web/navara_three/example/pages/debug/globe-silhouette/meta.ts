import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/martini",
    "crates/navara_geometry/src/tile.rs",
    "crates/navara_globe/**",
    "crates/navara_tile/src/tile/system.rs",
    "crates/navara_tile_component/src/terrain/raster_dem_data.rs",
  ],
  lookFor:
    "The globe seen whole, without terrain and with `?terrain=0` (DEM terrain from zoom level 0): its outline is a smooth circle with no straight edges, and no black gap shows between tiles while zooming out and back in.",
  params: {
    height: "camera height in meters (default 14000000)",
    terrain:
      "`minZoom` of a DEM terrain; 0 meshes the DEM at every zoom level (default: no terrain)",
    segments: "the view's `segments` option (default: the engine's)",
  },
  evidenceFor: [1221],
} satisfies DevPageMeta;
