import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_geometry/src/helpers/vec.rs",
    "crates/navara_geometry/src/polygon/helpers.rs",
    "crates/navara_geometry/src/polyline/geometry.rs",
  ],
  lookFor:
    "Polygon rings and a line that pass through one vertex twice, as 3D geometry (top row, red) and draped (bottom row, blue): the hourglass and the two corner-touching squares fill exactly inside their white outlines, and the figure-eight line passes through its center twice in both rows.",
  params: {},
  evidenceFor: [1077],
} satisfies DevPageMeta;
