import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/mesh/polyline*",
    "crates/navara_mvt/src/geometry/process.rs",
    "crates/navara_geojson/src/tile/geometry.rs",
    "crates/navara_geometry/src/ring.rs",
    "docs/src/content/docs/three/Layer/vector-layer.md",
  ],
  lookFor:
    'Clamped building footprints with a light line along every ring, drawn by a polyline material with geometryTypes ["polygon"]: edges shared by neighboring footprints and the rings of holes included, and no line along tile edges. ?m=snippet runs the docs recipe as written.',
  params: {
    m: "snippet runs the docs recipe's code as written (no other params apply)",
    src: "mvt (OpenFreeMap buildings, default) | geojson (two touching blocks, one with a hole)",
    outline: "0 hides the outline",
    w: "outline width (px); default 1.5",
    lng: "camera longitude",
    lat: "camera latitude",
    h: "camera height (m)",
    hd: "camera heading (deg)",
    p: "camera pitch (deg)",
  },
  evidenceFor: [1008],
} satisfies DevPageMeta;
