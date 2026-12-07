import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/mesh/polyline*",
    "crates/navara_mvt/src/geometry/process.rs",
    "crates/navara_geojson/src/tile/geometry.rs",
    "web/navara_three/src/tileTexture/TileTextureCompositor.ts",
    "crates/navara_geometry/src/ring.rs",
    "docs/src/content/docs/three/Layer/vector-layer.md",
  ],
  lookFor:
    'Clamped building footprints with a light line along every ring, drawn by a polyline material with geometryTypes ["polygon"]: edges shared by neighboring footprints and the rings of holes included, and no line along tile edges. ?src=edge&terrain=quantized-mesh&fill=0: one rectangle outline with no line across it. ?m=snippet runs the docs recipe as written.',
  params: {
    m: "snippet runs the docs recipe's code as written (no other params apply)",
    src: "mvt (OpenFreeMap buildings, default) | geojson (two touching blocks, one with a hole) | edge (a GeoJSON rectangle across a vector tile row edge, looked at straight down)",
    layer:
      "the OpenFreeMap source layer ?src=mvt outlines; default building. water shows how a coarse ancestor tile's outline differs from a finer tile's while a neighbouring tile loads",
    terrain:
      "quantized-mesh drapes onto Geographic terrain, where one terrain tile spans several vector tiles; default the WebMercator ellipsoid",
    fill: "0 hides the fill, so an outline drawn where it must not shows on the globe",
    outline: "0 hides the outline",
    types:
      "the outline's geometryTypes, comma-separated; line,polygon draws the rings as a MapLibre line layer does, and still shows no line across the ?src=edge rectangle",
    w: "outline width (px); default 1.5",
    lng: "camera longitude",
    lat: "camera latitude",
    h: "camera height (m)",
    hd: "camera heading (deg)",
    p: "camera pitch (deg)",
  },
  evidenceFor: [1008, 1084],
} satisfies DevPageMeta;
