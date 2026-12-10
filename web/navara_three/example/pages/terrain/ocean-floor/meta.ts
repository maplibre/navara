import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/mesh/tile/terrainExaggeration*",
    "web/navara_three/src/terrain/exaggeration*",
    "shaders/glsl/chunks/terrain_exaggeration*",
    "crates/navara_tile_component/src/terrain_exaggeration.rs",
    "crates/navara_tile_component/src/terrain/raster_dem_data.rs",
    "crates/navara_geometry/src/terrain/**",
    "crates/navara_vector_tile/src/tile/traverse.rs",
  ],
  lookFor:
    "Sea-floor stations and a transect clamped to AWS Terrarium terrain below the ellipsoid along the Suruga and Nankai Troughs; the points and line should sit on the ocean floor at every exaggeration and relativeHeight, including negative ones, and the camera buttons give oblique and straight-down views. A straight-down view refines for the camera's distance to the floor, not to the sea surface, so the trough views stay a few levels past the DEM's zoom 10.",
  params: {},
  evidenceFor: [],
} satisfies DevPageMeta;
