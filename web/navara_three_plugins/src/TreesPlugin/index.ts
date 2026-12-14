/**
 * TreesPlugin — Navara Plugin for forests and street trees.
 *
 * {@link TreesPlugin.addLayer} adds a `vector` layer whose `scatter` material
 * starts from {@link TREE_DEFAULTS}: 12 m trees of ±30 % height, drawn far
 * away as impostors. With `canopy`, it also adds a draped polygon layer over
 * the same source layers that paints the ground where the trees grow, which
 * carries a forest far away, where a tile draws few trees.
 *
 * The plugin uses only the public API, so a preset for other models (rocks,
 * lamps, crops) is a plugin of the same shape: defaults spread under the
 * user's `scatter` fields.
 *
 * ## Usage
 *
 * ```ts
 * import ThreeView from "@navaramap/three";
 * import { TileJsonPlugin, TreesPlugin } from "@navaramap/three-plugins";
 *
 * const view = new ThreeView({ container });
 * const tilejson = new TileJsonPlugin();
 * view.addPlugin(tilejson);
 * const trees = new TreesPlugin();
 * view.addPlugin(trees);
 * await view.init();
 *
 * const tiles = await tilejson.addSource({
 *   type: "vector-tile",
 *   url: "https://tiles.openfreemap.org/planet",
 * });
 * // Trees in the `wood` polygons of OpenMapTiles `landcover`, over a fill
 * // colored like the model seen from above.
 * const forest = trees.addLayer({
 *   source: tiles,
 *   sourceLayers: ["landcover"],
 *   trees: {
 *     modelProperty: "class",
 *     models: [{ url: "https://example.com/oak.glb", values: ["wood"] }],
 *   },
 *   canopy: true,
 * });
 *
 * // Both are plain layers: update or delete each.
 * forest.trees.update({ type: "vector", scatter: { density: 150 } });
 * forest.canopy?.delete();
 * ```
 */
import ThreeView, {
  Color,
  Plugin,
  scatterModelTopColor,
  type FeatureEvaluator,
  type Layer,
  type VectorLayer,
  type ViewContext,
} from "@navaramap/three";

/** The `scatter` material of a layer that {@link TreesPlugin} adds. */
export type TreesMaterial = NonNullable<VectorLayer["scatter"]>;

/**
 * The fields {@link TreesPlugin.addLayer} gives the `scatter` material when
 * its `trees` do not set them.
 */
export const TREE_DEFAULTS = {
  size: 12,
  sizeVariation: 0.3,
  impostor: true,
} as const satisfies TreesMaterial;

/**
 * A draped fill under the trees: `true` colors it like the trees' models
 * seen from above ({@link scatterModelTopColor}), mixed by their weights;
 * `{ color }` sets the color.
 */
export type TreesCanopy = boolean | { color?: Color };

/**
 * A layer of trees: a `vector` layer description whose only material is
 * `scatter`, given as `trees`, so the layer keeps refining past the
 * source's `maxZoom`.
 */
export type TreesLayerDescription = Omit<
  VectorLayer,
  "type" | "point" | "billboard" | "text" | "polyline" | "polygon" | "scatter"
> & {
  /** The `scatter` fields, over {@link TREE_DEFAULTS}. */
  trees: TreesMaterial;
  /** Adds a draped fill under the trees. Default: none. */
  canopy?: TreesCanopy;
};

/** The layers {@link TreesPlugin.addLayer} adds. */
export type TreesLayers = {
  /** The `vector` layer of the trees. */
  trees: Layer;
  /** The draped fill, when `canopy` asked for it. */
  canopy?: Layer;
};

/** Text of a feature property as the engine matches it to `values`. */
const valueText = (value: unknown): string | undefined =>
  typeof value === "number"
    ? numberText(value)
    : typeof value === "string" || typeof value === "boolean"
      ? String(value)
      : undefined;

/**
 * A number's text as the engine writes it: its shortest digits as a plain
 * decimal, never with an exponent (`0.0000001`, not `1e-7`).
 */
function numberText(n: number): string {
  const text = String(n);
  const exponent = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!exponent) return text;
  const [, sign, whole, fraction = "", power] = exponent;
  const digits = whole + fraction;
  const e = Number(power);
  return e > 0
    ? sign + digits.padEnd(e + 1, "0")
    : `${sign}0.${"0".repeat(-e - 1)}${digits}`;
}

/** `fields` without those that are `undefined` or `null`, which an update
 * leaves as they are. */
const definedFields = <T extends object>(fields: T): T =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value != null),
  ) as T;

/** The path of keys `modelProperty` names. */
const pathOf = (modelProperty: string | readonly string[]) =>
  typeof modelProperty === "string" ? [modelProperty] : modelProperty;

/**
 * The value at `path` in `properties`. Each key reads into the object the
 * value so far is, or holds as JSON text (vector tiles store nested objects
 * as JSON text). `undefined` when a key is missing or a value on the way is
 * not an object.
 */
function valueAt(
  properties: Record<string, unknown> | undefined,
  path: readonly string[],
): unknown {
  let value: unknown = properties;
  for (const key of path) {
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return undefined;
      }
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * Text of the value at `path` in `properties`, as the engine reads
 * `modelProperty` (`navara_parser::property_path`, whose cases
 * `property_path_cases.json` both run). A number read from a vector tile as
 * float32 reaches JavaScript widened, so its text can differ from the
 * engine's (`0.1` reads `0.10000000149011612`).
 *
 * @internal
 */
export function propertyText(
  properties: Record<string, unknown> | undefined,
  path: readonly string[],
): string | undefined {
  return path.length > 0 ? valueText(valueAt(properties, path)) : undefined;
}

/**
 * Whether trees grow in a feature with `properties`, as the engine places
 * them. Without `modelProperty`, one model (or `url`) grows in every
 * feature. Otherwise those a model of positive weight grows in: its
 * `values` list the feature's value of `modelProperty`, or it has no
 * `values`; without `modelProperty` no feature has a value to list. A
 * `modelProperty` path reads into nested objects.
 */
export function treesGrowIn(
  trees: TreesMaterial,
  properties: Record<string, unknown> | undefined,
): boolean {
  const { modelProperty, models = [] } = trees;
  if (modelProperty == null && models.length <= 1) return true;
  const value =
    modelProperty == null
      ? undefined
      : propertyText(properties, pathOf(modelProperty));
  return models.some(
    (model) =>
      (model.weight ?? 1) > 0 &&
      (!model.values?.length ||
        (value !== undefined && model.values.includes(value))),
  );
}

/** Whether the trees are scattered inside polygons at all. */
const fillsPolygons = ({ geometryTypes, density }: TreesMaterial) =>
  (geometryTypes?.includes("polygon") ?? true) && (density ?? 1) > 0;

/** The fields of the trees that decide where the canopy shows. */
const PLACEMENT_FIELDS = [
  "modelProperty",
  "models",
  "url",
  "geometryTypes",
  "density",
] as const;

/**
 * The trees' color seen from above: their models' colors mixed by weight in
 * linear light, models that cannot be loaded left out. `undefined` when none
 * can.
 */
async function canopyColor(trees: TreesMaterial): Promise<Color | undefined> {
  const models = trees.models?.length
    ? trees.models.map(({ url, weight }) => ({ url, weight: weight ?? 1 }))
    : trees.url
      ? [{ url: trees.url, weight: 1 }]
      : [];
  const colors = await Promise.all(
    models.map(async (m) => ({
      color: await scatterModelTopColor(m.url),
      weight: m.weight,
    })),
  );
  let [r, g, b, total] = [0, 0, 0, 0];
  for (const { color, weight } of colors) {
    if (!color || weight <= 0) continue;
    const [cr, cg, cb] = color.toArray();
    [r, g, b, total] = [
      r + cr * weight,
      g + cg * weight,
      b + cb * weight,
      total + weight,
    ];
  }
  return total > 0
    ? new Color().setRGBLinear(r / total, g / total, b / total)
    : undefined;
}

export class TreesPlugin extends Plugin<ThreeView, ViewContext> {
  private view?: ThreeView;

  async init(view: ThreeView, _ctx: ViewContext): Promise<void> {
    this.view = view;
  }

  /**
   * Adds a layer of trees and, with `canopy`, the draped fill under them.
   * Must be called after `view.init()`.
   *
   * Without a `color`, the canopy layer stays hidden until its models load,
   * and stays hidden when none can. It shows only the polygons the trees
   * grow in ({@link treesGrowIn}), and follows `trees.update()`.
   */
  addLayer(desc: TreesLayerDescription): TreesLayers {
    const view = this.view;
    if (!view) {
      throw new Error(
        "TreesPlugin: addLayer() must be called after view.init().",
      );
    }
    const { trees, canopy, ...rest } = desc;
    const treesLayer = view.addLayer({
      ...rest,
      type: "vector",
      // A field left `undefined` keeps its default.
      scatter: {
        ...TREE_DEFAULTS,
        ...(Object.fromEntries(
          Object.entries(trees).filter(([, value]) => value !== undefined),
        ) as TreesMaterial),
      },
    });
    if (!canopy) return { trees: treesLayer };

    const color = canopy === true ? undefined : canopy.color;
    const canopyLayer = view.addLayer({
      ...rest,
      type: "vector",
      polygon: { clampToGround: true, color, show: color !== undefined },
    });
    // The trees' fields as the engine holds them: an update merges its
    // fields into them.
    let current: TreesMaterial = trees;
    const evaluate = ({ evaluator }: { evaluator: FeatureEvaluator }) => {
      const fills = fillsPolygons(current);
      // A nested path reads only its top-level property.
      const property =
        current.modelProperty == null
          ? undefined
          : pathOf(current.modelProperty)[0];
      evaluator.evaluate(
        ({ properties }) => ({
          show: fills && treesGrowIn(current, properties),
        }),
        { filters: property === undefined ? [] : [property] },
      );
    };
    canopyLayer.on("featureCreated", evaluate);
    canopyLayer.on("featureUpdated", evaluate);

    let deleted = false;
    let colorRequest = 0;
    canopyLayer.once("deleted", () => (deleted = true));
    // The plugin shows the fill once it has a color and hides it when it
    // has none, until the user sets `show` themselves.
    let shown = color !== undefined;
    let userSetShow = false;
    let updating = false;
    canopyLayer.on("updated", (layer) => {
      if (updating) return;
      const polygon = "polygon" in layer ? layer.polygon : undefined;
      if (polygon?.show != null) userSetShow = true;
    });
    const recolor = () => {
      const request = ++colorRequest;
      void canopyColor(current).then((top) => {
        if (deleted || request !== colorRequest) return;
        const has = top !== undefined;
        const toggle = !userSetShow && has !== shown;
        if (!has && !toggle) return;
        if (toggle) shown = has;
        updating = true;
        try {
          canopyLayer.update({
            type: "vector",
            polygon: {
              ...(top && { color: top }),
              ...(toggle && { show: has }),
            },
          });
        } finally {
          updating = false;
        }
      });
    };
    if (color === undefined) recolor();

    treesLayer.on("updated", (layer) => {
      const scatter = "scatter" in layer ? layer.scatter : undefined;
      if (deleted || !scatter) return;
      // The engine keeps a field that an update leaves `undefined` or
      // `null` (the fields read here clear no other way).
      const given = definedFields(scatter);
      const changed = PLACEMENT_FIELDS.filter(
        (field) =>
          field in given &&
          JSON.stringify(given[field]) !== JSON.stringify(current[field]),
      );
      current = { ...current, ...given };
      if (changed.length === 0) return;
      canopyLayer.forceUpdate();
      if (
        color === undefined &&
        changed.some((field) => field === "models" || field === "url")
      ) {
        recolor();
      }
    });
    return { trees: treesLayer, canopy: canopyLayer };
  }
}
