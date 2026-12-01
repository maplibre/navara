import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three_default_descs/src/effects/SelectiveOutlineEffectDesc.ts",
    "web/navara_three_default_descs/src/effects/selectiveOutline/**",
  ],
  lookFor:
    "Extruded buildings with a selective outline. With ?inner=1, lines also run where one building meets or overlaps another, along roof edges over walls and at steps between roofs, and fade out in the distance; without it, only the contour of all outlined buildings together is drawn.",
  params: {
    src: "mvt (OpenFreeMap buildings, default) | geojson (two touching blocks, 40 m and 25 m)",
    inner: "1 turns innerEdges on",
    threshold: "innerEdgeThreshold",
    fade: "innerEdgeFadeDistance as start,end in meters",
    depth: "reversed (default) | log | standard: the view's depth buffer",
    outline: "0 removes the effect id from the buildings",
    t: "outline thickness",
    rs: "outline resolutionScale",
    c: "outline color (CSS)",
    lng: "camera longitude",
    lat: "camera latitude",
    h: "camera height (m)",
    hd: "camera heading (deg)",
    p: "camera pitch (deg)",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
