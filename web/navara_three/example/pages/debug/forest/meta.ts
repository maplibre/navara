import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_parser/src/scatter.rs",
    "crates/navara_parser/src/mvt/parse.rs",
    "crates/navara_mvt/src/geometry/process.rs",
    "crates/navara_vector_tile/src/source_cache/resource.rs",
    "crates/navara_feature/src/scatter/**",
    "crates/navara_feature/src/geometry/point.rs",
    "crates/navara_tile_component/src/terrain_tile.rs",
    "web/navara_three/src/mesh/scatter.ts",
    "web/navara_three/src/mesh/impostor.ts",
    "web/navara_three/src/mesh/scatterHeading.ts",
    "web/navara_three/src/mesh/modelTopColor.ts",
    "web/navara_three_plugins/src/TreesPlugin/index.ts",
  ],
  lookFor:
    "A walkable forest on terrain in the Bois de Boulogne, Paris: trees scattered over OpenMapTiles landcover from the Trees dropdown, standing on the ground, thinning and switching to impostors with distance without popping; the Street trees and Street lamps rows along the transportation lines; frame time in the readout while walking (fox), flying (pigeon) or with the free camera.",
  params: {
    preset: "Index into the Trees dropdown",
    models:
      "name:weight:size:values,… entries of a 'From URL' preset: names in public/glTF/trees, or paths under public/ with a slash",
    fill: "Forest fill color under the trees, hex without #",
    wind: "Sway of the tree tops, as a fraction of their height",
    animation: "0 renders on demand only",
    noshadow: "Trees and lamps cast no shadows",
    hour: "Local hour in Paris",
    terrainZoom: "Terrain max zoom",
    notrees: "The forest fill only",
    nowood: "No fill and no trees",
    nofill: "Trees without the forest fill",
    canopy:
      "TreesPlugin's canopy fill under the trees, colored by the models, instead of the fill color",
    modelProperty: "The landcover property the models' values match",
    osmZoom: "OSM raster max zoom",
    streettrees: "Start with the street trees on",
    streetlamps: "Start with the street lamps on",
    lampHeading: "The lamps' heading from the street's direction",
    noimpostor: "Draw far street lamps in full",
    depth: "log for the logarithmic depth buffer",
    nodither: "Trees switch level and thin out at once, without dithering",
    quality:
      "The trees' quality: low, medium, high or ultra (the Quality dropdown)",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
