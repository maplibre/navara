import {
  type ExtractProperties,
  type FeatureSetId,
  type LayerId,
} from "@navaramap/core";
import type {
  ModelMaterial as NavaraModelMaterial,
  PointMaterial,
  PolygonMaterial,
  PolylineMaterial,
  TextMaterial,
} from "@navaramap/engine";
import { BufferGeometry, Mesh, Object3D } from "three";
import type { Material, NormalBufferAttributes } from "three";

import {
  canBlendBatchTransition,
  hasBatchReceived,
  hasFeatureIdTexture,
  hasOwnBatchEmissive,
  isBatchShown,
  readBatchShowOpacity,
  writeEvaluatedBatchValues,
  type BatchedAttributeName,
  type BatchTransitionKey,
  type BatchTransitionStart,
  type BatchTransitionTiming,
  type BatchTransitionValue,
  type Easing,
} from "../batchTexture";
import { Color } from "../Color";
import type { FeatureHandler } from "../event/context";
import { HeatmapMesh } from "../heatmap/HeatmapMesh";
import type { LineCap } from "../lineDash";
import {
  InstancedMesh,
  isFeatureMesh,
  ModelMesh,
  type ModelMaterial,
  BatchedFeatureMesh,
  type ModelBatchedAttributeName,
  InstancedSpriteMesh,
  BatchedSdfTextMesh,
  PolylineMesh,
  type GeometryType,
  VALID_GEOMETRY_TYPES,
} from "../mesh";
import type { BatchTransitionTarget } from "../mesh/batchTransitionTarget";
import type { Anchor, TextAlign, VariableAnchor } from "../type";

type AvailableMaterialProperty = ExtractProperties<
  PointMaterial &
    PolylineMaterial &
    PolygonMaterial &
    NavaraModelMaterial &
    TextMaterial
>;

/**
 * Material properties that can be evaluated and modified per-feature.
 */
export type EvaluatableMaterialProperty = {
  /** Feature color expression from layer configuration. */
  color: AvailableMaterialProperty["color"];
  /** Feature visibility expression from layer configuration. */
  show: AvailableMaterialProperty["show"];
  /** Extruded height expression from layer configuration (for polygons). */
  extrudedHeight: AvailableMaterialProperty["extrudedHeight"];
  /** Height expression from layer configuration. */
  height: AvailableMaterialProperty["height"];
  /** Text content expression from layer configuration (for text). */
  text: AvailableMaterialProperty["text"];
  /** Line width expression from layer configuration (for polylines). */
  width: AvailableMaterialProperty["width"];
  /** Softens this line's edge over this many pixels (for polylines).
   *  Overrides the material's `blur`. */
  blur: AvailableMaterialProperty["blur"];
  /** Dash pattern of this line: alternating dash and gap lengths in line
   *  widths. An empty array draws it solid. Overrides the material's
   *  `dashArray`. */
  dashArray: number[];
  /** Shape of the ends of this line's dashes. Overrides the material's `cap`. */
  cap: LineCap;
  /** Point/text size expression from layer configuration (for points/text). */
  size: AvailableMaterialProperty["size"];
  /** Extra space between characters in ems (for text). Overrides the
   *  material's `letterSpacing` for this feature. */
  letterSpacing: AvailableMaterialProperty["letterSpacing"];
  /** Opacity expression from layer configuration (for polygons/points/text where supported). */
  opacity: AvailableMaterialProperty["opacity"];
  /** Per-feature declutter placement priority (for points/billboards/text);
   *  higher wins an overlap. Overrides the layer's `declutterPriority`. */
  declutterPriority: AvailableMaterialProperty["declutterPriority"];
  /** Image URL for billboards; packed into a shared per-mesh texture atlas. */
  image: string;
  /** Name of an icon in the billboard material's `sprite`, in place of
   *  `image`. */
  icon: string;
  /** Whether this label/sprite lies in the screen plane (`"upright"`) or on
   *  the globe surface (`"flat"`). Overrides the material's
   *  `textFacing`/`billboardFacing`/`pointFacing` for this feature. */
  facing: "upright" | "flat";
  /** Whether this label/sprite turns with the camera rather than with the
   *  map. Overrides the material's `rotateWithCamera` for this feature. */
  rotateWithCamera: boolean;
  /** Whether this label places each glyph on its own along its line (for
   *  text). Overrides the material's `spreadGlyphs` for this feature. */
  spreadGlyphs: boolean;
  /** In-plane rotation of this label/sprite about its anchor, in degrees,
   *  clockwise seen from the front; along a line, of each glyph about its own
   *  centre. Overrides the material's `rotation`. */
  rotation: number;
  /** Part of this label/sprite placed at its anchor point. Overrides the
   *  material's `anchor`. */
  anchor: Anchor;
  /** Shift of this label/sprite from its anchor point, x right and y down:
   *  in ems for text, in the unit of `size` for points and billboards.
   *  Overrides the material's `offset`. */
  offset: { x: number; y: number };
  /** Placements the declutter pass picks from for this label (for text), in
   *  order. Overrides the material's `variableAnchors`. */
  variableAnchors: VariableAnchor[];
  /** Line justification of this label (for text). Overrides the material's
   *  `textAlign`. */
  textAlign: TextAlign;
  /** Outline color of this label, or halo color of this billboard's SDF
   *  icon. Overrides the material's `outlineColor`. */
  outlineColor: AvailableMaterialProperty["outlineColor"];
  /** Outline opacity of this label, or halo opacity of this billboard's SDF
   *  icon. Overrides the material's `outlineOpacity`. */
  outlineOpacity: AvailableMaterialProperty["outlineOpacity"];
  /** Outline thickness of this label in 1/64 em, or halo width of this
   *  billboard's SDF icon in screen pixels. Overrides the material's
   *  `outlineWidth`. */
  outlineWidth: AvailableMaterialProperty["outlineWidth"];
  /** Width over which this label's outline (1/64 em) or this billboard's
   *  SDF halo (screen pixels) fades out. Overrides the material's
   *  `outlineBlur`. */
  outlineBlur: AvailableMaterialProperty["outlineBlur"];
  /** Emissive color expression (for polygons/3D Tiles models/points/billboards/text). */
  emissive: AvailableMaterialProperty["emissiveColor"];
  /** Emissive intensity expression (for polygons/3D Tiles models/points/billboards/text). */
  emissiveIntensity: AvailableMaterialProperty["emissiveIntensity"];
  /** Kernel radius of this point in screen pixels (for heatmaps).
   *  Overrides the material's `radius`; a negative value follows it. */
  radius: number;
  /** How much this point adds to the density (for heatmaps). Overrides the
   *  material's `weight`. */
  weight: number;
};

type EvaluatableMaterialPropertyKey = keyof EvaluatableMaterialProperty;

type EvaluatedMaterialProperty = {
  color: Color;
  show: boolean;
  extrudedHeight: number;
  height: number;
  text: string;
  width: number;
  blur: number;
  dashArray: number[];
  cap: LineCap;
  size: number;
  letterSpacing: number;
  opacity: number;
  declutterPriority: number;
  image: string | null;
  icon: string | null;
  facing: "upright" | "flat";
  rotateWithCamera: boolean;
  spreadGlyphs: boolean;
  rotation: number;
  anchor: Anchor;
  offset: { x: number; y: number };
  variableAnchors: VariableAnchor[];
  textAlign: TextAlign;
  outlineColor: Color;
  outlineOpacity: number;
  outlineWidth: number;
  outlineBlur: number;
  emissive: Color;
  emissiveIntensity: number;
  radius: number;
  weight: number;
};

/**
 * The evaluated values that can be returned from the evaluate callback.
 * All properties are optional - only return the ones you want to modify.
 */
export type EvaluatedValue = {
  /** The evaluated color for this feature. */
  [K in EvaluatableMaterialPropertyKey]: EvaluatedMaterialProperty[K];
};

/** How a property moves from the value a feature shows to a new one. */
export type Transition = {
  /** Milliseconds the blend takes. */
  duration: number;
  /**
   * Milliseconds from the evaluation to the start of the blend. A negative
   * delay starts the blend part way through. Defaults to 0.
   */
  delay?: number;
  /** Curve mapping the linear progress to the blend. Defaults to `"linear"`. */
  easing?: Easing;
};

/** Properties that can transition. Applied to polygons and polylines only. */
export type TransitionableProperty =
  | "color"
  | "opacity"
  | "show"
  | "height"
  | "extrudedHeight"
  | "width"
  | "emissive"
  | "emissiveIntensity";

/** The timing of one property, and optionally the values it starts from. */
export type PropertyTransition<K extends TransitionableProperty> =
  Transition & {
    /**
     * The value the blend starts from when the feature enters: when it
     * receives its first value of any property, when its `show` turns true,
     * and when its feature set is shown again, as a tile is after the tiles
     * of another zoom level hid it. Defaults to the value the layer draws
     * the feature with.
     */
    enter?: EvaluatedValue[K];
    /**
     * The value the blend starts from on every evaluation, in place of the
     * value the feature shows, even when the new value is the one the
     * property already moves to. Meant for timelines: computing `delay` from
     * the timeline's time keeps every evaluation on the same blend.
     */
    from?: EvaluatedValue[K];
  };

/** The timing of each property of a result that transitions. */
export type EvaluatedTransition = {
  [K in TransitionableProperty]?: PropertyTransition<K>;
};

/**
 * What the evaluate callback returns: the properties to override, and
 * optionally how they move to their new values.
 */
export type EvaluatedResult = Partial<EvaluatedValue> & {
  /**
   * How the properties returned in this result move to their new values. A
   * property without one applies at once, and so does every property of a
   * feature that is hidden and stays hidden.
   */
  transition?: EvaluatedTransition;
};

/** Scalar properties that can transition, with the stored key of each. */
const SCALAR_TRANSITIONS = [
  ["emissiveIntensity", "emissiveIntensity"],
  ["height", "height"],
  ["extrudedHeight", "extrudedHeight"],
  ["width", "lineWidth"],
  ["opacity", "opacity"],
] as const;

// Values of the transition being started; nothing keeps them past a call.
const layerValue = [0, 0, 0];
const scratchTo = [0, 0, 0];
const scratchFrom = [0, 0, 0];
const scratchEnter = [0, 0, 0];
const batchStart: BatchTransitionStart = {
  from: undefined,
  restart: false,
  enter: layerValue,
  entering: false,
  hidden: false,
};
const batchTiming: BatchTransitionTiming = {
  start: 0,
  duration: 0,
  easing: "linear",
};

/**
 * Re-export GeometryType from mesh constants for convenience.
 * Geometry type for feature evaluation context.
 * Tells the evaluator which geometry type is being rendered.
 */
export type { GeometryType };

/**
 * Information about a feature batch, passed to evaluation callbacks.
 */
export type FeatureInfo = {
  /**
   * The feature's canonical global batch id (its first instance's id when a
   * feature spans several instances, e.g. MultiPoint). Pick events report the
   * same canonical id, so picks and evaluations correlate through this field.
   * Valid only while the feature set exists: removing it frees the id for
   * reuse by other features.
   */
  batchId: number;
  properties: Record<string, unknown> | undefined;
  /**
   * The feature's top-level id (GeoJSON `id` or MVT feature id), as a string
   * or number, when the source data has one. It is stored apart from
   * `properties`, so it never collides with a property name.
   */
  featureId?: string | number;
  layerId: LayerId | undefined;
  /** Mesh geometry type (e.g., "billboard", "text"). Not GeoJSON geometry ("Point", "Polygon"). */
  meshGeomType?: GeometryType;
};

/**
 * Callback function type for feature evaluator operations.
 */
export type FeatureEvaluatorCallback = (info: FeatureInfo) => EvaluatedResult;

/**
 * Provides access to feature data and allows dynamic styling of features based on their properties.
 * Received through the `featureCreated` and `featureUpdated` events on a Layer.
 *
 * Use this class to:
 * - Read feature properties from the data source
 * - Dynamically style features based on their properties
 *
 * @example
 * ```typescript
 * // Style 3D Tiles buildings by height
 * layer.on("featureUpdated", (evaluator) => {
 *   evaluator.evaluate(({ properties }) => {
 *     const measuredHeight = properties?.["height"] as number;
 *
 *     // Color and visibility based on building height
 *     const color = (() => {
 *       if (measuredHeight < 30) return new Color().setStyle("#00ff00");
 *       if (measuredHeight < 60) return new Color().setStyle("#ffff00");
 *       if (measuredHeight < 90) return new Color().setStyle("#ff00ff");
 *       return new Color().setStyle("#ff0000");
 *     })();
 *
 *     return {
 *       color,
 *       show: measuredHeight >= 30, // Hide small buildings
 *     };
 *   });
 * });
 *
 * // Style GeoJSON polygons with extrusion based on properties
 * layer.on("featureUpdated", (evaluator) => {
 *   evaluator.evaluate(({ properties }) => {
 *     const height = (properties?.["height"] as number) ?? 0;
 *     const extrudedHeight = (properties?.["extrudedHeight"] as number) ?? 0;
 *
 *     return {
 *       height,
 *       extrudedHeight,
 *     };
 *   });
 * });
 *
 * // Re-evaluate styles
 * const onChange = () => {
 *   layer.forceUpdate(); // Triggers featureUpdated events
 * };
 * ```
 */
export class FeatureEvaluator {
  private handler: FeatureHandler;
  private layerId: LayerId;
  /**
   * The feature set's id, as in the layer's feature events and picks. A tile
   * loaded again is a new feature set with a new id; to identify a feature,
   * use {@link FeatureInfo.featureId}.
   */
  readonly featureSetId: FeatureSetId;
  private cachedBatchedProperties?: Map<
    number,
    Record<string, unknown> | undefined
  >;
  private filterCacheKey?: string;
  private cachedFilteredProperties?: Map<
    number,
    Record<string, unknown> | undefined
  >;
  private batchIds: number[] = [];
  /** Top-level feature ids (GeoJSON or MVT) by batch index, for cached reads. */
  private featureIds: (string | number | undefined)[] = [];
  /** Batch indices by batch id, built from `batchIds` on first use. */
  private indicesByBatchId?: Map<number, number[]>;
  /** The batch indices `evaluate()` is limited to, set while the layer re-evaluates only some features. */
  private only?: readonly number[];
  /** Whether the features enter on the next evaluation. */
  private entering = false;

  /**
   * The underlying Three.js object representing this feature.
   * Can be used for advanced manipulation, but prefer using `evaluate()` for styling.
   */
  // TODO: Need to support TSL if we export it.
  private obj: Object3D;

  constructor(
    handler: FeatureHandler,
    layerId: LayerId,
    featureSetId: FeatureSetId,
    obj: Object3D,
  ) {
    this.handler = handler;
    this.layerId = layerId;
    this.featureSetId = featureSetId;
    this.obj = obj;
  }

  /**
   * Track objects we've already warned about to avoid log spam.
   * Uses WeakSet so objects can be garbage collected.
   */
  private static readonly warnedObjects = new WeakSet<Object3D>();

  /**
   * Type guard to check if an Object3D has a geometryType getter.
   */
  private hasGeometryType(
    obj: Object3D,
  ): obj is Object3D & { geometryType: unknown } {
    return "geometryType" in obj;
  }

  /**
   * Determine geometry type from the mesh object.
   * Reads geometryType getter if available on the mesh.
   * Validates that the returned value is a valid GeometryType literal.
   */
  private determineGeometryType(obj: Object3D): GeometryType | undefined {
    if (this.hasGeometryType(obj)) {
      const value = obj.geometryType;

      // Runtime validation: ensure the returned value is a valid GeometryType
      if (
        typeof value === "string" &&
        VALID_GEOMETRY_TYPES.includes(value as GeometryType)
      ) {
        return value as GeometryType;
      }

      // Invalid value from geometryType - warn once per object to avoid log spam
      if (!FeatureEvaluator.warnedObjects.has(obj)) {
        FeatureEvaluator.warnedObjects.add(obj);
        console.warn(
          `Invalid geometry type returned from geometryType getter: "${value}". Expected one of: ${VALID_GEOMETRY_TYPES.join(", ")}`,
        );
      }
    }
    return undefined;
  }

  /**
   * Reads the properties of this feature from the data source.
   * The callback is invoked for each batch within this feature.
   *
   * @param f - Callback function that receives feature info for each batch
   *
   * @example
   * ```typescript
   * // Log all properties
   * evaluator.readFeatureProperties(({ batchId, properties }) => {
   *   console.log(`Batch ${batchId}:`, properties);
   * });
   *
   * // Access nested JSON attributes (common in MVT/PLATEAU data)
   * evaluator.readFeatureProperties(({ properties }) => {
   *   const attributes = JSON.parse((properties?.["attributes"] as string) ?? "{}");
   *   const minHeight = attributes["minHeight"];
   *   const maxHeight = attributes["maxHeight"];
   * });
   * ```
   */
  readFeatureProperties(f: (info: FeatureInfo, batchIndex: number) => void) {
    // Read geometry type dynamically to handle cases where it changes after evaluator creation
    const meshGeomType = this.determineGeometryType(this.obj);

    if (this.cachedBatchedProperties) {
      for (const [batchIdx, properties] of this.cachedBatchedProperties) {
        f(
          {
            layerId: this.layerId,
            batchId: this.batchIds[batchIdx],
            properties,
            featureId: this.featureIds[batchIdx],
            meshGeomType,
          },
          batchIdx,
        );
      }
    } else {
      this.cachedBatchedProperties = new Map();
      this.handler.readAllBatchedProperties(
        this.featureSetId,
        (
          batchIdx: number,
          batchId: number,
          properties: Record<string, unknown> | undefined,
          featureId: string | number | undefined,
        ) => {
          this.cachedBatchedProperties?.set(batchIdx, properties);
          this.batchIds[batchIdx] = batchId;
          this.featureIds[batchIdx] = featureId;
          this.indicesByBatchId = undefined;
          f(
            {
              layerId: this.layerId,
              batchId,
              properties,
              featureId,
              meshGeomType,
            },
            batchIdx,
          );
        },
      );
    }
  }

  /**
   * Reads only the specified root properties of this feature.
   * This is more efficient than `readFeatureProperties` when only a few properties are needed.
   *
   * @param keys - Array of property key names to read
   * @param f - Callback function that receives feature info for each batch
   *
   * @example
   * ```typescript
   * evaluator.readFilteredFeatureProperties(["height", "name"], ({ batchId, properties }) => {
   *   const { height, name } = properties;
   * });
   * ```
   */
  readFilteredFeatureProperties(
    keys: string[],
    f: (info: FeatureInfo, batchIndex: number) => void,
  ) {
    // Read geometry type dynamically to handle cases where it changes after evaluator creation
    const meshGeomType = this.determineGeometryType(this.obj);

    const cacheKey = keys.join("|");
    if (this.filterCacheKey === cacheKey && this.cachedFilteredProperties) {
      for (const [batchIndex, filtered] of this.cachedFilteredProperties) {
        f(
          {
            layerId: this.layerId,
            batchId: this.batchIds[batchIndex],
            properties: filtered,
            featureId: this.featureIds[batchIndex],
            meshGeomType,
          },
          batchIndex,
        );
      }
    } else {
      this.cachedFilteredProperties = new Map();
      this.filterCacheKey = cacheKey;

      this.handler.readFilteredBatchedProperties(
        this.featureSetId,
        keys,
        (
          batchIndex: number,
          batchId: number,
          filtered?: unknown[],
          featureId?: string | number,
        ) => {
          const properties: Record<string, unknown> = {};
          for (let i = 0; i < keys.length; i++) {
            properties[keys[i]] = filtered?.[i];
          }
          this.cachedFilteredProperties?.set(batchIndex, properties);
          this.batchIds[batchIndex] = batchId;
          this.featureIds[batchIndex] = featureId;
          this.indicesByBatchId = undefined;
          f(
            {
              layerId: this.layerId,
              batchId,
              properties,
              featureId,
              meshGeomType,
            },
            batchIndex,
          );
        },
      );
    }
  }

  /**
   * Evaluates and applies dynamic styles to features based on their properties.
   * The callback is invoked for each batch (sub-feature) within this feature.
   *
   * Supported style properties:
   * - `color` - Feature color (use `new Color()`)
   * - `show` - Feature visibility (boolean)
   * - `height` - Feature height in meters
   * - `extrudedHeight` - Extrusion height for polygons in meters
   * - `text` - Label text content (for text/label features)
   * - `width` - Line width in pixels (for polylines)
   * - `blur` - Softens the line's edge over this many pixels (for polylines)
   * - `size` - Feature size in pixels (for points/text)
   * - `opacity` - Feature opacity 0-1
   * - `declutterPriority` - Placement priority for decluttering; higher wins
   *   an overlap (for points/billboards/text with `declutter` enabled)
   * - `image` - Image URL (for billboards); loaded once per distinct URL and
   *   packed into the layer's texture atlas. Return `null` to clear a
   *   previous per-feature image and revert to the material's default `url`;
   *   omit the key to leave it unchanged.
   * - `icon` - Name of an icon in the billboard material's `sprite`, in place
   *   of `image`; a name the sprite lacks hides the billboard. `null` and an
   *   omitted key work as for `image`.
   * - `emissive` - Emissive color (for batched polygons/3D Tiles models/
   *   points/billboards/text; ignored on models without batch/feature ids).
   *   Pairs with `emissiveIntensity` and drives selective bloom. On text only
   *   the glyph fill glows — outline and background stay dark.
   * - `emissiveIntensity` - Emissive intensity multiplier (for batched
   *   polygons/3D Tiles models/points/billboards/text)
   * - `outlineColor`, `outlineOpacity`, `outlineWidth`, `outlineBlur` - The
   *   label's outline (for text), or the halo of an SDF icon (for
   *   billboards); width and blur in the material's unit (1/64 em for text,
   *   screen pixels for billboards). Unset fields keep their current value
   *
   * Note: Evaluated styles override the layer's default styles.
   *
   * @param f Callback function that receives feature info, returns style values
   * @param options.filters - Root property's keys that get only the matched property values.
   *
   * @example
   * ```typescript
   * // Color MVT features based on a category property
   * evaluator.evaluate(({ properties }) => {
   *   const category = properties?.["category"] as string;
   *
   *   const color = (() => {
   *     if (category === "A") return "#0000ff";
   *     if (category === "B") return "#00ff00";
   *     return "#ff0000";
   *   })();
   *
   *   return {
   *     color: new Color().setStyle(color),
   *   };
   * });
   *
   * // Filter and style text labels
   * evaluator.evaluate(({ properties }) => {
   *   const text = properties?.["name"] as string;
   *
   *   return {
   *     text,
   *     show: !!text,
   *   };
   * });
   * ```
   */
  evaluate(
    f: FeatureEvaluatorCallback,
    options?: {
      filters?: string[];
    },
  ) {
    // Every transition of one evaluation starts at the same moment.
    let now = 0;
    let entering = false;
    const evaluate = (info: FeatureInfo, batchIndex: number) => {
      const evaluated = f(info);
      this.applyEvaluatedValues(batchIndex, evaluated, now, entering);
    };
    const only = this.only;
    const evaluateAll = () => {
      // The writes of this pass give their features values.
      writeEvaluatedBatchValues(evaluateFeatures);
    };
    const evaluateFeatures = () => {
      now = performance.now();
      // The set enters on its next whole evaluation only.
      entering = !only && this.entering;
      if (!only) this.entering = false;
      // Without cached properties to read them from, every feature evaluates.
      const cached = only && this.cachedProperties(options?.filters);
      if (only && cached) {
        const meshGeomType = this.determineGeometryType(this.obj);
        for (const batchIndex of only) {
          evaluate(
            {
              layerId: this.layerId,
              batchId: this.batchIds[batchIndex],
              properties: cached.get(batchIndex),
              featureId: this.featureIds[batchIndex],
              meshGeomType,
            },
            batchIndex,
          );
        }
      } else if (options?.filters) {
        this.readFilteredFeatureProperties(options.filters, evaluate);
      } else {
        this.readFeatureProperties(evaluate);
      }
    };

    // Labels lay out once, after every value that shapes their layout is in.
    if (this.obj instanceof BatchedSdfTextMesh) {
      this.obj.deferLayout(evaluateAll);
    } else {
      evaluateAll();
    }
  }

  private applyEvaluatedValues(
    batchIndex: number,
    result: EvaluatedResult,
    now: number,
    entering: boolean,
  ) {
    const obj = this.obj;
    // Sprites and text take what they cannot blend through their setters.
    const spriteOrText =
      result.transition &&
      (obj instanceof InstancedSpriteMesh || obj instanceof BatchedSdfTextMesh)
        ? obj._transitionTarget()
        : undefined;
    const evaluated: Partial<EvaluatedValue> = spriteOrText
      ? this.applyTransitions(spriteOrText, batchIndex, result, now, entering)
      : result;

    // Sprites apply by batch index: a feature can own several instances
    // (MultiPoint, points derived from line/polygon vertices), so a
    // batch-id keyed lookup would style only one of them.
    if (obj instanceof InstancedSpriteMesh) {
      if (evaluated.color != null) {
        obj.setFeatureColorByBatchIndex(batchIndex, evaluated.color.raw);
      }
      if (evaluated.show != null) {
        obj.setFeatureShowByBatchIndex(batchIndex, evaluated.show);
      }
      if (evaluated.height != null) {
        obj.setFeatureHeightByBatchIndex(batchIndex, evaluated.height);
      }
      if (evaluated.size != null) {
        obj.setFeatureSizeByBatchIndex(batchIndex, evaluated.size);
      }
      if (evaluated.opacity != null) {
        obj.setFeatureOpacityByBatchIndex(batchIndex, evaluated.opacity);
      }
      if (evaluated.declutterPriority != null) {
        obj.setFeatureDeclutterPriorityByBatchIndex(
          batchIndex,
          evaluated.declutterPriority,
        );
      }
      if (evaluated.facing != null) {
        obj.setFeatureFacingByBatchIndex(batchIndex, evaluated.facing);
      }
      if (evaluated.rotateWithCamera != null) {
        obj.setFeatureRotateWithCameraByBatchIndex(
          batchIndex,
          evaluated.rotateWithCamera,
        );
      }
      if (evaluated.rotation != null) {
        obj.setFeatureRotationByBatchIndex(batchIndex, evaluated.rotation);
      }
      if (evaluated.anchor != null) {
        obj.setFeatureAnchorByBatchIndex(batchIndex, evaluated.anchor);
      }
      if (evaluated.offset != null) {
        obj.setFeatureOffsetByBatchIndex(
          batchIndex,
          evaluated.offset.x,
          evaluated.offset.y,
        );
      }
      if (evaluated.emissive != null) {
        obj.setFeatureEmissiveByBatchIndex(batchIndex, evaluated.emissive.raw);
      }
      if (evaluated.emissiveIntensity != null) {
        obj.setFeatureEmissiveIntensityByBatchIndex(
          batchIndex,
          evaluated.emissiveIntensity,
        );
      }
      if ("image" in evaluated) {
        // Async by nature (the image may need fetching); the atlas dedupes
        // loads by URL so evaluating many features costs one fetch per image.
        // A nullish url clears the override back to the material default.
        void obj.setFeatureImageByBatchIndex(batchIndex, evaluated.image);
      }
      if ("icon" in evaluated) {
        void obj.setFeatureIconByBatchIndex(batchIndex, evaluated.icon);
      }
      if (
        evaluated.outlineColor != null ||
        evaluated.outlineOpacity != null ||
        evaluated.outlineWidth != null ||
        evaluated.outlineBlur != null
      ) {
        obj.setFeatureOutlineByBatchIndex(batchIndex, {
          color: evaluated.outlineColor?.toHex(),
          opacity: evaluated.outlineOpacity ?? undefined,
          width: evaluated.outlineWidth ?? undefined,
          blur: evaluated.outlineBlur ?? undefined,
        });
      }
      return;
    }

    if (obj instanceof InstancedMesh) {
      if (evaluated.color != null) {
        obj.setFeatureColorByBatchIndex(batchIndex, evaluated.color.raw);
      }
      if (evaluated.show != null) {
        obj.setFeatureShowByBatchIndex(batchIndex, evaluated.show);
      }
      if (evaluated.height != null) {
        obj.setFeatureHeightByBatchIndex(batchIndex, evaluated.height);
      }
      // Before `text`: glyph pieces, spacing and placement are baked into the
      // layout, so a newly-texted label is laid out with them already set.
      // A label with text re-lays out once, at the end of `evaluate`.
      if (evaluated.spreadGlyphs != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureSpreadGlyphsByBatchIndex(
          batchIndex,
          evaluated.spreadGlyphs,
        );
      }
      if (
        evaluated.letterSpacing != null &&
        obj instanceof BatchedSdfTextMesh
      ) {
        obj.setFeatureLetterSpacingByBatchIndex(
          batchIndex,
          evaluated.letterSpacing,
        );
      }
      if (evaluated.anchor != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureAnchorByBatchIndex(batchIndex, evaluated.anchor);
      }
      if (
        evaluated.variableAnchors != null &&
        obj instanceof BatchedSdfTextMesh
      ) {
        obj.setFeatureVariableAnchorsByBatchIndex(
          batchIndex,
          evaluated.variableAnchors,
        );
      }
      if (evaluated.textAlign != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureTextAlignByBatchIndex(batchIndex, evaluated.textAlign);
      }
      if (evaluated.offset != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureOffsetByBatchIndex(
          batchIndex,
          evaluated.offset.x,
          evaluated.offset.y,
        );
      }
      if (evaluated.text != null && obj instanceof BatchedSdfTextMesh) {
        obj.setTextByBatchIndex(batchIndex, evaluated.text);
      }
      if (evaluated.size != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureSizeByBatchIndex(batchIndex, evaluated.size);
      }
      if (evaluated.opacity != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureOpacityByBatchIndex(batchIndex, evaluated.opacity);
      }
      if (evaluated.facing != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureFacingByBatchIndex(batchIndex, evaluated.facing);
      }
      if (
        evaluated.rotateWithCamera != null &&
        obj instanceof BatchedSdfTextMesh
      ) {
        obj.setFeatureRotateWithCameraByBatchIndex(
          batchIndex,
          evaluated.rotateWithCamera,
        );
      }
      if (evaluated.rotation != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureRotationByBatchIndex(batchIndex, evaluated.rotation);
      }
      if (
        evaluated.declutterPriority != null &&
        obj instanceof BatchedSdfTextMesh
      ) {
        obj.setFeatureDeclutterPriorityByBatchIndex(
          batchIndex,
          evaluated.declutterPriority,
        );
      }
      if (
        obj instanceof BatchedSdfTextMesh &&
        (evaluated.outlineColor != null ||
          evaluated.outlineOpacity != null ||
          evaluated.outlineWidth != null ||
          evaluated.outlineBlur != null)
      ) {
        obj.setFeatureOutlineByBatchIndex(batchIndex, {
          color: evaluated.outlineColor?.toHex(),
          opacity: evaluated.outlineOpacity ?? undefined,
          width: evaluated.outlineWidth ?? undefined,
          blur: evaluated.outlineBlur ?? undefined,
        });
      }
      if (evaluated.emissive != null && obj instanceof BatchedSdfTextMesh) {
        obj.setFeatureEmissiveByBatchIndex(batchIndex, evaluated.emissive.raw);
      }
      if (
        evaluated.emissiveIntensity != null &&
        obj instanceof BatchedSdfTextMesh
      ) {
        obj.setFeatureEmissiveIntensityByBatchIndex(
          batchIndex,
          evaluated.emissiveIntensity,
        );
      }
      return;
    }

    if (obj instanceof BatchedFeatureMesh) {
      obj._initBatchDataTexture();
      this.apply(
        obj,
        undefined,
        batchIndex,
        result.transition
          ? this.applyTransitions(obj, batchIndex, result, now, entering)
          : result,
      );
      return;
    }

    if (obj instanceof ModelMesh) {
      obj.traverse((m) => {
        if (!(m instanceof Mesh)) return;
        obj._initBatchDataTexture(m);
        const target = result.transition && obj._transitionTarget(m);
        this.apply(
          m,
          obj,
          batchIndex,
          target
            ? this.applyTransitions(target, batchIndex, result, now, entering)
            : result,
        );
      });
    }
  }

  /**
   * Starts the transitions of a result and returns the values left to apply
   * at once.
   */
  private applyTransitions(
    target: BatchTransitionTarget,
    batchIndex: number,
    evaluated: EvaluatedResult,
    now: number,
    entering: boolean,
  ): Partial<EvaluatedValue> {
    const { material } = target;
    const shown = target._isShown
      ? target._isShown(batchIndex)
      : isBatchShown(material, batchIndex, now);
    // A mesh that keeps visibility itself shows no show transition.
    const show =
      evaluated.show ??
      (target._isShown
        ? shown
        : (readBatchShowOpacity(material, batchIndex)?.show ?? 1) > 0);
    // A feature that is hidden and stays hidden takes its values at once, so
    // it shows no leftover transition when it is shown again.
    if (!show && !shown) return evaluated;

    const { transition } = evaluated;
    const rest: Partial<EvaluatedValue> = { ...evaluated };
    // Read before the first key writes: a feature receiving its first values
    // enters for every key of the result. A hidden feature that is shown
    // enters too.
    batchStart.entering =
      entering || !shown || !hasBatchReceived(material, batchIndex);
    // A feature without an emissive of its own draws the material's, which
    // the texture does not hold.
    const ownEmissive = hasOwnBatchEmissive(material, batchIndex);
    batchStart.hidden = !show;

    for (const property of ["color", "emissive"] as const) {
      const value = evaluated[property];
      const t = transition?.[property];
      // A key the mesh cannot blend applies at once.
      if (value == null || !t || !canBlendBatchTransition(material, property))
        continue;
      rest[property] = undefined;
      let from = t.from?.raw.toArray(scratchFrom);
      let enter = t.enter?.raw.toArray(scratchEnter);
      // It moves from the material's emissive: as its `enter` default when
      // it enters, otherwise as `from`, whatever `enter` the timing gives.
      if (property === "emissive" && !ownEmissive) {
        if (batchStart.entering) {
          enter ??= this.layerEmissive(target, evaluated, scratchEnter);
        } else {
          from ??= this.layerEmissive(target, evaluated, scratchFrom);
        }
      }
      this.beginTransition(
        target,
        batchIndex,
        property,
        value.raw.toArray(scratchTo),
        t,
        now,
        from,
        enter,
      );
    }
    for (const [property, key] of SCALAR_TRANSITIONS) {
      const value = evaluated[property];
      const t = transition?.[property];
      if (value == null || !t || !canBlendBatchTransition(material, key))
        continue;
      rest[property] = undefined;
      scratchTo[0] = value;
      if (t.from != null) scratchFrom[0] = t.from;
      if (t.enter != null) scratchEnter[0] = t.enter;
      let from = t.from == null ? undefined : scratchFrom;
      if (
        key === "emissiveIntensity" &&
        !ownEmissive &&
        !batchStart.entering &&
        !from
      ) {
        // It moves from the material's emissive, whatever `enter` the timing
        // gives.
        target._layerTransitionValue(key, scratchFrom);
        from = scratchFrom;
      }
      this.beginTransition(
        target,
        batchIndex,
        key,
        scratchTo,
        t,
        now,
        from,
        t.enter == null ? undefined : scratchEnter,
      );
    }

    const showTiming = evaluated.show != null ? transition?.show : undefined;
    if (
      evaluated.show != null &&
      showTiming &&
      canBlendBatchTransition(material, "show")
    ) {
      rest.show = undefined;
      scratchTo[0] = +evaluated.show;
      if (showTiming.from != null) scratchFrom[0] = +showTiming.from;
      if (showTiming.enter != null) scratchEnter[0] = +showTiming.enter;
      this.beginTransition(
        target,
        batchIndex,
        "show",
        scratchTo,
        showTiming,
        now,
        showTiming.from == null ? undefined : scratchFrom,
        showTiming.enter == null ? undefined : scratchEnter,
      );
    }
    return rest;
  }

  /**
   * The emissive color a feature without one of its own is drawn with, into
   * `out`: the layer's, times the layer's intensity when the result gives no
   * intensity, since its emissive then folds with intensity 1.
   */
  private layerEmissive(
    target: BatchTransitionTarget,
    evaluated: EvaluatedResult,
    out: number[],
  ): number[] {
    target._layerTransitionValue("emissive", out);
    if (evaluated.emissiveIntensity == null) {
      target._layerTransitionValue("emissiveIntensity", layerValue);
      for (let i = 0; i < 3; i++) out[i] *= layerValue[0];
    }
    return out;
  }

  /**
   * Starts one key's transition with the timing `t`. `enter` defaults to the
   * value the layer draws the feature with; `restart` to whether `from` is
   * given.
   */
  private beginTransition(
    target: BatchTransitionTarget,
    batchIndex: number,
    key: BatchTransitionKey,
    to: BatchTransitionValue,
    t: Transition,
    now: number,
    from: BatchTransitionValue | undefined,
    enter: number[] | undefined,
    restart = from !== undefined,
  ) {
    batchStart.from = from;
    batchStart.restart = restart;
    if (enter) batchStart.enter = enter;
    else {
      target._layerTransitionValue(key, layerValue);
      batchStart.enter = layerValue;
    }
    batchTiming.start = now + (t.delay ?? 0);
    batchTiming.duration = t.duration;
    batchTiming.easing = t.easing ?? "linear";
    target._updateBatchTransition(
      batchIndex,
      key,
      to,
      batchStart,
      batchTiming,
      now,
    );
  }

  /** The properties a read of `filters` cached, if any. */
  private cachedProperties(filters: string[] | undefined) {
    if (!filters) return this.cachedBatchedProperties;
    return this.filterCacheKey === filters.join("|")
      ? this.cachedFilteredProperties
      : undefined;
  }

  /**
   * The batch indices of the features with these batch ids.
   * @internal Used by Layer
   */
  _batchIndicesOf(batchIds: ReadonlySet<number>): number[] {
    let byBatchId = this.indicesByBatchId;
    if (!byBatchId) {
      byBatchId = new Map();
      for (let i = 0; i < this.batchIds.length; i++) {
        const batchId = this.batchIds[i];
        if (batchId === undefined) continue;
        const indices = byBatchId.get(batchId);
        if (indices) indices.push(i);
        else byBatchId.set(batchId, [i]);
      }
      this.indicesByBatchId = byBatchId;
    }
    const indices: number[] = [];
    for (const batchId of batchIds) {
      const found = byBatchId.get(batchId);
      if (found) indices.push(...found);
    }
    return indices.sort((a, b) => a - b);
  }

  /**
   * Makes the features enter on the next evaluation of the whole set.
   * @internal Used when the feature set is shown again
   */
  _markEntering() {
    this.entering = true;
  }

  /**
   * Limits `evaluate()` to these batch indices, or lifts the limit.
   * @internal Used by Layer
   */
  _restrictTo(batchIndices: readonly number[] | undefined) {
    this.only = batchIndices;
  }

  /**
   * Tells `callback` when the transitions of this feature set start running
   * and when they end.
   * @internal Used by Layer
   */
  _onTransitionChange(callback: (running: boolean) => void) {
    if (
      this.obj instanceof BatchedFeatureMesh ||
      this.obj instanceof ModelMesh ||
      this.obj instanceof InstancedSpriteMesh ||
      this.obj instanceof BatchedSdfTextMesh
    ) {
      this.obj._onTransitionChange = callback;
    }
  }

  private apply(
    m: Mesh | BatchedFeatureMesh,
    parent: ModelMesh | undefined,
    batchIndex: number,
    evaluated: Partial<EvaluatedValue>,
  ) {
    if (parent instanceof ModelMesh && !parent._hasFeatures(m)) return;

    // Feature IDs per vertex (`_batchid`) or per texel.
    const batched =
      "geometry" in m &&
      (!!m.geometry.getAttribute("_batchid") ||
        hasFeatureIdTexture(m.material as Material));

    // Non-batched feature mesh path (a mesh without feature IDs, e.g. a plain
    // glTF model layer — GeoJSON polygons/polylines are batched). Only the
    // attributes below are applicable here; emissive/emissiveIntensity need
    // the batch texture.
    const featureMesh = (() => {
      if (batched) return;
      if (parent) return isFeatureMesh(parent) ? parent : undefined;
      return isFeatureMesh(m) ? m : undefined;
    })();

    if (featureMesh) {
      if (evaluated.color != null) {
        featureMesh._setFeatureColor(
          evaluated.color.raw,
          m.material as ModelMaterial,
        );
      }
      if (evaluated.show != null) {
        featureMesh._setFeatureShow(evaluated.show);
      }
      if (evaluated.height != null) {
        featureMesh._setFeatureHeight(evaluated.height);
      }
      if (evaluated.opacity != null) {
        featureMesh._setFeatureOpacity(evaluated.opacity);
      }
      return;
    }

    // Batched mesh path
    if (!batched) return;

    const mesh =
      parent instanceof ModelMesh
        ? parent
        : m instanceof BatchedFeatureMesh
          ? m
          : undefined;
    if (!mesh) return;

    const updateBatchAttribute = (
      attribute: ModelBatchedAttributeName | BatchedAttributeName,
      value: number | number[] | boolean,
    ) => {
      if (mesh instanceof ModelMesh) {
        mesh._updateBatchAttribute(
          m as Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
          batchIndex,
          attribute as ModelBatchedAttributeName,
          value,
        );
      } else {
        mesh._updateBatchAttribute(
          batchIndex,
          attribute as BatchedAttributeName,
          value,
        );
      }
    };

    if (evaluated.color != null) {
      updateBatchAttribute("color", evaluated.color.toArray());
    }
    if (evaluated.show != null) {
      updateBatchAttribute("show", evaluated.show);
    }
    if (evaluated.height != null) {
      updateBatchAttribute("height", evaluated.height);
    }
    if (evaluated.extrudedHeight != null) {
      updateBatchAttribute("extrudedHeight", evaluated.extrudedHeight);
    }
    if (evaluated.width != null) {
      updateBatchAttribute("lineWidth", evaluated.width);
    }
    if (evaluated.blur != null) {
      updateBatchAttribute("lineBlur", evaluated.blur);
    }
    if (
      mesh instanceof PolylineMesh &&
      (evaluated.dashArray != null || evaluated.cap != null)
    ) {
      mesh._setFeatureLineDash(
        batchIndex,
        evaluated.dashArray ?? undefined,
        evaluated.cap ?? undefined,
      );
    }
    if (evaluated.opacity != null) {
      updateBatchAttribute("opacity", evaluated.opacity);
    }
    if (evaluated.emissive != null) {
      updateBatchAttribute("emissive", evaluated.emissive.toArray());
    }
    if (evaluated.emissiveIntensity != null) {
      updateBatchAttribute("emissiveIntensity", evaluated.emissiveIntensity);
    }
    // A heatmap kernel's radius takes the `size` slot.
    // A negative radius follows the material's.
    if (evaluated.radius != null && mesh instanceof HeatmapMesh) {
      updateBatchAttribute(
        "size",
        evaluated.radius < 0 ? -1 : evaluated.radius,
      );
    }
    if (evaluated.weight != null && mesh instanceof HeatmapMesh) {
      updateBatchAttribute("weight", Math.max(evaluated.weight, 0));
    }

    // size is handled by InstancedSpriteMesh / BatchedSdfTextMesh paths above
  }
}
