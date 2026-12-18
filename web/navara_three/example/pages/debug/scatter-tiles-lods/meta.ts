import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "crates/navara_scatter_tiles/**",
    "crates/navara_wasm_scatter_tiles/**",
    "web/navara_scatter_tiles/**",
    "web/navara_three/vite-plugin-scatter-tiles.ts",
  ],
  lookFor:
    "The dev server builds the tileset of the pane's settings with navara-scatter-tiles. With `lods` on, trees far from the camera draw coarser levels than near ones (`color by level` shows which) and the pane counts far fewer triangles than with `off`, at the same number of trees and with no gap or double tree where levels meet; a clicked tree turns red and stays red when the camera moves and its level changes. With `made` and `draco`, the build reads `from a Draco model` and the trees and their levels look as they do without `draco`.",
  params: {
    model: "tree model of example/public/glTF/trees (default `oak_a`)",
    trees: "number of trees, at most 100000 (default 20000)",
    maxPerTile:
      "most trees one tile draws, at least 256, and with lods off at least trees / 25 (default 1024)",
    lods: "`off` (the model's finest level only), `own` (the model file's levels, the default) or `made` (levels made by addModelLods)",
    triangles:
      "comma-separated triangles of the levels of `made`, finest first (default: the tool's)",
    draco:
      "`true` makes the levels of `made` from the model Draco-compressed (default false)",
    colors: "`true` gives the trees of each level their own color",
    maxSse: "the layer's maxSse (default 8)",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
