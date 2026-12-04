/**
 * Reads the `navara:trees` and `navara:scatter` metadata of a MapLibre `fill`
 * or `line` layer into Navara layers that place models on the same features.
 */

import type {
  LayerDescription,
  Quality,
  Source,
  ScatterModel,
  VectorLayer,
} from "@navaramap/three";

import type { StyleLayer } from "../engine/types";

import { toNavaraColor } from "./toEvaluatedValue";

/** The scatter materials a `fill` layer's `metadata` can ask for: `trees`
 * is `scatter` with tree defaults. */
export type ScatterKind = "trees" | "scatter";

/** The layer `metadata` key that asks for each scatter material. */
export const SCATTER_METADATA_KEYS: Record<ScatterKind, string> = {
  trees: "navara:trees",
  scatter: "navara:scatter",
};

type ScatterMaterial = NonNullable<VectorLayer["scatter"]>;

const NUMBER_FIELDS = [
  "density",
  "spacing",
  "heading",
  "size",
  "sizeVariation",
  "maxPerTile",
  "height",
  "wind",
] as const;
const BOOLEAN_FIELDS = [
  "impostor",
  "dither",
  "clampToGround",
  "castShadow",
  "receiveShadow",
  "lit",
] as const;

const QUALITIES: readonly Quality[] = ["low", "medium", "high", "ultra"];

const isOneOf = <T extends string>(list: readonly T[], key: string): key is T =>
  (list as readonly string[]).includes(key);

/** `models` as `[{ url, weight?, values?, size?, sizeVariation? }]`, or
 * `undefined` when it is not one. */
function toModels(value: unknown): ScatterModel[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const isNumber = (v: unknown) => v === undefined || typeof v === "number";
  const models = value.map((entry: unknown): ScatterModel | undefined => {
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
    ) as ScatterModel;
  });
  return models.every((m) => m !== undefined) ? models : undefined;
}

/** `offsets` as a list of numbers, or `undefined` when it is not one. */
const toOffsets = (value: unknown): number[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === "number")
    ? value
    : undefined;

/**
 * The layer a style layer asks for with `metadata["navara:trees"]` (`kind`
 * `"trees"`) or `metadata["navara:scatter"]` (`"scatter"`), or `undefined`
 * when it asks for none or cannot have it (warned). The value is the
 * material: `url` or `models` (`[{ url, weight? }]`) is required, a `color`
 * is a CSS color, and other fields keep their JSON value. Like the style
 * layer itself, a `fill` layer scatters inside the polygons of its source
 * layer only, and a `line` layer along its lines only (`geometryTypes`).
 */
export function toScatterLayerDescription(
  source: Source,
  styleLayer: StyleLayer,
  sourceType: string | undefined,
  kind: ScatterKind = "trees",
): LayerDescription | undefined {
  const key = SCATTER_METADATA_KEYS[kind];
  const value =
    "metadata" in styleLayer ? styleLayer.metadata?.[key] : undefined;
  if (value === undefined) return undefined;
  const warn = (message: string) =>
    console.warn(`Layer "${styleLayer.id}": "${key}" ${message}`);
  if (styleLayer.type !== "fill" && styleLayer.type !== "line") {
    warn(`applies to fill and line layers only. Skipping its ${kind}.`);
    return undefined;
  }
  if (sourceType !== "vector") {
    warn(`needs a vector tile source. Skipping its ${kind}.`);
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
    warn(`needs an object with a "url" or "models". Skipping its ${kind}.`);
    return undefined;
  }

  const material: ScatterMaterial = {
    geometryTypes: [styleLayer.type === "line" ? "line" : "polygon"],
  };
  for (const [key, field] of Object.entries(value)) {
    if (key === "url" && typeof field === "string") {
      material.url = field;
    } else if (key === "models" && models) {
      material.models = models;
    } else if (key === "offsets" && toOffsets(field)) {
      material.offsets = toOffsets(field);
    } else if (key === "modelProperty" && typeof field === "string") {
      material.modelProperty = field;
    } else if (
      key === "quality" &&
      typeof field === "string" &&
      isOneOf(QUALITIES, field)
    ) {
      material.quality = field;
    } else if (isOneOf(NUMBER_FIELDS, key) && typeof field === "number") {
      material[key] = field;
    } else if (isOneOf(BOOLEAN_FIELDS, key) && typeof field === "boolean") {
      material[key] = field;
    } else if (key === "color" && toNavaraColor(field)) {
      material.color = toNavaraColor(field)?.color;
    } else {
      warn(`ignores "${key}": not a ${kind} field of the right type.`);
    }
  }

  return {
    type: "vector",
    source,
    ...("source-layer" in styleLayer && styleLayer["source-layer"]
      ? { sourceLayers: [styleLayer["source-layer"]] }
      : {}),
    [kind]: material,
  };
}
