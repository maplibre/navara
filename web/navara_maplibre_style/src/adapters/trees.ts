/**
 * Reads the `navara:trees` metadata of a MapLibre `fill` layer into a Navara
 * trees layer over the same features.
 */

import type {
  LayerDescription,
  Source,
  TreeSpecies,
  VectorLayer,
} from "@navaramap/three";

import type { StyleLayer } from "../engine/types";

import { toNavaraColor } from "./toEvaluatedValue";

/** The layer `metadata` key that adds trees to a `fill` layer. */
export const TREES_METADATA_KEY = "navara:trees";

type TreesMaterial = NonNullable<VectorLayer["trees"]>;

const NUMBER_FIELDS = [
  "density",
  "size",
  "sizeVariation",
  "maxPerTile",
  "height",
  "wind",
] as const;
const BOOLEAN_FIELDS = [
  "clampToGround",
  "castShadow",
  "receiveShadow",
  "lit",
] as const;

const isOneOf = <T extends string>(list: readonly T[], key: string): key is T =>
  (list as readonly string[]).includes(key);

/** `models` as `[{ url, weight?, values?, size?, sizeVariation? }]`, or
 * `undefined` when it is not one. */
function toModels(value: unknown): TreeSpecies[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const isNumber = (v: unknown) => v === undefined || typeof v === "number";
  const models = value.map((entry: unknown): TreeSpecies | undefined => {
    const { url, weight, values, size, sizeVariation } = (entry ??
      {}) as Record<string, unknown>;
    const valid =
      typeof url === "string" &&
      isNumber(weight) &&
      isNumber(size) &&
      isNumber(sizeVariation) &&
      (values === undefined ||
        (Array.isArray(values) && values.every((v) => typeof v === "string")));
    if (!valid) return undefined;
    return Object.fromEntries(
      Object.entries({ url, weight, values, size, sizeVariation }).filter(
        ([, v]) => v !== undefined,
      ),
    ) as TreeSpecies;
  });
  return models.every((m) => m !== undefined) ? models : undefined;
}

/**
 * The trees layer a style layer asks for with `metadata["navara:trees"]`, or
 * `undefined` when it asks for none or cannot have them (warned). The value
 * is the `trees` material: `url` or `models` (`[{ url, weight? }]`) is
 * required, a `color` is a CSS color, and other fields keep their JSON value.
 */
export function toTreesLayerDescription(
  source: Source,
  styleLayer: StyleLayer,
  sourceType: string | undefined,
): LayerDescription | undefined {
  const value =
    "metadata" in styleLayer
      ? styleLayer.metadata?.[TREES_METADATA_KEY]
      : undefined;
  if (value === undefined) return undefined;
  const warn = (message: string) =>
    console.warn(
      `Layer "${styleLayer.id}": "${TREES_METADATA_KEY}" ${message}`,
    );
  if (styleLayer.type !== "fill") {
    warn("applies to fill layers only. Skipping its trees.");
    return undefined;
  }
  if (sourceType !== "vector") {
    warn("needs a vector tile source. Skipping its trees.");
    return undefined;
  }
  const models = toModels(
    typeof value === "object" && value !== null
      ? (value as { models?: unknown }).models
      : undefined,
  );
  if (
    typeof value !== "object" ||
    value === null ||
    (typeof (value as { url?: unknown }).url !== "string" && !models)
  ) {
    warn('needs an object with a "url" or "models". Skipping its trees.');
    return undefined;
  }

  const trees: TreesMaterial = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === "url" && typeof field === "string") {
      trees.url = field;
    } else if (key === "models" && models) {
      trees.models = models;
    } else if (key === "speciesProperty" && typeof field === "string") {
      trees.speciesProperty = field;
    } else if (isOneOf(NUMBER_FIELDS, key) && typeof field === "number") {
      trees[key] = field;
    } else if (isOneOf(BOOLEAN_FIELDS, key) && typeof field === "boolean") {
      trees[key] = field;
    } else if (key === "color" && toNavaraColor(field)) {
      trees.color = toNavaraColor(field)?.color;
    } else {
      warn(`ignores "${key}": not a trees field of the right type.`);
    }
  }

  return {
    type: "vector",
    source,
    ...("source-layer" in styleLayer && styleLayer["source-layer"]
      ? { sourceLayers: [styleLayer["source-layer"]] }
      : {}),
    trees,
  };
}
