/**
 * What a tileset of this page is built from. The settings are a segment of
 * the tileset's URL, so the page that asks for it and the dev server that
 * builds it (`vite-plugin-scatter-tiles.ts`) share this file.
 */
export const MODELS = [
  "oak_a",
  "pine_a",
  "aspen_a",
  "ash_a",
  "toon_round",
  "toon_pine",
] as const;

/**
 * `off`: every tile draws the model as it is. `own`: far tiles draw the levels
 * of detail the model file holds. `made`: the same with levels that
 * `addModelLods` makes, the model's own ones left out.
 */
export const LODS = ["off", "own", "made"] as const;

export type Settings = {
  model: (typeof MODELS)[number];
  trees: number;
  maxPerTile: number;
  lods: (typeof LODS)[number];
  /** Triangles of the levels of `made`, empty for the tool's defaults, and
   * empty for the other `lods`. */
  triangles: number[];
  /** With `made`, the levels are made from the model Draco-compressed;
   * false for the other `lods`. */
  draco: boolean;
};

export const DEFAULTS: Settings = {
  model: "oak_a",
  trees: 20_000,
  maxPerTile: 1024,
  lods: "own",
  triangles: [],
  draco: false,
};

/** The path, under the server's base, that the dev server answers. */
export const TILES_PATH = "__scatter-tiles/";

/** `/<base>/__scatter-tiles/<settings>/info.json`. */
export type BuildInfo = {
  /** Whether the model the tool read was Draco-compressed. */
  dracoInput: boolean;
  /** Triangles of each level of detail, finest first. */
  levels: number[];
  tiles: number;
  files: number;
  bytes: number;
  buildMs: number;
};

/** The settings as URL parameters, the same text for the same build. */
export function writeSettings(settings: Settings): string {
  return new URLSearchParams(
    Object.entries(settings)
      .filter(
        ([key]) =>
          (key !== "triangles" && key !== "draco") || settings.lods === "made",
      )
      .filter(([, value]) => String(value) !== "" && value !== false)
      .map(([key, value]) => [key, String(value)]),
  ).toString();
}

/** The settings in `params`, with the default for a missing or bad value. */
export function readSettings(params: URLSearchParams): Settings {
  const pick = <T extends string>(
    key: string,
    values: readonly T[],
    fallback: T,
  ) => values.find((value) => value === params.get(key)) ?? fallback;
  const count = (key: string, fallback: number, min: number, max: number) => {
    const n = Math.round(Number(params.get(key) || fallback));
    return Math.min(Math.max(Number.isNaN(n) ? fallback : n, min), max);
  };
  const lods = pick("lods", LODS, DEFAULTS.lods);
  const trees = count("trees", DEFAULTS.trees, 1, 100_000);
  // Limits that keep one build of the dev server near 100 MB or less. With
  // lods off, every tile holds the whole model: at most about 25 × 3.5 tiles.
  const fewest = lods === "off" ? Math.ceil(trees / 25) : 256;
  return {
    model: pick("model", MODELS, DEFAULTS.model),
    trees,
    maxPerTile: count(
      "maxPerTile",
      DEFAULTS.maxPerTile,
      Math.max(256, fewest),
      65_536,
    ),
    lods,
    triangles:
      lods === "made" ? readTriangles(params.get("triangles") ?? "") : [],
    draco: lods === "made" && params.get("draco") === "true",
  };
}

export function readTriangles(text: string): number[] {
  return text.split(",").map(Number).filter(Boolean);
}
