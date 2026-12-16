/**
 * Converts MapLibre Style paint properties to Navara EvaluatedValue.
 */

import { Color as MapLibreColorParser } from "@maplibre/maplibre-gl-style-spec";
import {
  Color,
  type Anchor,
  type GeometryType,
  type LineCap,
  type TextAlign,
  type VariableAnchor,
} from "@navaramap/three";

import type { StyleEngine } from "../engine/StyleEngine";
import {
  isMapLibreColor,
  type EvaluationContext,
  type PropertySpec,
  type StyleLayer,
  type ParsedStyle,
  type SymbolLayer,
  type ValueExpression,
} from "../engine/types";
import {
  expressionUsesFeatureData,
  expressionUsesState,
  expressionUsesZoom,
} from "../utils/expressionHelpers";

import {
  fromRadialOffset,
  isAnchor,
  resolveVariableAnchors,
} from "./textAnchor";

type EvaluatedResult = {
  color?: Color;
  opacity?: number;
  width?: number;
  /** Pixels, like MapLibre's `line-blur`. */
  blur?: number;
  cap?: LineCap;
  size?: number;
  letterSpacing?: number;
  height?: number;
  extrudedHeight?: number;
  show?: boolean;
  text?: string;
  image?: string;
  /** Name of an icon in the billboard's `sprite`, used in place of `image`. */
  icon?: string;
  /** Degrees clockwise, like MapLibre's `text-rotate` / `icon-rotate`. */
  rotation?: number;
  declutterPriority?: number;
  anchor?: Anchor;
  /** x right, y down: ems for text, pixels for icons. */
  offset?: { x: number; y: number };
  variableAnchors?: VariableAnchor[];
  textAlign?: TextAlign;
  outlineColor?: Color;
  outlineOpacity?: number;
  /** 1/64 em for text, screen pixels for icons; `outlineBlur` too. */
  outlineWidth?: number;
  outlineBlur?: number;
  /** `heatmap-radius`, screen pixels. */
  radius?: number;
  /** `heatmap-weight`. */
  weight?: number;
};

/**
 * A MapLibre `line-cap` value as Navara's cap, which has the same names. A
 * value that is not a cap is butt, the spec default.
 */
function toLineCap(value: unknown): LineCap {
  return value === "round" || value === "square" ? value : "butt";
}

/**
 * How a line layer applies its `line-cap`: a constant is the layer material's
 * cap (toLayerDescription), and an expression is evaluated per feature
 * (createLayoutEvaluators). Undefined when the style does not set it, which
 * leaves the material's default, butt.
 */
export function lineCapOf(
  styleLayer: StyleLayer,
): { constant: LineCap } | { expression: ValueExpression } | undefined {
  const value = styleLayer.layout?.["line-cap"];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return { constant: toLineCap(value) };
  return { expression: value as ValueExpression };
}

/** Navara's outline unit: pixels of text drawn 64 pixels tall. */
const OUTLINE_UNITS_PER_EM = 64;

/**
 * MapLibre fades a halo over `±1.19 × text-halo-blur` around its edge
 * (`symbol_sdf.fragment.glsl`); Navara's `outlineBlur` is the whole fade.
 */
const HALO_BLUR_TO_FADE = 2 * 1.19;

/**
 * Convert MapLibre color value to Navara Color and extract alpha.
 *
 * Returns object { color, alpha } where:
 * - For MapLibreColor objects: alpha is extracted from the `a` field (or defaults to 1.0)
 * - For CSS color strings: alpha is parsed using MapLibre's Color.parse (supports rgba/hsla/#RRGGBBAA)
 */
export function toNavaraColor(
  value: unknown,
): { color: Color; alpha: number } | undefined {
  try {
    if (typeof value === "string") {
      // CSS color string - use MapLibre's parser to extract both color and alpha
      const maplibreColor = MapLibreColorParser.parse(value);
      if (!maplibreColor) {
        return undefined;
      }
      const color = new Color().setRGB(
        maplibreColor.r,
        maplibreColor.g,
        maplibreColor.b,
      );
      const alpha = maplibreColor.a ?? 1.0;
      return { color, alpha };
    }
    if (isMapLibreColor(value)) {
      // MapLibre Color object with r, g, b, a values (0-1 range)
      const color = new Color().setRGB(value.r, value.g, value.b);
      const alpha = value.a ?? 1.0;
      return { color, alpha };
    }
  } catch {
    // Ignore invalid color values.
  }
  return undefined;
}

/**
 * Apply color and opacity to result object.
 * Combines color alpha with separate opacity value.
 */
function applyColorAndOpacity(
  result: EvaluatedResult,
  colorValue: unknown,
  opacityValue: unknown,
): void {
  const colorResult = toNavaraColor(colorValue);
  if (colorResult) {
    result.color = colorResult.color;
  }

  const colorAlpha = colorResult?.alpha ?? 1.0;
  const opacity =
    typeof opacityValue === "number" && Number.isFinite(opacityValue)
      ? opacityValue
      : undefined;

  if (opacity !== undefined || colorResult) {
    // Clamp final opacity to [0, 1] to prevent rendering artifacts
    const finalOpacity =
      opacity !== undefined ? colorAlpha * opacity : colorAlpha;
    result.opacity = Math.max(0, Math.min(1, finalOpacity));
  }
}

/**
 * Memoize an evaluator by zoom when its expression reads no feature data, so
 * a re-evaluation pass (every feature at one camera zoom) evaluates it once
 * instead of once per feature. Data-driven expressions are returned as is.
 */
function cacheByZoom<T>(
  expr: unknown,
  evalFn: (ctx: EvaluationContext) => T,
): (ctx: EvaluationContext) => T {
  return expressionUsesFeatureData(expr) ? evalFn : memoByZoom(evalFn);
}

/** `evalFn`, evaluated once per zoom: for values that read no feature data. */
export function memoByZoom<T>(
  evalFn: (ctx: EvaluationContext) => T,
): (ctx: EvaluationContext) => T {
  let cachedZoom: number | undefined;
  let cachedValue: T;
  return (ctx) => {
    if (ctx.zoom !== cachedZoom || cachedZoom === undefined) {
      cachedValue = evalFn(ctx);
      cachedZoom = ctx.zoom;
    }
    return cachedValue;
  };
}

/**
 * Create evaluator functions for a style layer's paint properties.
 *
 * @param styleLayer - MapLibre layer definition
 * @param engine - Style engine for creating expression evaluators
 * @param featureGeometryType - MapLibre/GeoJSON feature geometry type (e.g., "Polygon", "LineString", "Point") for expression evaluation
 * @returns Object with evaluator functions for each paint property
 */
export function createPaintEvaluators(
  styleLayer: StyleLayer,
  engine: StyleEngine,
  featureGeometryType?: string,
) {
  const evaluators: Record<string, (ctx: EvaluationContext) => unknown> = {};

  if (!styleLayer.paint) {
    return evaluators;
  }

  // Create evaluator for each paint property
  for (const [key, value] of Object.entries(styleLayer.paint)) {
    // A layer-level ramp over `["line-progress"]`, not a per-feature value
    // (see lineGradient.ts).
    if (key === "line-gradient") continue;
    // A layer-level ramp over `["heatmap-density"]` (createHeatmapLayer).
    if (key === "heatmap-color") continue;
    // The timing of a property's changes (MapLibreStylePlugin.setPaintProperty).
    if (key.endsWith("-transition")) continue;

    const spec = engine.getPaintSpec(styleLayer.type, key);
    if (!spec) {
      console.warn(`Unknown paint property for ${styleLayer.type}: ${key}`);
      continue;
    }

    // If value is undefined, use default from spec
    const expr = value ?? spec.default;

    try {
      evaluators[key] = cacheByZoom(
        expr,
        engine.createValueFn(expr, spec, featureGeometryType),
      );
    } catch (err) {
      console.error(`Failed to create evaluator for ${key}:`, err);
      // Fallback to spec.default to preserve MapLibre Style Spec behavior
      evaluators[key] = () => spec.default;
    }
  }

  return evaluators;
}

/**
 * Create evaluator functions for a symbol or line layer's layout properties.
 *
 * Uses the style engine's getLayoutSpec() to retrieve official MapLibre Style Spec
 * defaults and types, preventing drift from hardcoded values.
 *
 * Generates evaluators for important symbol layout properties even when omitted from the style,
 * using spec defaults. This prevents downstream code from needing hardcoded fallbacks.
 *
 * @param styleLayer - MapLibre symbol layer definition
 * @param engine - Style engine for creating expression evaluators
 * @param featureGeometryType - MapLibre/GeoJSON feature geometry type (e.g., "Point") for expression evaluation
 * @returns Object with evaluator functions for each layout property (pre-wrapped with error handling)
 */
export function createLayoutEvaluators(
  styleLayer: StyleLayer,
  engine: StyleEngine,
  featureGeometryType?: string,
) {
  const evaluators: Record<string, (ctx: EvaluationContext) => unknown> = {};

  if (styleLayer.type !== "symbol" && styleLayer.type !== "line") {
    return evaluators;
  }

  // Helper to create and wrap an evaluator with try/catch (once, not per-feature)
  const createWrappedEvaluator = (
    key: string,
    expr: ValueExpression,
    spec: PropertySpec,
  ): ((ctx: EvaluationContext) => unknown) => {
    try {
      const evalFn = engine.createValueFn(expr, spec, featureGeometryType);
      // Wrap with try/catch to handle per-feature evaluation errors
      return cacheByZoom(expr, (ctx: EvaluationContext) => {
        try {
          return evalFn(ctx);
        } catch (_err) {
          // Return undefined on evaluation error (e.g., property missing, type mismatch)
          return undefined;
        }
      });
    } catch (err) {
      console.error(`Failed to create layout evaluator for ${key}:`, err);
      // Return evaluator that always returns spec.default
      return () => spec.default;
    }
  };

  if (styleLayer.type === "line") {
    const lineCap = lineCapOf(styleLayer);
    const spec = engine.getLayoutSpec("line", "line-cap");
    if (spec && lineCap && "expression" in lineCap) {
      evaluators["line-cap"] = createWrappedEvaluator(
        "line-cap",
        lineCap.expression,
        spec,
      );
    }
    return evaluators;
  }

  // Curated list of symbol layout properties we support
  // These get evaluators even if not specified in style (using spec.default)
  const supportedProperties = [
    "text-field",
    "text-size",
    "text-letter-spacing",
    "text-rotate",
    "text-transform",
    "text-anchor",
    "text-offset",
    "text-justify",
    "icon-image",
    "icon-size",
    "icon-rotate",
    "icon-anchor",
    "icon-offset",
    "symbol-sort-key",
  ];

  for (const key of supportedProperties) {
    const spec = engine.getLayoutSpec(styleLayer.type, key);
    if (!spec) {
      // Property not defined in spec for this layer type - skip
      continue;
    }

    // Get value from style, or use spec default if omitted
    const styleValue = styleLayer.layout?.[key];
    const expr = styleValue ?? spec.default;

    // For optional properties (e.g., icon-image), spec.default can be undefined
    // Skip compilation and return a constant evaluator to avoid logging spurious errors
    if (expr === undefined || expr === null) {
      evaluators[key] = () => spec.default;
      continue;
    }

    evaluators[key] = createWrappedEvaluator(
      key,
      expr as ValueExpression,
      spec,
    );
  }

  // Handle any additional layout properties specified in style but not in our curated list
  if (styleLayer.layout) {
    for (const [key, value] of Object.entries(styleLayer.layout)) {
      if (evaluators[key]) {
        continue; // Already processed
      }

      const spec = engine.getLayoutSpec(styleLayer.type, key);
      if (!spec) {
        console.warn(`Unknown layout property for ${styleLayer.type}: ${key}`);
        continue;
      }

      const expr = value ?? spec.default;

      // For optional properties, spec.default can be undefined
      // Skip compilation and return a constant evaluator to avoid logging spurious errors
      if (expr === undefined || expr === null) {
        evaluators[key] = () => spec.default;
        continue;
      }

      evaluators[key] = createWrappedEvaluator(
        key,
        expr as ValueExpression,
        spec,
      );
    }
  }

  return evaluators;
}

/**
 * Process fill layer properties.
 */
function processFillLayer(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
): void {
  applyColorAndOpacity(
    result,
    paintValues["fill-color"],
    paintValues["fill-opacity"],
  );
}

/**
 * Process fill-extrusion layer properties.
 *
 * MapLibre places the bottom cap at `max(0, fill-extrusion-base)` and the top
 * cap at `max(0, fill-extrusion-height)`, both in meters above ground
 * (fill_extrusion.vertex.glsl).
 *
 * The plugin applies these through the FeatureEvaluator, whose per-feature
 * values are both absolute: the bottom cap sits at `height` and the top cap at
 * `extrudedHeight` (polygonBaseEnhancer/shader.ts). This differs from the
 * polygon material, where the top sits at `height + extrudedHeight`.
 */
function processFillExtrusionLayer(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
): void {
  applyColorAndOpacity(
    result,
    paintValues["fill-extrusion-color"],
    paintValues["fill-extrusion-opacity"],
  );

  const base = paintValues["fill-extrusion-base"];
  const top = paintValues["fill-extrusion-height"];

  // Always set both: an omitted per-feature value falls back to 0, not to
  // the other cap.
  result.height = toExtrusionCap(base);
  result.extrudedHeight = toExtrusionCap(top);
}

/** MapLibre's default of 0 for a missing value, clamped to ground level. */
function toExtrusionCap(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : 0;
}

/**
 * Process line layer properties.
 */
function processLineLayer(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
  layoutValues: Record<string, unknown> | undefined,
  styleLayer: StyleLayer,
): void {
  applyColorAndOpacity(
    result,
    paintValues["line-color"],
    paintValues["line-opacity"],
  );

  // Handle line width
  const lineWidth = paintValues["line-width"];
  if (typeof lineWidth === "number" && Number.isFinite(lineWidth)) {
    result.width = lineWidth;
  }

  const lineBlur = paintValues["line-blur"];
  if (
    typeof lineBlur === "number" &&
    Number.isFinite(lineBlur) &&
    (lineBlur !== 0 || lineValueCanChange(styleLayer, "line-blur"))
  ) {
    result.blur = lineBlur;
  }

  // Evaluated only for an expression (lineCapOf). A feature left unwritten
  // draws a butt cap: the material's, which such a layer leaves unset, or the
  // solid row once another feature has written its own.
  if (layoutValues && "line-cap" in layoutValues) {
    const lineCap = toLineCap(layoutValues["line-cap"]);
    if (lineCap !== "butt" || lineValueCanChange(styleLayer, "line-cap")) {
      result.cap = lineCap;
    }
  }
}

const LINE_VALUE_SECTIONS = {
  "line-blur": "paint",
  "line-cap": "layout",
} as const;

type LineValueKey = keyof typeof LINE_VALUE_SECTIONS;

const lineValuesCanChangeByLayer = new WeakMap<
  StyleLayer,
  Record<LineValueKey, boolean>
>();

/**
 * Mark the layer's `line-blur` and `line-cap` as able to change, for a layer
 * whose values are changed at runtime: a feature then gets its value written
 * even when it is the material's.
 */
export function markLineValuesChangeable(styleLayer: StyleLayer): void {
  lineValuesCanChangeByLayer.set(styleLayer, {
    "line-blur": true,
    "line-cap": true,
  });
}

/**
 * Whether the layer's `line-blur` or `line-cap` can change for the same
 * feature over time, with zoom or global or feature state. A feature keeps
 * the last value written for it, so only such a layer has to write the
 * material's value (a blur of 0, a butt cap); any other feature at that value
 * is left unwritten and draws the material's, without a per-feature slot or
 * shader variant.
 */
function lineValueCanChange(
  styleLayer: StyleLayer,
  key: LineValueKey,
): boolean {
  let canChange = lineValuesCanChangeByLayer.get(styleLayer);
  if (canChange === undefined) {
    const exprCanChange = (k: LineValueKey) => {
      const section = styleLayer[LINE_VALUE_SECTIONS[k]] as
        Record<string, unknown> | undefined;
      const expr = section?.[k];
      return expressionUsesZoom(expr) || expressionUsesState(expr);
    };
    canChange = {
      "line-blur": exprCanChange("line-blur"),
      "line-cap": exprCanChange("line-cap"),
    };
    lineValuesCanChangeByLayer.set(styleLayer, canChange);
  }
  return canChange[key];
}

/**
 * Process circle layer properties.
 */
function processCircleLayer(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
): void {
  applyColorAndOpacity(
    result,
    paintValues["circle-color"],
    paintValues["circle-opacity"],
  );

  // `circle-radius` is a radius; a point's `size` is its full width.
  const circleRadius = paintValues["circle-radius"];
  if (typeof circleRadius === "number" && Number.isFinite(circleRadius)) {
    result.size = circleRadius * 2;
  }
}

/**
 * Process heatmap layer properties: the per-feature kernel radius and weight.
 * `heatmap-intensity`, `heatmap-color` and `heatmap-opacity` are layer-level
 * (createHeatmapLayer).
 */
function processHeatmapLayer(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
): void {
  const radius = paintValues["heatmap-radius"];
  if (typeof radius === "number" && Number.isFinite(radius)) {
    result.radius = radius;
  }
  const weight = paintValues["heatmap-weight"];
  if (typeof weight === "number" && Number.isFinite(weight)) {
    result.weight = weight;
  }
}

/**
 * Extract string value from MapLibre's ResolvedImage type.
 * JsStyleEngine returns ResolvedImage objects, RustStyleEngine returns strings directly.
 */
function extractImageName(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  // MapLibre ResolvedImage has a 'name' property
  if (value && typeof value === "object" && "name" in value) {
    const name = (value as { name: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

/**
 * Extract string value from MapLibre's Formatted type.
 * JsStyleEngine returns Formatted objects, RustStyleEngine returns strings directly.
 */
function extractFormattedText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  // MapLibre Formatted has a toString() method
  if (value && typeof value === "object" && "toString" in value) {
    const toString = (value as { toString: unknown }).toString;
    if (typeof toString === "function") {
      return toString.call(value);
    }
  }
  return undefined;
}

/**
 * Apply MapLibre `text-transform` (`toLocale*Case`, as MapLibre does).
 */
function applyTextTransform(text: string, transform: unknown): string {
  if (transform === "uppercase") return text.toLocaleUpperCase();
  if (transform === "lowercase") return text.toLocaleLowerCase();
  return text;
}

/**
 * Apply `icon-color` and `icon-opacity`. MapLibre fades only an SDF icon's
 * fill with `icon-color`'s alpha; plain icons and the halo ignore it. The
 * plugin cannot tell SDF icons apart (the engine loads the sprite), and
 * `opacity` fades the whole icon, halo included, so the alpha is dropped:
 * `opacity` is `icon-opacity` alone.
 */
function applyIconColorAndOpacity(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
): void {
  const color = toNavaraColor(paintValues["icon-color"]);
  if (color) result.color = color.color;
  const opacity = paintValues["icon-opacity"];
  if (typeof opacity === "number" && Number.isFinite(opacity)) {
    result.opacity = Math.max(0, Math.min(1, opacity));
  }
}

/**
 * Apply `icon-halo-*`, drawn by the engine around SDF icons only, as in
 * MapLibre. Width and blur are screen pixels in both. An unset halo color is
 * transparent.
 *
 * As for text, MapLibre skips the halo, blur included, when
 * `icon-halo-width` reads no feature data and is 0; a data-driven width of 0
 * still draws the blurred edge.
 */
function applyIconHalo(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
  haloWidthExpr: unknown,
): void {
  const color = paintValues["icon-halo-color"];
  const width = paintValues["icon-halo-width"];
  const blur = paintValues["icon-halo-blur"];
  if (color === undefined && width === undefined && blur === undefined) return;

  const halo = color === undefined ? undefined : toNavaraColor(color);
  if (halo) result.outlineColor = halo.color;
  result.outlineOpacity = halo?.alpha ?? 0;
  const toPixels = (px: unknown) =>
    typeof px === "number" && Number.isFinite(px) ? Math.max(0, px) : 0;
  result.outlineWidth = toPixels(width);
  result.outlineBlur =
    result.outlineWidth === 0 && !expressionUsesFeatureData(haloWidthExpr)
      ? 0
      : toPixels(blur);
}

/**
 * Apply `text-halo-*`. MapLibre draws a halo in pixels of the text laid out
 * at its `text-size` (its shader divides them by the font scale), so they
 * convert to ems of that size. An unset halo color is transparent.
 *
 * MapLibre skips the halo, blur included, when `text-halo-width` reads no
 * feature data and is 0 (`draw_symbol.ts`: `constantOr(1) !== 0`); a
 * data-driven width of 0 still draws the blurred edge.
 */
function applyTextHalo(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
  haloWidthExpr: unknown,
  textSize: number,
): void {
  const color = paintValues["text-halo-color"];
  const width = paintValues["text-halo-width"];
  const blur = paintValues["text-halo-blur"];
  if (color === undefined && width === undefined && blur === undefined) return;

  const halo = color === undefined ? undefined : toNavaraColor(color);
  if (halo) result.outlineColor = halo.color;
  result.outlineOpacity = halo?.alpha ?? 0;
  const toOutlineUnits = (px: unknown) =>
    typeof px === "number" && Number.isFinite(px) && textSize > 0
      ? (px / textSize) * OUTLINE_UNITS_PER_EM
      : 0;
  result.outlineWidth = toOutlineUnits(width);
  result.outlineBlur =
    result.outlineWidth === 0 && !expressionUsesFeatureData(haloWidthExpr)
      ? 0
      : toOutlineUnits(blur) * HALO_BLUR_TO_FADE;
}

/**
 * Apply the per-feature placement properties shared by icons and text:
 * `*-anchor`, `*-offset` (multiplied by `offsetScale`), `*-rotate` and
 * `symbol-sort-key`.
 */
function applySymbolPlacement(
  result: EvaluatedResult,
  layoutValues: Record<string, unknown> | undefined,
  prefix: "text" | "icon",
  offsetScale: number,
): void {
  const anchor = layoutValues?.[`${prefix}-anchor`];
  if (isAnchor(anchor)) result.anchor = anchor;
  const offset = layoutValues?.[`${prefix}-offset`];
  if (
    Array.isArray(offset) &&
    Number.isFinite(offset[0]) &&
    Number.isFinite(offset[1])
  ) {
    result.offset = {
      x: offset[0] * offsetScale,
      y: offset[1] * offsetScale,
    };
  }
  const rotate = layoutValues?.[`${prefix}-rotate`];
  if (typeof rotate === "number" && Number.isFinite(rotate)) {
    result.rotation = rotate;
  }
  const sortKey = layoutValues?.["symbol-sort-key"];
  // A lower sort key is placed first in MapLibre; higher priority wins in Navara.
  if (typeof sortKey === "number" && Number.isFinite(sortKey)) {
    result.declutterPriority = -sortKey;
  }
}

/**
 * Process symbol layer properties.
 *
 * IMPORTANT: Symbol layers require an explicit meshGeomType ("billboard" or "text")
 * to avoid ambiguity when both icon and text properties exist.
 * When meshGeomType is undefined, we cannot safely determine which style to apply,
 * as shared fields (color, opacity, size) would overwrite each other.
 * Note: layoutValues should contain evaluated values for all critical properties
 * (text-size, icon-size, etc.) with spec defaults, provided by createLayoutEvaluators.
 */
function processSymbolLayer(
  result: EvaluatedResult,
  paintValues: Record<string, unknown>,
  layoutValues: Record<string, unknown> | undefined,
  meshGeomType: GeometryType | undefined,
  styleLayer: SymbolLayer,
  warnedLayers?: Set<string>, // Set to track layers that have already warned (prevents log spam)
  sprite?: ParsedStyle["sprite"],
): void {
  // Determine what this specific feature has based on evaluated layout values
  // Extract string values from MapLibre internal types (ResolvedImage, Formatted)
  const iconImageRaw = layoutValues?.["icon-image"];
  const textFieldRaw = layoutValues?.["text-field"];
  const iconImage = extractImageName(iconImageRaw);
  const textField = extractFormattedText(textFieldRaw);
  const hasIcon = typeof iconImage === "string" && iconImage;
  const hasText = typeof textField === "string" && textField;

  // Validate meshGeomType is one of the expected symbol types
  // Symbol layers MUST have a valid meshGeomType to avoid ambiguous evaluation
  if (meshGeomType !== "billboard" && meshGeomType !== "text") {
    // Warn once per layer to avoid log spam when evaluating thousands of features
    if (warnedLayers && !warnedLayers.has(styleLayer.id)) {
      warnedLayers.add(styleLayer.id);
      const reason =
        meshGeomType === undefined
          ? "missing meshGeomType"
          : `invalid meshGeomType "${meshGeomType}"`;
      console.warn(
        `Symbol layer "${styleLayer.id}": ${reason}. Expected "billboard" or "text" from mesh.getGeometryType(). Skipping symbol evaluation (falling back to layer defaults).`,
      );
    }
    return;
  }

  // Process icon properties for billboard geometry
  if (meshGeomType === "billboard" && hasIcon) {
    // With a sprite, the name is an icon of its sheets (the engine hides a
    // feature whose icon the sprite lacks, as MapLibre does); without one,
    // Navara reads it as an image URL.
    if (sprite === undefined) {
      result.image = iconImage;
    } else {
      result.icon = iconImage;
    }

    applyIconColorAndOpacity(result, paintValues);

    // Handle icon-size from layout
    // Note: createLayoutEvaluators ensures icon-size is always present (using spec.default = 1)
    // The ?? 1 fallback is defensive and should rarely trigger
    const iconSize = layoutValues?.["icon-size"] ?? 1;
    const validIconSize =
      typeof iconSize === "number" && Number.isFinite(iconSize);
    const scale = validIconSize ? iconSize : 1;
    // Scales the image's own size; the engine divides a sprite icon's by its
    // sheet's pixel ratio.
    result.size = scale;
    applyIconHalo(result, paintValues, styleLayer.paint?.["icon-halo-width"]);

    // `icon-offset` is scaled by `icon-size` into pixels, the billboard's
    // size unit.
    applySymbolPlacement(result, layoutValues, "icon", scale);
  }

  // Process text properties for text geometry
  if (meshGeomType === "text") {
    if (hasText) {
      result.text = applyTextTransform(
        textField,
        layoutValues?.["text-transform"],
      );

      applyColorAndOpacity(
        result,
        paintValues["text-color"],
        paintValues["text-opacity"],
      );

      // Handle text-size from layout
      // Note: createLayoutEvaluators ensures text-size is always present (using spec.default = 16)
      // The ?? 16 fallback is defensive and should rarely trigger
      const textSize = layoutValues?.["text-size"] ?? 16;
      if (typeof textSize === "number" && Number.isFinite(textSize)) {
        result.size = textSize;
      }
      applyTextHalo(
        result,
        paintValues,
        styleLayer.paint?.["text-halo-width"],
        result.size ?? 16,
      );

      // Ems, like Navara's `letterSpacing`; always present (spec default 0).
      const letterSpacing = layoutValues?.["text-letter-spacing"];
      if (typeof letterSpacing === "number" && Number.isFinite(letterSpacing)) {
        result.letterSpacing = letterSpacing;
      }

      // `text-offset` is in ems, like Navara's text `offset`.
      applySymbolPlacement(result, layoutValues, "text", 1);
      // The variable-anchor properties only have values when the style sets
      // them; MapLibre tells "unset" from the default the same way.
      const variableAnchors = resolveVariableAnchors(layoutValues ?? {});
      const radial = layoutValues?.["text-radial-offset"];
      if (variableAnchors) {
        result.variableAnchors = variableAnchors;
      } else if (typeof radial === "number" && radial !== 0) {
        const [x, y] = fromRadialOffset(result.anchor ?? "center", radial);
        result.offset = { x, y };
      }

      const justify = layoutValues?.["text-justify"];
      if (
        justify === "auto" ||
        justify === "left" ||
        justify === "center" ||
        justify === "right"
      ) {
        result.textAlign = justify;
      }
    } else {
      // Hide text features with empty text-field (e.g., from zoom-based step expressions)
      result.show = false;
    }
  }
}

/**
 * Convert evaluated paint values to Navara's EvaluatedValue format.
 *
 * @param styleLayer - MapLibre layer definition
 * @param paintValues - Evaluated paint property values
 * @param layoutValues - Evaluated layout property values (for symbol and line layers)
 * @param meshGeomType - Mesh geometry type (e.g., "billboard", "text"). Not GeoJSON geometry type.
 * @param warnedLayers - Set to track layers that have warned (prevents log spam, optional)
 * @param sprite - The style's `sprite`, whose icons `icon-image` names refer
 *   to; undefined when the style has none (names are image URLs)
 * @returns Navara EvaluatedValue object
 */
export function toEvaluatedValue(
  styleLayer: StyleLayer,
  paintValues: Record<string, unknown>,
  layoutValues?: Record<string, unknown>,
  meshGeomType?: GeometryType,
  warnedLayers?: Set<string>,
  sprite?: ParsedStyle["sprite"],
): EvaluatedResult {
  const result: EvaluatedResult = {};

  // Map paint properties to Navara properties based on layer type
  switch (styleLayer.type) {
    case "fill":
      processFillLayer(result, paintValues);
      break;
    case "fill-extrusion":
      processFillExtrusionLayer(result, paintValues);
      break;
    case "line":
      processLineLayer(result, paintValues, layoutValues, styleLayer);
      break;
    case "circle":
      processCircleLayer(result, paintValues);
      break;
    case "heatmap":
      processHeatmapLayer(result, paintValues);
      break;
    case "symbol":
      processSymbolLayer(
        result,
        paintValues,
        layoutValues,
        meshGeomType,
        styleLayer,
        warnedLayers,
        sprite,
      );
      break;
  }

  // Only set show to true if not already set (e.g., by processSymbolLayer for empty text)
  if (result.show === undefined) {
    result.show = true;
  }

  return result;
}
