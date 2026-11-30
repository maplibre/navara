import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "shaders/glsl/chunks/line_gradient_pars_fragment.glsl",
    "shaders/glsl/polyline.*",
    "web/navara_three/src/material/enhancer/polyline/**",
    "web/navara_three_default_descs/src/meshes/PolylineMeshDesc.ts",
    "shaders/glsl/flatPolyline.*",
    "web/navara_three/src/mesh/polyline.ts",
    "crates/navara_geojson_vt/src/tile.rs",
    "crates/navara_geometry/src/polyline/**",
  ],
  lookFor:
    "One row per `gradient` setting, clamped (left) and 3D (right) `PolylineMeshDesc`: color and opacity change smoothly along each line across its bends and corner, clamp before the first and after the last stop, compose with dashes, blur and caps; on the oracle row each gradient pixel above a reference line matches it; the route row fades in ahead of the vehicle as the slider moves it. With `?case=layer`, three `geojson` layer lines about 20 km long (draped, tiled 30 m up with steps, untiled 30 m up) change color evenly along their length across tile boundaries, the draped one matching the thin mesh line under it.",
  params: {
    case: "`layer` starts at the layer section instead of the mesh rows",
  },
  evidenceFor: [1010],
} satisfies DevPageMeta;
