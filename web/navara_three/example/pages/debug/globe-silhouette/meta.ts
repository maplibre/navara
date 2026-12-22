import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_geometry/src/tile.rs",
    "crates/navara_globe/**",
    "crates/navara_tile/src/tile/system.rs",
  ],
  lookFor:
    "The globe without terrain, seen whole: its outline is a smooth circle with no straight edges, and no black gap shows between tiles while zooming out and back in.",
  params: {
    height: "camera height in meters (default 14000000)",
    segments: "the view's `segments` option (default: the engine's)",
  },
  evidenceFor: [1221],
} satisfies DevPageMeta;
