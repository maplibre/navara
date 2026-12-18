import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildScatterTiles as build,
  initSync,
} from "../wasm/navara_wasm_scatter_tiles.js";

/** A feature property: one key, or a path of keys into nested objects,
 * which also reads into JSON text (as tippecanoe stores nested objects). */
export type PropertyPath = string | string[];

/** One model of a mixed scatter, as `ScatterModel` of the `scatter`
 * material. */
export type ScatterTilesModel = {
  /** The model's GLB file. Its name, without the extension, names the
   * model's directory in the output. */
  url: string;
  /** Share of the instances, relative to the other models' weights.
   * Default 1. */
  weight?: number;
  /** Values of `modelProperty` of the features it is placed in. Default:
   * every feature. */
  values?: string[];
  /** Height and its spread for this model, instead of the options'. */
  size?: number;
  sizeVariation?: number;
  /** `lods` for this model, instead of the options'. */
  lods?: boolean;
};

/** How instances are made from points, with the names and meanings of the
 * `scatter` material. */
export type ScatterTilesOptions = {
  /** The model of every instance, when `models` is empty. One of `url` and
   * `models` is needed. */
  url?: string;
  /** Models of a mixed scatter: each instance draws one. */
  models?: ScatterTilesModel[];
  /** The property whose value chooses among `models`. Default: by weight
   * alone. */
  modelProperty?: PropertyPath;
  /** Height of an instance in meters. Default: the model's own. */
  size?: number;
  /** Spread of heights around `size`: each instance is
   * `size * (1 ± sizeVariation)`. Default 0. */
  sizeVariation?: number;
  /** The property with an instance's height in meters. When a point has
   * it, it replaces `size` and `sizeVariation`. */
  sizeProperty?: PropertyPath;
  /** Heading of every instance in degrees clockwise from north. Default: a
   * stable random heading per instance. */
  heading?: number;
  /** The property with an instance's heading. When a point has it, it
   * replaces `heading`. */
  headingProperty?: PropertyPath;
  /** Properties kept per instance: top-level keys, or property ids mapped to
   * keys or paths. Default: every top-level key. */
  properties?: string[] | Record<string, PropertyPath>;
  /** Most instances one tile draws. Default 4096. */
  maxPerTile?: number;
  /** Draws far tiles with the coarser levels of detail that the models hold
   * as `MSFT_lod` (see `addModelLods`). Default false. */
  lods?: boolean;
};

/** The tileset of one model, under the root tileset. */
export type ModelTileset = {
  url: string;
  /** Directory of its tileset, relative to the output. */
  directory: string;
  instances: number;
  tiles: number;
  /** Levels of the tile tree. */
  levels: number;
  /** Triangles of each level of detail it is drawn with, finest first; empty
   * when its tiles all draw the model as it is. */
  lods: number[];
};

/** One per-instance property of the tiles. */
export type PropertyColumn = {
  /** Property id in the metadata schema. */
  id: string;
  /** The key or path (joined with `.`) it reads. */
  source: string;
  type: "number" | "string";
  /** Whether some instance lacks the value, which then reads as no data. */
  hasMissing: boolean;
};

export type ScatterTiles = {
  /** Files by path relative to the output directory, the root
   * `tileset.json` among them. */
  files: Map<string, Uint8Array>;
  /** The models that have instances. */
  models: ModelTileset[];
  properties: PropertyColumn[];
  /** Features that are not points. */
  skipped: number;
  /** Points where no model may be placed (see `ScatterTilesModel.values`). */
  unplaced: number;
};

// Not `new URL(…, import.meta.url)`, which the build would inline.
const WASM = join(
  dirname(fileURLToPath(import.meta.url)),
  "../wasm/navara_wasm_scatter_tiles_bg.wasm",
);
let initialized = false;

/**
 * Builds a 3D Tiles 1.1 tileset of instanced models from the `Point` and
 * `MultiPoint` features of a GeoJSON feature collection (`[lng, lat,
 * height?]`, the height ellipsoidal in meters): one tileset per model, under
 * a root `tileset.json`. `models` are the GLB files of `options.url` or
 * `options.models`, in that order.
 */
export function buildScatterTiles(
  geojson: string,
  models: Uint8Array[],
  options: ScatterTilesOptions,
): ScatterTiles {
  if (!initialized) {
    initSync({ module: readFileSync(WASM) });
    initialized = true;
  }
  const result = build(geojson, models, JSON.stringify(options)) as Omit<
    ScatterTiles,
    "files"
  > & { files: [string, Uint8Array][] };
  return { ...result, files: new Map(result.files) };
}
