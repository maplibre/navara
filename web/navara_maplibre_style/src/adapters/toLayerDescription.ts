/**
 * Converts MapLibre Style layer to Navara layer description.
 */

import { expression } from "@maplibre/maplibre-gl-style-spec";
import {
  type Color,
  type LayerDescription,
  type Overlap,
  type Source,
  type SourceGeometryType,
  type TranslateAnchor,
  type VectorLayer,
} from "@navaramap/three";

import { PAINT_SPECS_BY_TYPE } from "../engine/paintSpecs";
import type { StyleEngine } from "../engine/StyleEngine";
import {
  type ParsedStyle,
  type StyleLayer,
  type ValueExpression,
} from "../engine/types";
import {
  expressionReadsFeature,
  expressionUsesGeometryType,
  expressionUsesZoom,
} from "../utils/expressionHelpers";
import { hasZoomRange, inZoomRange } from "../utils/zoomRange";

import { parseColorReliefStops, toColorReliefRamp } from "./colorRelief";
import { toMapLibreColor, toStraightRGBA } from "./mapLibreColor";
import { CONSTRUCTION_ZOOM, resolveSymbolOrientation } from "./symbolAlignment";
import { lineCapOf, toNavaraColor } from "./toEvaluatedValue";

const { isExpression } = expression;

type TextDescription = NonNullable<VectorLayer["text"]>;
type BillboardDescription = NonNullable<VectorLayer["billboard"]>;

/**
 * Symbol properties evaluated for the whole layer that `layer.update()`
 * applies to labels already shown, so they can follow zoom. The rest of the
 * layer-level properties (placement, spacing, geometry types) are baked into
 * tile geometry and stay at {@link CONSTRUCTION_ZOOM}.
 */
const ZOOM_FOLLOWING_SYMBOL_PROPERTIES = {
  layout: [
    "text-rotation-alignment",
    "text-pitch-alignment",
    "icon-rotation-alignment",
    "icon-pitch-alignment",
    "text-keep-upright",
    "text-max-angle",
    "text-max-width",
    "text-allow-overlap",
    "icon-allow-overlap",
    "text-overlap",
    "icon-overlap",
    "text-ignore-placement",
    "icon-ignore-placement",
    "text-padding",
    "icon-padding",
    "text-optional",
    "icon-optional",
    "text-line-height",
  ],
  paint: [
    "text-translate",
    "text-translate-anchor",
    "icon-translate",
    "icon-translate-anchor",
  ],
} as const;

/**
 * Whether a symbol layer sets a layer-level property with a zoom expression,
 * so its description must be rebuilt as the zoom changes.
 */
export function symbolLayerFollowsZoom(styleLayer: StyleLayer): boolean {
  if (styleLayer.type !== "symbol") return false;
  return (["layout", "paint"] as const).some((kind) => {
    const values = styleLayer[kind] as Record<string, unknown> | undefined;
    return ZOOM_FOLLOWING_SYMBOL_PROPERTIES[kind].some((key) =>
      expressionUsesZoom(values?.[key]),
    );
  });
}

/**
 * Whether a hillshade layer's exaggeration depends on zoom, so its
 * description must be rebuilt as the zoom changes.
 */
export function hillshadeLayerFollowsZoom(styleLayer: StyleLayer): boolean {
  if (styleLayer.type !== "hillshade") return false;
  return expressionUsesZoom(styleLayer.paint?.["hillshade-exaggeration"]);
}

/**
 * Whether a color-relief layer's opacity or resampling depends on zoom, so its
 * description must be rebuilt as the zoom changes.
 */
export function colorReliefLayerFollowsZoom(styleLayer: StyleLayer): boolean {
  if (styleLayer.type !== "color-relief") return false;
  const paint = (styleLayer.paint ?? {}) as Record<string, unknown>;
  return (
    expressionUsesZoom(paint["color-relief-opacity"]) ||
    expressionUsesZoom(paint.resampling)
  );
}

/**
 * Whether a heatmap layer's layer-level paint (`heatmap-intensity`,
 * `heatmap-opacity`) depends on zoom, so its description must be rebuilt as
 * the zoom changes. `heatmap-color` reads only `heatmap-density`;
 * `heatmap-radius` and `heatmap-weight` are evaluated per feature.
 */
export function heatmapLayerFollowsZoom(styleLayer: StyleLayer): boolean {
  if (styleLayer.type !== "heatmap") return false;
  const paint = (styleLayer.paint ?? {}) as Record<string, unknown>;
  return (
    expressionUsesZoom(paint["heatmap-intensity"]) ||
    expressionUsesZoom(paint["heatmap-opacity"])
  );
}

/**
 * Whether a raster, hillshade or color-relief layer sets a `minzoom` or `maxzoom`,
 * so its visibility must be rebuilt as the zoom crosses the range. These layers
 * have no feature filter to carry the range, unlike vector layers.
 */
export function rasterLayerFollowsZoomRange(styleLayer: StyleLayer): boolean {
  return (
    (styleLayer.type === "raster" ||
      styleLayer.type === "hillshade" ||
      styleLayer.type === "color-relief") &&
    hasZoomRange(styleLayer)
  );
}

/**
 * The `raster` material fields that hide a layer outside its `minzoom` and
 * `maxzoom` (`maxzoom` exclusive). Empty without a range, so layers that set none
 * keep their description unchanged.
 */
function zoomRangeVisibility(
  styleLayer: StyleLayer,
  zoom: number,
): { show?: boolean } {
  return rasterLayerFollowsZoomRange(styleLayer)
    ? { show: inZoomRange(styleLayer, zoom) }
    : {};
}

type LayerValueFn = ReturnType<StyleEngine["createValueFn"]>;

/**
 * Compiled layer-level property functions. Zoom-following layers evaluate the
 * same property on every zoom change, and compiling an expression is the
 * costly part. A function depends on the layer's expression and spec and on
 * the engine's global state, so it is kept per engine for the lifetime of the
 * layer object: plugins built from one style object share its layers.
 */
const layerValueFns = new WeakMap<
  StyleEngine,
  WeakMap<StyleLayer, Map<string, LayerValueFn>>
>();

/**
 * The cached function for a layer property. One that fails to compile warns
 * once and evaluates to the spec default.
 */
function layerValueFn(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  kind: "layout" | "paint",
  key: string,
  expr: ValueExpression,
  spec: Parameters<StyleEngine["createValueFn"]>[1],
): LayerValueFn {
  let byLayer = layerValueFns.get(engine);
  if (!byLayer) layerValueFns.set(engine, (byLayer = new WeakMap()));
  let byKey = byLayer.get(styleLayer);
  if (!byKey) byLayer.set(styleLayer, (byKey = new Map()));

  const cacheKey = `${kind}:${key}`;
  let fn = byKey.get(cacheKey);
  if (!fn) {
    try {
      fn = engine.createValueFn(expr, spec);
    } catch (err) {
      console.warn(
        `Failed to evaluate ${key} for layer "${styleLayer.id}":`,
        err,
      );
      const fallback = spec.default as ReturnType<LayerValueFn>;
      fn = () => fallback;
    }
    byKey.set(cacheKey, fn);
  }
  return fn;
}

/**
 * Evaluate a layout/paint property for the whole layer at `zoom`, falling
 * back to the spec default when the style omits it. Returns `undefined` only
 * for properties with no spec default that the style leaves unset.
 */
function evaluateLayerProperty(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  kind: "layout" | "paint",
  key: string,
  zoom = CONSTRUCTION_ZOOM,
): unknown {
  const spec =
    kind === "layout"
      ? engine.getLayoutSpec(styleLayer.type, key)
      : engine.getPaintSpec(styleLayer.type, key);
  if (!spec) return undefined;

  const values = styleLayer[kind] as
    Record<string, ValueExpression | undefined> | undefined;
  const expr = values?.[key] ?? (spec.default as ValueExpression | undefined);
  if (expr === undefined) return undefined;

  return layerValueFn(
    engine,
    styleLayer,
    kind,
    key,
    expr,
    spec,
  )({
    properties: undefined,
    zoom,
  });
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Whether a layer is shown: its `visibility` is not `"none"`. Only an
 * expression (reading `global-state`) goes through the engine, so a constant
 * also hides layer types the engine has no layout spec for.
 */
export function isLayerVisible(
  styleLayer: StyleLayer,
  engine: StyleEngine,
): boolean {
  const visibility: unknown = styleLayer.layout?.visibility;
  if (!Array.isArray(visibility)) return visibility !== "none";
  return (
    evaluateLayerProperty(engine, styleLayer, "layout", "visibility") !== "none"
  );
}

/**
 * A symbol layer's `text-font`, with an expression evaluated once for the
 * layer, e.g. one reading `global-state`. An expression that reads the feature
 * or the zoom is returned as written: a layer has a single font.
 */
export function resolveTextFont(
  styleLayer: StyleLayer,
  engine: StyleEngine,
): unknown {
  if (styleLayer.type !== "symbol") return undefined;
  const textFont: unknown = styleLayer.layout?.["text-font"];
  if (
    !Array.isArray(textFont) ||
    !isExpression(textFont) ||
    expressionReadsFeature(textFont) ||
    expressionUsesZoom(textFont)
  ) {
    return textFont;
  }
  return evaluateLayerProperty(engine, styleLayer, "layout", "text-font");
}

export type SymbolPlacement = "point" | "line" | "line-center";

/**
 * Resolve a symbol layer's `symbol-placement`. Without an engine (or for
 * non-symbol layers) this is always `"point"`.
 */
export function getSymbolPlacement(
  styleLayer: StyleLayer,
  engine?: StyleEngine,
): SymbolPlacement {
  if (!engine || styleLayer.type !== "symbol") return "point";
  const value = evaluateLayerProperty(
    engine,
    styleLayer,
    "layout",
    "symbol-placement",
  );
  return value === "line" || value === "line-center" ? value : "point";
}

/**
 * Source geometry a symbol layer consumes. Along-line placement takes lines
 * only. Point placement labels every geometry, as MapLibre does: a line once
 * at its first vertex, a polygon at its pole of inaccessibility.
 */
function getSymbolGeometryTypes(
  styleLayer: StyleLayer,
  placement: SymbolPlacement,
): SourceGeometryType[] | undefined {
  if (placement !== "point") return ["line"];
  return getAllGeometryTypesUnlessFiltered(styleLayer);
}

/**
 * Every source geometry type, for a point-like layer (circle, point-placed
 * symbol) that MapLibre draws on lines and polygons too. The plugin evaluates
 * such a layer's filter as a single geometry type (`"Point"`), though, so a
 * filter that tests it (`$type`, `["geometry-type"]`) would pass lines and
 * polygons as points; such layers keep the native point geometry only.
 */
function getAllGeometryTypesUnlessFiltered(
  styleLayer: StyleLayer,
): SourceGeometryType[] | undefined {
  const filter = "filter" in styleLayer ? styleLayer.filter : undefined;
  return expressionUsesGeometryType(filter)
    ? undefined
    : ["point", "line", "polygon"];
}

/**
 * Resolve `*-overlap` — falling back to `*-allow-overlap` when it is unset,
 * as MapLibre does — and `*-ignore-placement`.
 */
function resolveOverlap(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  prefix: "text" | "icon",
  zoom: number,
): { overlap: Overlap; ignorePlacement: boolean } {
  const evaluate = (key: string) =>
    evaluateLayerProperty(
      engine,
      styleLayer,
      "layout",
      `${prefix}-${key}`,
      zoom,
    );
  const overlap = evaluate("overlap");
  return {
    overlap:
      typeof overlap === "string"
        ? (overlap as Overlap)
        : evaluate("allow-overlap") === true
          ? "always"
          : "never",
    ignorePlacement: evaluate("ignore-placement") === true,
  };
}

/**
 * Resolve `*-padding` as the one to four CSS-ordered values the material's
 * `declutterPadding` takes. `text-padding` is a single number, `icon-padding`
 * either form.
 *
 * Evaluated at the whole zoom: a changed padding rebuilds the layer through
 * `layer.update()`, which an interpolation would otherwise trigger on every
 * zoom step.
 */
function resolvePadding(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  prefix: "text" | "icon",
  zoom: number,
): number[] {
  const value = evaluateLayerProperty(
    engine,
    styleLayer,
    "layout",
    `${prefix}-padding`,
    Math.floor(zoom),
  );
  return typeof value === "number" ? [value] : (value as number[]);
}

/**
 * Resolve `*-translate` and `*-translate-anchor` for the layer. Both are
 * zoom-only in the spec, so one value covers every feature; MapLibre's pixels,
 * +y down, match the material's `translate`.
 */
function resolveTranslate(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  prefix: "text" | "icon",
  zoom: number,
): { translate: { x: number; y: number }; translateAnchor: TranslateAnchor } {
  const translate = evaluateLayerProperty(
    engine,
    styleLayer,
    "paint",
    `${prefix}-translate`,
    zoom,
  );
  const [x, y] = Array.isArray(translate) ? translate : [];
  const anchor = evaluateLayerProperty(
    engine,
    styleLayer,
    "paint",
    `${prefix}-translate-anchor`,
    zoom,
  );
  return {
    translate: { x: finiteOr(x, 0), y: finiteOr(y, 0) },
    translateAnchor: anchor === "viewport" ? "viewport" : "map",
  };
}

/**
 * Whether a symbol's icon or text may show while its `partner` is hidden:
 * MapLibre places the two together unless the partner is `*-optional`, or the
 * layer does not draw it at all.
 */
function placesAlone(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  partner: "text" | "icon",
  partnerExists: boolean,
  zoom: number,
): boolean {
  return (
    !partnerExists ||
    evaluateLayerProperty(
      engine,
      styleLayer,
      "layout",
      `${partner}-optional`,
      zoom,
    ) === true
  );
}

/**
 * Helper to extract sourceLayers from MapLibre's source-layer property.
 * Returns an object with optional sourceLayers array.
 *
 * MapLibre uses singular "source-layer" (string) to specify which layer from a vector tile source to render.
 * Navara uses "sourceLayers" (array) to support multiple source layers in the future.
 */
function getSourceLayersField(styleLayer: StyleLayer): {
  sourceLayers?: string[];
} {
  if ("source-layer" in styleLayer && styleLayer["source-layer"]) {
    return { sourceLayers: [styleLayer["source-layer"]] };
  }
  return {};
}

/**
 * The paint property that colors each layer type's material. Checked against
 * the spec, so a misspelled name fails to compile instead of silently leaving
 * the layer white.
 */
const COLOR_PROPERTIES = {
  fill: "fill-color",
  "fill-extrusion": "fill-extrusion-color",
  line: "line-color",
  circle: "circle-color",
  symbol: "text-color",
} as const satisfies {
  [
    K in keyof typeof PAINT_SPECS_BY_TYPE
  ]?: keyof (typeof PAINT_SPECS_BY_TYPE)[K];
};

/**
 * The spec default of a layer type's color property, for the layer's
 * material. Unset paint properties are not evaluated per feature, so without
 * it an unset color would be the material's own default, white, instead of
 * the spec's black. Only the RGB is taken: every such default is opaque.
 */
function defaultColorField(layerType: keyof typeof COLOR_PROPERTIES): {
  color?: Color;
} {
  const spec = (
    PAINT_SPECS_BY_TYPE[layerType] as Record<string, { default?: unknown }>
  )[COLOR_PROPERTIES[layerType]];
  const color = toNavaraColor(spec?.default);
  return color ? { color: color.color } : {};
}

/** The spec default of `icon-color`, black. */
function defaultIconColorField(): { color?: Color } {
  const color = toNavaraColor(PAINT_SPECS_BY_TYPE.symbol["icon-color"].default);
  return color ? { color: color.color } : {};
}

/**
 * Create layer description for fill layer.
 */
function createFillLayer(
  source: Source,
  styleLayer: StyleLayer,
): LayerDescription {
  return {
    type: "vector",
    source,
    ...getSourceLayersField(styleLayer),
    polygon: {
      clampToGround: true,
      ...defaultColorField("fill"),
      // MapLibre draws edges straight in Web Mercator and keeps longitudes
      // past ±180° as given.
      geodesic: false,
    },
  };
}

/**
 * Create layer description for fill-extrusion layer.
 */
function createFillExtrusionLayer(
  source: Source,
  styleLayer: StyleLayer,
): LayerDescription {
  const opacity = (styleLayer.paint as Record<string, unknown> | undefined)?.[
    "fill-extrusion-opacity"
  ];
  return {
    type: "vector",
    source,
    ...getSourceLayersField(styleLayer),
    polygon: {
      clampToGround: false,
      ...defaultColorField("fill-extrusion"),
      ...(opacity !== undefined &&
        opacity !== 1 && { transparent: true, depthPrePass: true }),
    },
  };
}

/**
 * Create layer description for line layer.
 * Supports both LineString and Polygon sources (polygon boundaries).
 */
function createLineLayer(
  source: Source,
  styleLayer: StyleLayer,
): LayerDescription {
  // An expression is evaluated per feature instead.
  const lineCap = lineCapOf(styleLayer);
  return {
    type: "vector",
    source,
    ...getSourceLayersField(styleLayer),
    polyline: {
      clampToGround: true,
      ...defaultColorField("line"),
      ...(lineCap && "constant" in lineCap && { cap: lineCap.constant }),
      // See createFillLayer.
      geodesic: false,
      // Support deriving polylines from both line and polygon geometries
      // This allows line layers to render polygon boundaries (e.g., country borders)
      geometryTypes: ["line", "polygon"],
    },
  };
}

/**
 * Create layer description for circle layer.
 */
function createCircleLayer(
  source: Source,
  styleLayer: StyleLayer,
): LayerDescription {
  const geometryTypes = getAllGeometryTypesUnlessFiltered(styleLayer);
  const circleSpec = PAINT_SPECS_BY_TYPE.circle;
  return {
    type: "vector",
    source,
    ...getSourceLayersField(styleLayer),
    point: {
      clampToGround: true,
      ...defaultColorField("circle"),
      // `circle-radius` is in screen pixels, and circles are centered on
      // their point, as in MapLibre. `size` is the full width, so twice the
      // radius.
      size: 2 * circleSpec["circle-radius"].default,
      sizeInMeters: false,
      anchor: "center",
      // MapLibre never collides circles: overlapping ones are all drawn.
      declutter: false,
      // MapLibre draws a circle at every vertex of lines and polygon rings,
      // which is the default `placement: "point"`.
      ...(geometryTypes && { geometryTypes }),
    },
  };
}

/**
 * Create layer description for raster layer.
 */
function createRasterLayer(
  source: Source,
  styleLayer: StyleLayer,
  zoom = CONSTRUCTION_ZOOM,
): LayerDescription {
  const visibility = zoomRangeVisibility(styleLayer, zoom);
  return {
    type: "raster",
    source,
    ...(Object.keys(visibility).length > 0 && { raster: visibility }),
  };
}

/**
 * Create layer description for hillshade layer. `hillshade-exaggeration` is
 * passed through as Navara's exaggeration, evaluated at `zoom` (see
 * {@link hillshadeLayerFollowsZoom}). When the style leaves it unset, Navara's
 * own default applies rather than the spec default.
 */
function createHillshadeLayer(
  source: Source,
  styleLayer: StyleLayer,
  engine?: StyleEngine,
  zoom = CONSTRUCTION_ZOOM,
): LayerDescription {
  const isSet =
    styleLayer.type === "hillshade" &&
    styleLayer.paint?.["hillshade-exaggeration"] !== undefined;
  const exaggeration =
    engine && isSet
      ? evaluateLayerProperty(
          engine,
          styleLayer,
          "paint",
          "hillshade-exaggeration",
          zoom,
        )
      : undefined;
  const visibility = zoomRangeVisibility(styleLayer, zoom);
  return {
    type: "raster",
    source,
    hillshade:
      typeof exaggeration === "number" && Number.isFinite(exaggeration)
        ? { exaggeration }
        : {},
    ...(Object.keys(visibility).length > 0 && { raster: visibility }),
  };
}

/**
 * A color expression of one input (`["elevation"]`, `["heatmap-density"]`) as a
 * function of that input at `zoom`, or `undefined` (after a warning) when it
 * does not compile.
 */
function compileRampInput(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  spec: NonNullable<ReturnType<StyleEngine["getPaintSpec"]>>,
  property: string,
  expr: ValueExpression,
  zoom: number,
  input: "elevation" | "heatmapDensity",
): ((value: number) => unknown) | undefined {
  try {
    const evaluate = engine.createValueFn(expr, spec);
    return (value) => evaluate({ properties: undefined, zoom, [input]: value });
  } catch (err) {
    console.warn(
      `${styleLayer.type} layer "${styleLayer.id}": failed to compile ${property}:`,
      err,
    );
    return undefined;
  }
}

/**
 * Create layer description for color-relief layer.
 * Converts MapLibre color-relief to Navara elevation heatmap.
 */
function createColorReliefLayer(
  source: Source,
  styleLayer: StyleLayer,
  engine?: StyleEngine,
  zoom?: number,
): LayerDescription | null {
  if (styleLayer.type !== "color-relief") return null;

  const paint = styleLayer.paint || {};
  const colorExpression = paint["color-relief-color"];

  // Get default values from paint spec
  const colorReliefSpec = PAINT_SPECS_BY_TYPE["color-relief"];
  const defaultOpacity = colorReliefSpec["color-relief-opacity"]
    .default as number;
  const defaultResampling = colorReliefSpec.resampling.default as string;

  // Opacity and resampling may be zoom expressions (or legacy zoom
  // functions): evaluate them at `zoom`. The plugin rebuilds the description
  // as the zoom changes (see colorReliefLayerFollowsZoom).
  const evaluate = (key: "color-relief-opacity" | "resampling") =>
    engine
      ? evaluateLayerProperty(engine, styleLayer, "paint", key, zoom)
      : paint[key];
  const opacityValue = evaluate("color-relief-opacity");
  const opacity =
    typeof opacityValue === "number"
      ? Math.min(Math.max(opacityValue, 0), 1)
      : defaultOpacity;
  const resamplingValue = evaluate("resampling") ?? defaultResampling;
  let resampling = defaultResampling;
  if (resamplingValue === "linear" || resamplingValue === "nearest") {
    resampling = resamplingValue;
  } else {
    console.warn(
      `Color-relief layer "${styleLayer.id}": resampling must evaluate to "linear" or "nearest". ` +
        `Using "${defaultResampling}".`,
    );
  }

  // Evaluate the whole color expression at each stop's elevation, as MapLibre
  // does (see parseColorReliefStops).
  const colorSpec = engine?.getPaintSpec("color-relief", "color-relief-color");
  let evaluateAt: ((elevation: number) => unknown) | undefined;
  if (engine && colorSpec && colorExpression !== undefined) {
    evaluateAt = compileRampInput(
      engine,
      styleLayer,
      colorSpec,
      "color-relief-color",
      colorExpression as ValueExpression,
      zoom ?? CONSTRUCTION_ZOOM,
      "elevation",
    );
    if (!evaluateAt) return null;
  }

  // Expected format: ["interpolate", ["linear"], ["elevation"], stop1, color1, stop2, color2, ...]
  const stops = parseColorReliefStops(colorExpression, evaluateAt);
  if (stops === undefined && Array.isArray(colorExpression)) {
    console.warn(
      `Color-relief layer "${styleLayer.id}": color-relief-color must be an interpolate expression over ["elevation"]. ` +
        `Expected: ["interpolate", [...], ["elevation"], ...]`,
    );
    return null;
  }
  const ramp = stops && toColorReliefRamp(stops);
  if (!ramp) {
    console.warn(
      `Color-relief layer "${styleLayer.id}": Failed to parse color-relief-color expression. ` +
        `Expected format: ["interpolate", ["linear"], ["elevation"], stop1, color1, stop2, color2, ...]`,
    );
    return null;
  }

  const layerDesc: LayerDescription = {
    type: "raster",
    source,
    elevationHeatmap: {
      minHeight: ramp.minHeight,
      maxHeight: ramp.maxHeight,
      logarithmic: false,
      filter: resampling,
      colorMap: ramp.colorMap,
      colorStops: ramp.colorStops,
    },
    raster: {
      opacity,
      ...zoomRangeVisibility(styleLayer, zoom ?? CONSTRUCTION_ZOOM),
    },
  };

  return layerDesc;
}

/** Entries of a heatmap `colorMap`: MapLibre's ramp texture width. */
const HEATMAP_RAMP_SIZE = 256;

/**
 * `heatmap-color` evaluated at density `i / 255` for each of the 256 ramp
 * entries, as MapLibre's `renderColorRamp` does, as straight-alpha sRGB RGBA;
 * `undefined` when it does not compile.
 * standard: maplibre-gl-js src/util/color_ramp.ts renderColorRamp
 * ref: https://github.com/maplibre/maplibre-gl-js/blob/main/src/util/color_ramp.ts
 */
function heatmapColorMap(
  engine: StyleEngine,
  styleLayer: StyleLayer,
  zoom: number,
): Float32Array | undefined {
  const spec = engine.getPaintSpec("heatmap", "heatmap-color");
  if (!spec) return undefined;
  const paint = (styleLayer.paint ?? {}) as Record<string, unknown>;
  const expr = (paint["heatmap-color"] ?? spec.default) as ValueExpression;
  const evaluate = compileRampInput(
    engine,
    styleLayer,
    spec,
    "heatmap-color",
    expr,
    zoom,
    "heatmapDensity",
  );
  if (!evaluate) return undefined;
  const colorMap = new Float32Array(HEATMAP_RAMP_SIZE * 4);
  for (let i = 0; i < HEATMAP_RAMP_SIZE; i++) {
    const c = toMapLibreColor(evaluate(i / (HEATMAP_RAMP_SIZE - 1)));
    if (c) colorMap.set(toStraightRGBA(c), i * 4);
  }
  return colorMap;
}

/**
 * Create layer description for heatmap layer. `heatmap-radius` and
 * `heatmap-weight` are evaluated per feature (toEvaluatedValue); the layer
 * values here are their defaults, which a feature's negative radius follows.
 * Intensity, opacity and the color ramp are
 * evaluated at `zoom` (see {@link heatmapLayerFollowsZoom}).
 */
function createHeatmapLayer(
  source: Source,
  styleLayer: StyleLayer,
  engine?: StyleEngine,
  zoom = CONSTRUCTION_ZOOM,
): LayerDescription | null {
  if (styleLayer.type !== "heatmap") return null;
  const spec = PAINT_SPECS_BY_TYPE.heatmap;
  const number = (key: "heatmap-intensity" | "heatmap-opacity"): number =>
    finiteOr(
      engine
        ? evaluateLayerProperty(engine, styleLayer, "paint", key, zoom)
        : undefined,
      spec[key].default,
    );
  const geometryTypes = getAllGeometryTypesUnlessFiltered(styleLayer);
  const colorMap = engine && heatmapColorMap(engine, styleLayer, zoom);
  return {
    type: "vector",
    source,
    ...getSourceLayersField(styleLayer),
    heatmap: {
      radius: spec["heatmap-radius"].default,
      weight: spec["heatmap-weight"].default,
      intensity: Math.max(number("heatmap-intensity"), 0),
      opacity: Math.min(Math.max(number("heatmap-opacity"), 0), 1),
      ...(colorMap && { colorMap }),
      ...(geometryTypes && { geometryTypes }),
    },
  };
}

/**
 * Lazy-initialized transparent placeholder image for expression-based icon-image.
 * Uses canvas.toDataURL() to create a minimal transparent PNG programmatically.
 *
 * Note: While this still produces a data: URL, it's created at runtime via Canvas
 * rather than hardcoded. In strict CSP environments where data: URLs are blocked,
 * consider using constant icon-image values instead of expressions, or configure
 * CSP to allow 'data:' for img-src.
 */
let transparentPlaceholder: string | null = null;

/**
 * Create a minimal transparent image using Canvas API.
 * Returns a data URL, but created programmatically to minimize size.
 * Falls back to SVG data URL in non-browser environments (SSR/Node).
 */
function getTransparentPlaceholder(): string {
  if (transparentPlaceholder) return transparentPlaceholder;

  try {
    // Create a 1x1 transparent canvas
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    // Canvas is already transparent by default
    transparentPlaceholder = canvas.toDataURL("image/png");
    return transparentPlaceholder;
  } catch {
    // Fallback to minimal SVG data URL if Canvas creation fails - cache it
    transparentPlaceholder =
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E";
    return transparentPlaceholder;
  }
}

/**
 * The billboard's image for `icon-image`. With a sprite, a constant name is
 * the billboard's `icon`, which the engine looks up in the sheets; without
 * one, Navara reads the name as an image URL. An expression gets a transparent
 * placeholder, replaced per feature during evaluation (`icon` or `image`).
 */
function getIconImage(
  iconImage: unknown,
  sprite: ParsedStyle["sprite"],
): Pick<BillboardDescription, "url" | "sprite" | "icon"> {
  const name = typeof iconImage === "string" && iconImage ? iconImage : "";
  if (sprite === undefined) {
    return { url: name || getTransparentPlaceholder() };
  }
  return name
    ? { sprite, icon: name }
    : { sprite, url: getTransparentPlaceholder() };
}

/**
 * Create layer description for symbol layer.
 * Returns null if the layer is misconfigured (no icon-image or text-field).
 */
function createSymbolLayer(
  source: Source,
  styleLayer: StyleLayer,
  fontFamily?: string,
  engine?: StyleEngine,
  zoom = CONSTRUCTION_ZOOM,
  rank = 0,
  sprite?: ParsedStyle["sprite"],
): LayerDescription | null {
  const layout = styleLayer.layout;

  // Check what this symbol layer should render based on layout properties
  const hasIconImage = layout?.["icon-image"] !== undefined;
  const hasTextField = layout?.["text-field"] !== undefined;

  if (!hasIconImage && !hasTextField) {
    // Warn but don't throw - allows loading styles with misconfigured symbol layers
    console.warn(
      `Symbol layer "${styleLayer.id}" has no icon-image or text-field configured. Skipping layer.`,
    );
    return null;
  }

  // Warn if text is configured but no font provided
  if (hasTextField && !fontFamily) {
    console.warn(
      `Symbol layer "${styleLayer.id}" has text-field but no font was provided. ` +
        `Text rendering will be skipped. ` +
        `Provide fonts via style overrides: new MapLibreStylePlugin(style, { overrides: await fetchFontStyleOverrides('Open Sans', 'https://fonts.googleapis.com/...') })`,
    );
    // If there's no icon either, this layer can't render anything - skip it
    if (!hasIconImage) {
      return null;
    }
  }

  // Build layer description based on what's configured
  const layerDesc: LayerDescription = {
    type: "vector",
    source,
    ...getSourceLayersField(styleLayer),
  };

  const placement = getSymbolPlacement(styleLayer, engine);
  const alongLine = placement !== "point";
  const geometryTypes = getSymbolGeometryTypes(styleLayer, placement);
  const orientation = engine
    ? resolveSymbolOrientation(styleLayer, engine, zoom)
    : undefined;

  if (hasIconImage) {
    layerDesc.billboard = {
      // `icon-size`, evaluated per feature, scales the image's own size.
      size: 1.0,
      sizeRelativeToImage: true,
      height: 1,
      sizeInMeters: false,
      clampToGround: true,
      depthTest: true,
      ...getIconImage(layout?.["icon-image"], sprite),
      offsetDepth: true,
      transparent: true,
      // As MapLibre's `icon-color`, which defaults to black: only SDF icons
      // take the color, and other images keep their own.
      ...defaultIconColorField(),
      tintImages: false,
    };

    if (engine && orientation) {
      Object.assign(layerDesc.billboard, {
        placement,
        ...orientation.icon,
        declutter: true,
        declutterRank: rank,
        declutterPadding: resolvePadding(engine, styleLayer, "icon", zoom),
        standalone: placesAlone(
          engine,
          styleLayer,
          "text",
          hasTextField && fontFamily !== undefined,
          zoom,
        ),
        ...resolveOverlap(engine, styleLayer, "icon", zoom),
        ...resolveTranslate(engine, styleLayer, "icon", zoom),
        ...(geometryTypes && { geometryTypes }),
        ...(alongLine && { spacing: orientation.spacing }),
      } satisfies Partial<BillboardDescription>);
    }
  }

  if (hasTextField && fontFamily) {
    layerDesc.text = {
      clampToGround: true,
      font: fontFamily, // Use the font family name registered via addFontFamily
      ...defaultColorField("symbol"),
      text: "",
      size: 1.0,
      sizeInMeters: false,
      depthTest: true,
      offsetDepth: true,
      declutter: true, // Enable declutter to hide duplicate/overlapping labels
    };

    if (engine && orientation && styleLayer.type === "symbol") {
      Object.assign(layerDesc.text, {
        placement,
        ...orientation.text,
        declutterRank: rank,
        declutterPadding: resolvePadding(engine, styleLayer, "text", zoom),
        standalone: placesAlone(engine, styleLayer, "icon", hasIconImage, zoom),
        ...resolveOverlap(engine, styleLayer, "text", zoom),
        ...resolveTranslate(engine, styleLayer, "text", zoom),
        // MapLibre never wraps or justifies labels placed along a line.
        maxWidth: alongLine
          ? 0
          : finiteOr(
              evaluateLayerProperty(
                engine,
                styleLayer,
                "layout",
                "text-max-width",
                zoom,
              ),
              10,
            ),
        lineHeight: finiteOr(
          evaluateLayerProperty(
            engine,
            styleLayer,
            "layout",
            "text-line-height",
            zoom,
          ),
          1.2,
        ),
        ...(geometryTypes && { geometryTypes }),
        ...(alongLine && { spacing: orientation.spacing }),
      } satisfies Partial<TextDescription>);
    }
  }

  return layerDesc;
}

/**
 * Convert MapLibre Style layer to Navara layer description.
 *
 * @param source - Navara source object
 * @param styleLayer - MapLibre layer specification
 * @param fontFamily - Optional font family name for text rendering (ignores style's text-font)
 * @param engine - Optional style engine for evaluating layer-level symbol
 *   properties
 * @param zoom - Zoom to evaluate the layer-level symbol properties that can
 *   follow it at (see {@link symbolLayerFollowsZoom}); defaults to
 *   {@link CONSTRUCTION_ZOOM}
 * @param rank - Symbol placement rank: the layer's index in the style, as
 *   MapLibre places symbols from the top-most layer down
 * @param sprite - The style's `sprite`, whose icons `icon-image` names refer
 *   to; undefined when the style has none (names are image URLs)
 * @returns Navara layer description, or null if the layer cannot be processed
 *
 * Note: Returns null for unsupported/misconfigured layers instead of throwing,
 * allowing the plugin to continue loading other layers from third-party styles.
 * Reasons for returning null:
 * - Unsupported layer type (e.g., "background", "sky")
 * - Misconfigured symbol layer (no icon-image or text-field)
 */
export function toLayerDescription(
  source: Source,
  styleLayer: StyleLayer,
  fontFamily?: string,
  engine?: StyleEngine,
  zoom?: number,
  rank?: number,
  sprite?: ParsedStyle["sprite"],
): LayerDescription | null {
  switch (styleLayer.type) {
    case "fill":
      return createFillLayer(source, styleLayer);
    case "fill-extrusion":
      return createFillExtrusionLayer(source, styleLayer);
    case "line":
      return createLineLayer(source, styleLayer);
    case "circle":
      return createCircleLayer(source, styleLayer);
    case "heatmap":
      return createHeatmapLayer(source, styleLayer, engine, zoom);
    case "raster":
      return createRasterLayer(source, styleLayer, zoom);
    case "hillshade":
      return createHillshadeLayer(source, styleLayer, engine, zoom);
    case "color-relief":
      return createColorReliefLayer(source, styleLayer, engine, zoom);
    case "symbol":
      return createSymbolLayer(
        source,
        styleLayer,
        fontFamily,
        engine,
        zoom,
        rank,
        sprite,
      );
    default:
      // Warn but don't throw - allows loading third-party styles with unsupported layers
      // TypeScript exhaustively narrows styleLayer to never, but we handle unknown types at runtime
      console.warn(
        `Layer "${(styleLayer as StyleLayer).id}": Unsupported layer type "${(styleLayer as StyleLayer).type}". Skipping layer.`,
      );
      return null;
  }
}
