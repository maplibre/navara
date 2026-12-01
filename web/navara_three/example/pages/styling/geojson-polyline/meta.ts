import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/lineDash/**",
    "web/navara_three/src/mesh/polyline*",
    "web/navara_three/src/mesh/nvLineGeometry*",
    "shaders/glsl/*olyline*",
    "web/navara_three/src/material/enhancer/polyline/**",
    "crates/navara_geojson",
    "crates/navara_geojson_vt",
    "web/navara_three/src/tileTexture/drapeLineScale.ts",
  ],
  lookFor:
    "Japanese railways as GeoJSON polylines colored by railway class; width, maxWidth, dash patterns and caps should apply live, and the clampToGround toggle rebuilds them as draped lines or 3D-scene lines; draped lines keep the pane's px width at every camera height.",
  params: {
    lng: "camera longitude (default 138.733)",
    lat: "camera latitude (default 35.23)",
    h: "camera height in meters (default 1500000)",
    hd: "camera heading in degrees (default -10)",
    p: "camera pitch in degrees (default -78)",
    width: "initial line width in px (default 10)",
    dash: "initial pattern: solid | dashed | dotted | dash-dot (default dotted)",
  },
  evidenceFor: [450, 547],
} satisfies DevPageMeta;
