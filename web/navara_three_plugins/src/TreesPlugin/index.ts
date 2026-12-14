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
 * forest.trees.update({ scatter: { density: 150 } });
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
 * `trees`, so the layer keeps refining past the source's `maxZoom`.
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
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean"
    ? String(value)
    : undefined;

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
 * Whether trees grow in a feature with `properties`, as the engine places
 * them: every feature unless `modelProperty` is set, then those a model of
 * positive weight grows in: its `values` list the feature's value, or it has
 * no `values`. A `modelProperty` path reads into nested objects.
 */
export function treesGrowIn(
  trees: TreesMaterial,
  properties: Record<string, unknown> | undefined,
): boolean {
  const { modelProperty, models } = trees;
  if (modelProperty === undefined) return true;
  const path = pathOf(modelProperty);
  const value =
    path.length > 0 ? valueText(valueAt(properties, path)) : undefined;
  return (models ?? []).some(
    (model) =>
      (model.weight ?? 1) > 0 &&
      (!model.values?.length ||
        (value !== undefined && model.values.includes(value))),
  );
}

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
   * and stays hidden when none can. It shows only the features the trees
   * grow in ({@link treesGrowIn}), read when its features are created.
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
      scatter: { ...TREE_DEFAULTS, ...trees },
    });
    if (!canopy) return { trees: treesLayer };

    const color = canopy === true ? undefined : canopy.color;
    const canopyLayer = view.addLayer({
      ...rest,
      type: "vector",
      polygon: { clampToGround: true, color, show: color !== undefined },
    });
    if (trees.modelProperty !== undefined) {
      // A nested path reads only its top-level property.
      const [property] = pathOf(trees.modelProperty);
      const evaluate = ({ evaluator }: { evaluator: FeatureEvaluator }) =>
        evaluator.evaluate(
          ({ properties }) => ({ show: treesGrowIn(trees, properties) }),
          { filters: property === undefined ? [] : [property] },
        );
      canopyLayer.on("featureCreated", evaluate);
      canopyLayer.on("featureUpdated", evaluate);
    }
    if (color === undefined) {
      let deleted = false;
      canopyLayer.once("deleted", () => (deleted = true));
      void canopyColor(trees).then((top) => {
        if (top && !deleted) {
          canopyLayer.update({
            type: "vector",
            polygon: { color: top, show: true },
          });
        }
      });
    }
    return { trees: treesLayer, canopy: canopyLayer };
  }
}
