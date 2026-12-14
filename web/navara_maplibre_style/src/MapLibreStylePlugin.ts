/**
 * MapLibreStylePlugin - Bridge between MapLibre Style JSON and Navara's imperative API.
 *
 * This plugin translates declarative MapLibre Style specifications into Navara layer
 * operations and feature evaluators.
 */
import {
  migrate,
  v8,
  validateStyleMin,
  type StyleSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { Plugin } from "@navaramap/core";
import ThreeView, {
  Color,
  type CameraPosition,
  type ViewContext,
  type Layer,
  type LayerDescription,
  type Source,
  type FeatureEvaluator,
  type FeatureInfo,
  TERRARIUM_ELEVATION_DECODER,
  MAPBOX_ELEVATION_DECODER,
  radianToDegree,
} from "@navaramap/three";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { toLineGradient } from "./adapters/lineGradient";
import {
  createLayoutEvaluators,
  createPaintEvaluators,
  markLineValuesChangeable,
  memoByZoom,
  toEvaluatedValue,
} from "./adapters/toEvaluatedValue";
import {
  colorReliefLayerFollowsZoom,
  heatmapLayerFollowsZoom,
  getSymbolPlacement,
  hillshadeLayerFollowsZoom,
  isLayerVisible,
  rasterLayerFollowsZoomRange,
  resolveTextFont,
  symbolLayerFollowsZoom,
  toLayerDescription,
} from "./adapters/toLayerDescription";
import { BackgroundHandler } from "./BackgroundHandler";
import { RustStyleEngine } from "./engine/RustStyleEngine";
import { validateAndMigrateStyle } from "./engine/styleEngineUtils";
import type {
  EvaluationContext,
  ParsedStyle,
  PropertySpec,
  StyleLayer,
} from "./engine/types";
import { convertFontFacesToFontFamilies } from "./fontHelper";
import {
  BLENDED_PAINT_PROPERTIES,
  featureTransition,
  resolveTransition,
  runningTransitions,
  startPaintTransition,
  type PaintTransition,
  type PaintValueFn,
} from "./transitions";
import {
  zoomToCameraDistance,
  maplibrePitchToNavaraPitch,
  MAPLIBRE_TILE_SIZE,
} from "./utils/cameraHelpers";
import {
  expressionUsesFeatureData,
  expressionUsesZoom,
} from "./utils/expressionHelpers";
import { toMapLibreGeoJsonId } from "./utils/featureId";
import { hasZoomRange, inZoomRange } from "./utils/zoomRange";

/** What rebuilding the description of a style layer's Navara layer needs. */
type StyleLayerEntry = {
  layer: Layer;
  source: Source;
  fontFamily: string | undefined;
  rank: number;
  /** The description last applied to `layer`. */
  description: LayerDescription;
  /** Applies an opaque description once the layer's transitions end. */
  opaqueTimer?: ReturnType<typeof setTimeout>;
};

/** What evaluating the features of a fill, line, circle or symbol layer reads. */
type FeatureLayerState = {
  layer: Layer;
  styleLayer: StyleLayer;
  featureGeometryType: string;
  paintEvaluators: Record<string, PaintValueFn>;
  /** Running transitions by paint property. */
  transitions: Map<string, PaintTransition>;
};

const TRANSITION_SUFFIX = "-transition";

/** `value` with `null` read as unset, as `setPaintProperty` takes it. */
function unsetIfNull<T>(value: T | null | undefined): T | undefined {
  return value === null ? undefined : value;
}

/**
 * Whether two style values are the same JSON. Values from a style or from
 * `setPaintProperty` are JSON (expressions, colors as strings).
 */
function sameStyleValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * A layer description without its source (which JSON cannot compare), with
 * colors as hex: `Color` keeps its value in a private field.
 */
function serializeLayerDescription(layerDesc: LayerDescription): string {
  return JSON.stringify({ ...layerDesc, source: undefined }, (_key, value) =>
    value instanceof Color ? value.toHex() : value,
  );
}

/**
 * Options for MapLibreStylePlugin constructor.
 */
type MapLibreStylePluginOptions = {
  overrides?: Partial<StyleSpecification>;
  tileJsonPlugin?: TileJsonPlugin;
  forceMapLibreFov?: boolean;
};

/**
 * The zoom-following part of a layer's materials, comparable across zooms
 * (the source is not): a symbol layer's text/billboard, or a color-relief
 * layer's opacity and resampling, or a raster layer's visibility inside its
 * `minzoom`/`maxzoom`, or a heatmap layer's material. `Color` keeps its
 * value in a private field, which JSON cannot see.
 */
function serializeMaterials(layerDesc: LayerDescription): string {
  if (layerDesc.type === "vector" && layerDesc.heatmap) {
    // `colorMap` is a typed array, which JSON writes as an index object.
    return JSON.stringify(layerDesc.heatmap);
  }
  if ("text" in layerDesc || "billboard" in layerDesc) {
    return JSON.stringify(
      [layerDesc.text, layerDesc.billboard],
      (_key, value) => (value instanceof Color ? value.toHex() : value),
    );
  }
  if (layerDesc.type === "raster" && layerDesc.elevationHeatmap) {
    // Only opacity and resampling can follow zoom: the style spec allows only
    // ["elevation"] in color-relief-color, so colorMap/colorStops never change
    // with zoom (and are large arrays not worth serializing).
    return JSON.stringify([
      layerDesc.raster?.opacity,
      layerDesc.elevationHeatmap.filter,
      layerDesc.raster?.show,
    ]);
  }
  if (layerDesc.type === "raster" && layerDesc.hillshade) {
    // An interpolated exaggeration changes continuously with zoom; a 0.05 step keeps
    // `layer.update()` to visible changes.
    const exaggeration = layerDesc.hillshade.exaggeration ?? 0;
    return JSON.stringify([
      Math.round(exaggeration / 0.05),
      layerDesc.raster?.show,
    ]);
  }
  if (layerDesc.type === "raster") {
    return JSON.stringify([layerDesc.raster?.show]);
  }
  return "";
}

export class MapLibreStylePlugin extends Plugin<ThreeView, ViewContext> {
  private sources: Map<string, Source> = new Map<string, Source>();
  private layers: Layer[] = [];
  private parsedStyle: ParsedStyle | null = null;
  /**
   * Track layers that have already warned about invalid geometry types to avoid spamming the console.
   */
  private warnedLayers: Set<string> = new Set<string>();
  /**
   * Track sources that have already warned about issues (e.g., multiple tile URLs) to avoid spamming the console.
   */
  private warnedSources: Set<string> = new Set<string>();
  /**
   * TileJSON plugin instance for fetching and parsing TileJSON sources.
   * Initialized in constructor.
   */
  private tileJsonPlugin: TileJsonPlugin;
  /**
   * Whether the TileJsonPlugin was created internally (should be disposed).
   */
  private ownsTileJsonPlugin: boolean;
  private view?: ThreeView;
  /**
   * Style overrides to merge with the base style.
   * Can be used to inject font configuration via font-faces.
   */
  private readonly overrides?: Partial<StyleSpecification>;
  /**
   * Whether to force MapLibre's FOV (field of view) when applying camera.
   * When true, uses MapLibre's fixed FOV of ~36.87° for camera calculations.
   * When false or undefined, uses Navara's default FOV.
   */
  private readonly forceMapLibreFov?: boolean;
  /**
   * Style engine for evaluating MapLibre expressions.
   */
  private readonly engine = new RustStyleEngine();
  /**
   * The `{ key: value }` map `["global-state", key]` reads: the defaults of
   * the style's root `state`.
   */
  private globalState: Record<string, unknown> = {};
  /**
   * Last camera zoom level. Used to detect zoom changes that require feature re-evaluation.
   * undefined when not yet initialized.
   */
  private lastZoom: number | undefined = undefined;
  /**
   * Minimum zoom change to trigger feature re-evaluation.
   * Features are re-evaluated when zoom changes by more than this threshold.
   */
  private static readonly ZOOM_CHANGE_THRESHOLD = 0.1;
  /**
   * Zoom change listener function reference for cleanup in destroy.
   */
  private zoomChangeListener?: () => void;
  /**
   * Camera ready listener function reference for cleanup in destroy.
   * Listens for frustumChanged event to apply camera position when ready.
   */
  private cameraReadyListener?: () => void;
  /**
   * Cancels the pending {@link placeCameraOnTerrain}: aborted by `dispose()`
   * and when the camera moves before the terrain height arrives.
   */
  private terrainPlacement?: AbortController;
  /**
   * Layers that have zoom-dependent expressions (filter, paint, or layout).
   * Only these layers need to be updated when zoom changes.
   */
  private zoomDependentLayers = new Set<Layer>();
  /**
   * Layers whose only zoom dependency is `minzoom`/`maxzoom`. They are
   * re-evaluated only when the zoom crosses into or out of their range.
   */
  private zoomRangeLayers = new Map<Layer, StyleLayer>();
  /**
   * Layers with a layer-level property that follows zoom (a symbol layer's
   * alignment, line height, ...; a color-relief layer's opacity or resampling), with
   * what is needed to rebuild their description and the last one applied,
   * serialized without its source.
   */
  private zoomFollowingLayers = new Map<
    Layer,
    {
      styleLayer: StyleLayer;
      source: Source;
      fontFamily: string | undefined;
      rank: number;
      appliedMaterials: string;
    }
  >();
  /**
   * Background layer handler for evaluating and applying background colors.
   */
  private backgroundHandler?: BackgroundHandler;
  /** The Navara layer of each style layer that has one, by style layer id. */
  private styleLayerEntries = new Map<string, StyleLayerEntry>();
  /** By style layer id. */
  private featureLayers = new Map<string, FeatureLayerState>();

  /**
   * Create a new MapLibre Style plugin.
   *
   * @param style - MapLibre Style JSON specification or URL
   * @param options - Plugin options
   * @param options.overrides - Optional partial style overrides to merge with the base style.
   *                            Use fontFamilyToStyleOverrides([...fonts]) or fetchFontStyleOverrides() to inject font configuration.
   * @param options.tileJsonPlugin - Optional TileJsonPlugin instance. If not provided, a new one will be created internally and disposed when this plugin is disposed.
   * @param options.forceMapLibreFov - When true, forces MapLibre's FOV (~36.87°) for camera calculations. When false or undefined, uses Navara's default FOV.
   *
   * @example
   * ```ts
   * // With font configuration
   * const plugin = new MapLibreStylePlugin(style, {
   *   overrides: await fetchFontStyleOverrides("Open Sans", "https://fonts.googleapis.com/..."),
   * });
   * ```
   *
   * @example
   * ```ts
   * // With custom TileJsonPlugin
   * const plugin = new MapLibreStylePlugin(style, {
   *   overrides: fontOverrides,
   *   tileJsonPlugin: new TileJsonPlugin(),
   * });
   * ```
   */
  constructor(
    private readonly style: string | StyleSpecification,
    options?: MapLibreStylePluginOptions,
  ) {
    super();
    this.overrides = options?.overrides;
    this.tileJsonPlugin = options?.tileJsonPlugin ?? new TileJsonPlugin();
    this.ownsTileJsonPlugin = !options?.tileJsonPlugin;
    this.forceMapLibreFov = options?.forceMapLibreFov;
  }

  /**
   * Merge style overrides into base style.
   * Returns a new merged style object without mutating the input.
   * Currently supports font-faces; can be extended for other properties in the future.
   *
   * @param baseStyle - A validated style object (not a string or primitive)
   * @param overrides - Partial style specification to merge in
   */
  private mergeStyleOverrides(
    baseStyle: StyleSpecification,
    overrides: Partial<StyleSpecification>,
  ): StyleSpecification {
    // Create a shallow copy of the base style
    const mergedStyle = { ...baseStyle };

    // Merge font-faces into a new object
    if (overrides["font-faces"]) {
      mergedStyle["font-faces"] = {
        ...baseStyle["font-faces"],
        ...overrides["font-faces"],
      };
    }

    // TODO: Add support for other override properties here
    // if (overrides.sources) { mergedStyle.sources = { ...baseStyle.sources, ...overrides.sources }; }
    // if (overrides.layers) { mergedStyle.layers = [...baseStyle.layers, ...overrides.layers]; }

    return mergedStyle;
  }

  /**
   * Get font family name for a layer.
   * Reads from layer's text-font property if it's a symbol layer, otherwise returns first available font.
   */
  private getFontFamilyForLayer(styleLayer: StyleLayer): string | undefined {
    const fontFaces = this.parsedStyle?.["font-faces"];
    if (!fontFaces) {
      return undefined;
    }

    // For symbol layers, try to use text-font property
    const textFont = resolveTextFont(styleLayer, this.engine);
    if (textFont) {
      // text-font can be a string (constant), array (for fallback), or an
      // expression that reads the feature or the zoom
      if (typeof textFont === "string") {
        // Single font name - use it if available
        if (fontFaces[textFont]) {
          return textFont;
        }
      } else if (
        Array.isArray(textFont) &&
        textFont.every((v) => typeof v === "string") &&
        textFont.some((v) => fontFaces[v])
      ) {
        // Array of font names with at least one matching an available font.
        // This distinguishes fallback lists from expression arrays (e.g., ["case", ...])
        // where operator names could coincide with font keys.
        for (const fontName of textFont) {
          if (fontFaces[fontName]) {
            return fontName;
          }
        }
      }
      // A layer has a single font, chosen when it is built, so an expression
      // that reads the feature or the zoom falls back to the first font.
    }

    // Fall back to first available font
    return Object.keys(fontFaces)[0];
  }

  /**
   * Register fonts from style font-faces with the view.
   * Converts MapLibre font-face format to Navara FontFamily format.
   */
  private registerFontsFromStyle(view: ThreeView): void {
    const fontFaces = this.parsedStyle?.["font-faces"];
    if (!fontFaces) {
      return;
    }

    const fontFamilies = convertFontFacesToFontFamilies(fontFaces);
    for (const fontFamily of fontFamilies) {
      view.addFontFamily(fontFamily);
    }
  }

  /**
   * Whether a layer-level property of the layer follows zoom, so its
   * description is rebuilt as the zoom changes.
   */
  private static layerFollowsZoom(styleLayer: StyleLayer): boolean {
    return (
      symbolLayerFollowsZoom(styleLayer) ||
      colorReliefLayerFollowsZoom(styleLayer) ||
      heatmapLayerFollowsZoom(styleLayer) ||
      hillshadeLayerFollowsZoom(styleLayer) ||
      rasterLayerFollowsZoomRange(styleLayer)
    );
  }

  /**
   * Check if a layer has any zoom-dependent expressions in filter, paint, or layout.
   */
  private static layerUsesZoom(layer: StyleLayer): boolean {
    // Check filter
    if ("filter" in layer && layer.filter && expressionUsesZoom(layer.filter)) {
      return true;
    }

    // Check paint properties
    if ("paint" in layer && layer.paint) {
      for (const value of Object.values(layer.paint)) {
        if (expressionUsesZoom(value)) {
          return true;
        }
      }
    }

    // Check layout properties
    if ("layout" in layer && layer.layout) {
      for (const value of Object.values(layer.layout)) {
        if (expressionUsesZoom(value)) {
          return true;
        }
      }
    }

    return false;
  }

  async init(view: ThreeView, ctx: ViewContext): Promise<void> {
    // Save view reference for camera zoom access
    this.view = view;

    // Step 0: Fetch and parse style FIRST, before initializing any resources
    // This way, if style parsing fails, we don't leak listeners or child plugin state
    let styleData: unknown;
    if (typeof this.style === "string") {
      // Fetch style from URL
      try {
        const response = await fetch(this.style);
        if (!response.ok) {
          throw new Error(
            `Failed to fetch style from ${this.style}: ${response.status} ${response.statusText}`,
          );
        }
        styleData = await response.json();
      } catch (err) {
        console.error("Failed to load MapLibre Style from URL:", err);
        throw err;
      }
    } else {
      styleData = this.style;
    }

    // Validate that styleData is a plain object before merging
    if (
      typeof styleData !== "object" ||
      styleData === null ||
      Array.isArray(styleData)
    ) {
      throw new Error(`Invalid style data: expected a style object`);
    }

    // Merge overrides into style before parsing
    if (this.overrides) {
      styleData = this.mergeStyleOverrides(
        styleData as StyleSpecification,
        this.overrides,
      );
    }

    try {
      // Parse and validate the merged style
      const validated = validateAndMigrateStyle(styleData);
      // setPaintProperty replaces layers in this array; the caller's stays.
      this.parsedStyle = { ...validated, layers: [...validated.layers] };
      this.globalState = Object.fromEntries(
        Object.entries(this.parsedStyle.state ?? {}).map(([key, schema]) => [
          key,
          schema?.default ?? null,
        ]),
      );
      this.engine.setGlobalState(this.globalState);

      // Check if style uses glyphs (not supported)
      const hasFontFaces = this.parsedStyle["font-faces"];
      if (this.parsedStyle.glyphs) {
        console.warn(
          "MapLibre Style uses 'glyphs' for font rendering, which is not supported by Navara. " +
            (hasFontFaces
              ? `Text will use fonts from font-faces instead.`
              : "Please provide font configuration via style overrides to enable text rendering. " +
                "Example: new MapLibreStylePlugin(style, { overrides: await fetchFontStyleOverrides('Open Sans', 'https://fonts.googleapis.com/...') })"),
        );
      }
    } catch (err) {
      console.error("Failed to parse MapLibre style:", err);
      throw err;
    }

    // Now that style parsing succeeded, initialize resources that need cleanup
    // Initialize TileJsonPlugin for TileJSON source support
    await this.tileJsonPlugin.init(view, ctx);

    // Register fonts from style font-faces
    this.registerFontsFromStyle(view);

    // Step 1: Initialize background handler
    this.backgroundHandler = new BackgroundHandler(
      this.engine,
      this.parsedStyle,
    );

    // Step 2: Apply initial background (set globe color)
    // Use current camera zoom, or default to 0 if not yet available
    const initialZoom = view.getZoomLevel(MAPLIBRE_TILE_SIZE) ?? 0;
    this.backgroundHandler.apply(view, initialZoom);

    // Step 3: Set up zoom change detection for re-evaluating features
    // IMPORTANT: Must be called AFTER backgroundHandler is initialized to avoid race conditions
    this.setupZoomChangeDetection(view);

    // Step 4: Add all sources first
    for (const [sourceId, sourceSpec] of Object.entries(
      this.parsedStyle.sources,
    )) {
      try {
        await this.addStyleSource(view, sourceId, sourceSpec);
      } catch (err) {
        console.error(`Failed to add source "${sourceId}":`, err);
        // Continue loading other sources
      }
    }

    // Step 5: Add layers that reference the sources
    for (const [rank, styleLayer] of this.parsedStyle.layers.entries()) {
      try {
        this.addStyleLayer(view, styleLayer, rank);
      } catch (err) {
        console.error(`Failed to add layer "${styleLayer.id}":`, err);
        // Continue loading other layers
      }
    }

    // Step 6: Add terrain if specified
    if (this.parsedStyle.terrain) {
      try {
        this.addStyleTerrain(view, this.parsedStyle.terrain);
      } catch (err) {
        console.error("Failed to add terrain:", err);
        // Continue without terrain
      }
    }

    // Step 7: Set FOV and apply camera position from style
    this.setupCameraFromStyle(view);
  }

  /**
   * Initialize camera FOV and position from style root properties once the
   * camera is ready.
   *
   * Camera readiness detection:
   * - Uses getZoomLevel() !== undefined as a proxy for "camera ready"
   * - getZoomLevel() requires: FOV, viewport height, camera position, and WASM initialized
   * - Returns undefined when any of these resources are unavailable
   * - When ready, frustumChanged event indicates FOV/viewport are initialized
   * - Listener is invoked immediately after registration to catch already-ready state
   *
   * With terrain and no `centerAltitude`, the center is then moved onto the
   * terrain once its height is known (see {@link placeCameraOnTerrain}).
   */
  private setupCameraFromStyle(view: ThreeView): void {
    // MapLibre uses a fixed FOV of 0.6435011087932844 radians (≈36.87°)
    const MAPLIBRE_FOV_RAD = 0.6435011087932844;

    const listener = () => {
      if (view.getZoomLevel(MAPLIBRE_TILE_SIZE) === undefined) return;
      view.camera.off("frustumChanged", listener);
      this.cameraReadyListener = undefined;

      const fovRad = this.forceMapLibreFov ? MAPLIBRE_FOV_RAD : undefined;
      if (fovRad !== undefined) {
        view.camera.fov = radianToDegree(fovRad);
      }
      const camera = this.resolveStyleCamera(view, fovRad);
      if (!camera) return;
      const terrain = this.parsedStyle?.terrain;
      const terrainSource = terrain && this.sources.get(terrain.source);
      if (terrainSource && this.parsedStyle?.centerAltitude === undefined) {
        void this.placeCameraOnTerrain(view, camera, terrainSource);
      } else {
        view.setCamera(camera);
      }
    };

    this.cameraReadyListener = listener;
    view.camera.on("frustumChanged", listener);

    // Invoke immediately to catch already-ready state (avoid missing fired events)
    listener();
  }

  /**
   * Set the style camera, then move its center onto the terrain, as MapLibre
   * places the center by default (`centerClampedToGround`): `zoom` is then
   * the distance from the ground, not from sea level, which matters where
   * the ground is high. The height comes from the most detailed DEM tile
   * under the center and includes the terrain exaggeration, like MapLibre's.
   *
   * The camera is set at sea level first, so the style view shows without
   * waiting for the DEM. It moves once more, when the height arrives, unless
   * the camera has moved since (the user or the app took over) or the
   * plugin was disposed; either cancels the sampling. If the height cannot
   * be sampled (no DEM tile under the center, a failed request), the center
   * stays at sea level.
   *
   * @param camera - The style camera from {@link resolveStyleCamera}
   */
  private async placeCameraOnTerrain(
    view: ThreeView,
    camera: CameraPosition,
    terrainSource: Source,
  ): Promise<void> {
    view.setCamera(camera);

    this.terrainPlacement?.abort();
    const placement = new AbortController();
    this.terrainPlacement = placement;
    const { signal } = placement;
    // The engine applies `setCamera` on the next frame and reports it as one
    // `move` + `moveend`; any `move` after that moveend is someone else's.
    let applied = false;
    const onMoveEnd = () => {
      applied = true;
    };
    const onMove = () => {
      if (applied) placement.abort();
    };
    view.camera.on("move", onMove);
    view.camera.on("moveend", onMoveEnd);

    const { lng = 0, lat = 0 } = camera;
    let height: number | undefined;
    try {
      const [sample] = await view.sampleTerrainMostDetailed(
        terrainSource,
        [{ lng, lat }],
        { signal },
      );
      height = sample?.height;
    } catch (err) {
      if (!signal.aborted) {
        console.warn(
          "Failed to sample the terrain under the style center:",
          err,
        );
      }
    } finally {
      view.camera.off("move", onMove);
      view.camera.off("moveend", onMoveEnd);
      if (this.terrainPlacement === placement)
        this.terrainPlacement = undefined;
    }
    if (signal.aborted || !height) return;
    view.setCamera({ ...camera, height });
  }

  /**
   * Helper to add a tile source with TileJSON or direct tiles URL support.
   * Handles both `url` (TileJSON) and `tiles` (direct URL array) fields.
   *
   * The style's `scheme` is forwarded for raster sources only, since the
   * engine's vector-tile source has no `tms` option.
   */
  private async addTileSource(
    view: ThreeView,
    sourceId: string,
    sourceSpec: {
      url?: unknown;
      tiles?: unknown;
      minzoom?: number;
      maxzoom?: number;
      scheme?: unknown;
    },
    tileJsonDesc: Partial<Parameters<TileJsonPlugin["addSource"]>[0]> & {
      type: "raster-tile" | "vector-tile" | "raster-dem";
    },
    directTilesDesc: Partial<Parameters<typeof view.addSource>[0]> & {
      type: "raster-tile" | "vector-tile" | "raster-dem";
    },
    sourceTypeName: string,
  ): Promise<Source | null> {
    const tms =
      tileJsonDesc.type === "raster-tile" && sourceSpec.scheme === "tms";
    if (typeof sourceSpec.url === "string") {
      return await this.tileJsonPlugin.addSource({
        ...tileJsonDesc,
        url: sourceSpec.url,
        id: sourceId,
        minzoom: sourceSpec.minzoom,
        maxzoom: sourceSpec.maxzoom,
        // Overrides the TileJSON document's own scheme only when the style sets one
        ...(tileJsonDesc.type === "raster-tile" &&
          (sourceSpec.scheme === "tms" || sourceSpec.scheme === "xyz") && {
            scheme: sourceSpec.scheme,
          }),
      });
    } else if (
      Array.isArray(sourceSpec.tiles) &&
      sourceSpec.tiles.length > 0 &&
      typeof sourceSpec.tiles[0] === "string"
    ) {
      // Warn if multiple tile URLs are provided (Navara only supports one)
      // Use warnedSources to deduplicate warnings on re-init or reload
      if (sourceSpec.tiles.length > 1 && !this.warnedSources.has(sourceId)) {
        console.warn(
          `${sourceTypeName} source "${sourceId}" has ${sourceSpec.tiles.length} tile URLs. ` +
            `Only the first URL will be used. Navara currently supports single tile URL per source. ` +
            `Multiple URLs are typically used for load spreading, which is not yet supported.`,
        );
        this.warnedSources.add(sourceId);
      }
      // Direct tiles array - use first URL
      return view.addSource({
        ...directTilesDesc,
        id: sourceId,
        url: sourceSpec.tiles[0],
        minZoom: sourceSpec.minzoom,
        maxZoom: sourceSpec.maxzoom,
        ...(tms && { tms: true }),
      } as Parameters<typeof view.addSource>[0]);
    } else {
      console.warn(
        `${sourceTypeName} source "${sourceId}" missing both "tiles" array and "url" field. ` +
          `Add "tiles": ["https://.../{z}/{x}/{y}..."] or "url": "https://.../tiles.json".`,
      );
      return null;
    }
  }

  /**
   * Add terrain from MapLibre Style specification.
   * Note: Elevation decoder must be configured on the source in advance,
   * as MapLibre Style Spec doesn't include decoder configuration.
   */
  private addStyleTerrain(
    view: ThreeView,
    terrain: ParsedStyle["terrain"],
  ): void {
    if (!terrain) return;

    // Get the terrain source
    const source = this.sources.get(terrain.source);
    if (!source) {
      throw new Error(`Terrain source "${terrain.source}" not found`);
    }

    // MapLibre renders an elevation `h` at `h * exaggeration`, which is
    // Navara's exaggeration around the default relative height of 0.
    const layer = view.addLayer({
      type: "terrain",
      source,
      terrain: { exaggeration: terrain.exaggeration ?? 1 },
    });
    this.layers.push(layer);
  }

  /**
   * Set up zoom change detection to trigger feature re-evaluation.
   * When zoom changes significantly (> ZOOM_CHANGE_THRESHOLD), all layers are updated
   * to re-evaluate zoom-dependent expressions with the new zoom value.
   */
  private setupZoomChangeDetection(view: ThreeView): void {
    // Create and store listener function for later removal in destroy()
    this.zoomChangeListener = () => {
      const currentZoom = view.getZoomLevel(MAPLIBRE_TILE_SIZE);

      // Skip if zoom is not available yet (camera not fully initialized)
      if (currentZoom === undefined) return;

      // Initialize lastZoom on first valid zoom value
      if (this.lastZoom === undefined) {
        this.lastZoom = currentZoom;
        if (this.backgroundHandler?.needsZoomUpdate()) {
          this.backgroundHandler.apply(view, currentZoom);
        }
        this.refreshZoomFollowingLayers(currentZoom);
        // On initial zoom, also update zoom-dependent features. Range-only
        // layers too: features evaluated before the camera was ready used
        // zoom 0.
        for (const layer of this.zoomDependentLayers) {
          layer.forceUpdate();
        }
        for (const layer of this.zoomRangeLayers.keys()) {
          layer.forceUpdate();
        }
        return;
      }

      const zoomDelta = Math.abs(currentZoom - this.lastZoom);

      // If zoom changed significantly, trigger feature re-evaluation
      if (zoomDelta > MapLibreStylePlugin.ZOOM_CHANGE_THRESHOLD) {
        const previousZoom = this.lastZoom;
        this.lastZoom = currentZoom;

        for (const [layer, styleLayer] of this.zoomRangeLayers) {
          if (
            inZoomRange(styleLayer, previousZoom) !==
            inZoomRange(styleLayer, currentZoom)
          ) {
            layer.forceUpdate();
          }
        }

        if (this.backgroundHandler?.needsZoomUpdate()) {
          this.backgroundHandler.apply(view, currentZoom);
        }
        this.refreshZoomFollowingLayers(currentZoom);

        // Trigger re-evaluation only on layers with zoom-dependent expressions
        for (const layer of this.zoomDependentLayers) {
          layer.forceUpdate();
        }
        // and on layers whose running transitions start from such a value
        const now = performance.now();
        for (const state of this.featureLayers.values()) {
          if (this.zoomDependentLayers.has(state.layer)) continue;
          const running = runningTransitions(state.transitions, now);
          if (running.some(([, t]) => t.fromFollowsZoom)) {
            state.layer.forceUpdate();
          }
        }
      }
    };

    // Register the listener on multiple camera events to catch all zoom changes:
    // - move: camera position changes during drag/pan
    // - moveend: camera stops moving (catches idle startup and instantaneous setCamera)
    // - frustumChanged: FOV or viewport size changes
    view.camera.on("move", this.zoomChangeListener);
    view.camera.on("moveend", this.zoomChangeListener);
    view.camera.on("frustumChanged", this.zoomChangeListener);
  }

  /**
   * Re-evaluate the layer-level properties that follow zoom and apply them
   * with `layer.update()`, only for layers whose materials changed (e.g. a
   * `step` crossing), since each symbol update re-lays out the layer's labels
   * and each color-relief update re-composites its tiles.
   */
  private refreshZoomFollowingLayers(zoom: number): void {
    for (const [layer, entry] of this.zoomFollowingLayers) {
      const layerDesc = toLayerDescription(
        entry.source,
        entry.styleLayer,
        entry.fontFamily,
        this.engine,
        zoom,
        entry.rank,
        this.parsedStyle?.sprite,
      );
      if (!layerDesc) continue;
      const materials = serializeMaterials(layerDesc);
      if (materials === entry.appliedMaterials) continue;
      entry.appliedMaterials = materials;
      layer.update(layerDesc);
      const applied = this.styleLayerEntries.get(entry.styleLayer.id);
      if (!applied) throw new Error(`No entry for "${entry.styleLayer.id}"`);
      applied.description = layerDesc;
    }
  }

  /**
   * Add a MapLibre Style source to the Navara view.
   */
  private async addStyleSource(
    view: ThreeView,
    sourceId: string,
    sourceSpec: ParsedStyle["sources"][string],
  ): Promise<void> {
    if (sourceSpec.type === "geojson") {
      // Handle both inline GeoJSON data and URL-based sources. `lineMetrics`
      // keeps the progress a `line-gradient` reads.
      const lineMetrics = sourceSpec.lineMetrics === true;
      // `buffer` only when the style sets it: unset, Navara's per-layer
      // default keeps MapLibre's line caps whole across tile edges without
      // the memory MapLibre's 128 costs fill-only sources. The engine clamps
      // it to 0-512.
      const { buffer } = sourceSpec;
      const options =
        buffer === undefined ? { lineMetrics } : { lineMetrics, buffer };
      const source =
        typeof sourceSpec.data === "string"
          ? view.addSource({
              type: "geojson",
              url: sourceSpec.data,
              ...options,
            })
          : view.addSource({
              type: "geojson",
              data: sourceSpec.data,
              ...options,
            });
      this.sources.set(sourceId, source);
    } else if (sourceSpec.type === "raster") {
      // Raster tile source (e.g., satellite imagery, basemaps)
      const source = await this.addTileSource(
        view,
        sourceId,
        sourceSpec,
        { type: "raster-tile" },
        { type: "raster-tile" },
        "Raster",
      );
      if (!source) return;
      this.sources.set(sourceId, source);
    } else if (sourceSpec.type === "raster-dem") {
      // Raster DEM source (for terrain/hillshade)
      const encodingRaw = sourceSpec.encoding || "mapbox";

      // Validate encoding and narrow type
      if (encodingRaw !== "terrarium" && encodingRaw !== "mapbox") {
        console.warn(
          `Raster-DEM source ${sourceId} has encoding="${encodingRaw}" which is not supported. ` +
            `Supported values: "terrarium", "mapbox". Skipping source.`,
        );
        return;
      }

      // Type is now narrowed to "terrarium" | "mapbox" by the validation above
      const encoding: "terrarium" | "mapbox" = encodingRaw;

      const elevationDecoder =
        encoding === "terrarium"
          ? TERRARIUM_ELEVATION_DECODER()
          : MAPBOX_ELEVATION_DECODER();

      const source = await this.addTileSource(
        view,
        sourceId,
        sourceSpec,
        { type: "raster-dem", tileSize: sourceSpec.tileSize, encoding },
        { type: "raster-dem", elevationDecoder, tileSize: sourceSpec.tileSize },
        "Raster-DEM",
      );
      if (!source) return;
      this.sources.set(sourceId, source);
    } else if (sourceSpec.type === "vector") {
      // Vector tile source (MVT)
      const source = await this.addTileSource(
        view,
        sourceId,
        sourceSpec,
        { type: "vector-tile" },
        { type: "vector-tile" },
        "Vector",
      );
      if (!source) return;
      this.sources.set(sourceId, source);
    } else {
      console.warn(
        `Unsupported source type: ${(sourceSpec as { type: string }).type}`,
      );
    }
  }

  /**
   * Supported layer types that require a source.
   */
  private static readonly SUPPORTED_LAYER_TYPES = new Set([
    "fill",
    "fill-extrusion",
    "line",
    "circle",
    "heatmap",
    "symbol",
    "raster",
    "hillshade",
    "color-relief",
    "background",
  ]);

  /**
   * Add a MapLibre Style layer to the Navara view. `rank` is its index in the
   * style: MapLibre places symbols from the top-most layer down.
   */
  private addStyleLayer(
    view: ThreeView,
    styleLayer: StyleLayer,
    rank: number,
  ): void {
    if (!this.parsedStyle) {
      throw new Error("Style not parsed yet");
    }

    // Skip layers with visibility: "none"
    if (!isLayerVisible(styleLayer, this.engine)) {
      return;
    }

    // Check if layer has a source
    if (!("source" in styleLayer) || !styleLayer.source) {
      // Background layers don't have sources - they're handled via applyBackgroundColor
      if (styleLayer.type === "background") {
        // Background is already applied in init() (via applyBackgroundColor), skip layer processing
        return;
      }
      // Other supported layer types require a source - this is a configuration error
      if (MapLibreStylePlugin.SUPPORTED_LAYER_TYPES.has(styleLayer.type)) {
        throw new Error(
          `Layer "${styleLayer.id}": Layer type "${styleLayer.type}" requires a source`,
        );
      }
      // Unsupported layer types without source (sky, fog, etc.) - warn and skip
      console.warn(
        `Layer "${styleLayer.id}": Unsupported layer type "${styleLayer.type}" (no source). Skipping layer.`,
      );
      return;
    }

    // Get the source for this layer
    const source = this.sources.get(styleLayer.source);
    if (!source) {
      // Supported layer types with missing source reference - this is a configuration error
      if (MapLibreStylePlugin.SUPPORTED_LAYER_TYPES.has(styleLayer.type)) {
        throw new Error(
          `Layer "${styleLayer.id}": Source "${styleLayer.source}" not found`,
        );
      }
      // Unsupported layer types - warn and skip
      console.warn(
        `Layer "${styleLayer.id}": Unsupported layer type "${styleLayer.type}". Skipping layer.`,
      );
      return;
    }

    // Create layer description
    // Get font family name from layer's text-font or fall back to first available font
    const fontFamily = this.getFontFamilyForLayer(styleLayer);
    const layerDesc = this.buildLayerDescription(
      styleLayer,
      source,
      fontFamily,
      rank,
      view.getZoomLevel(MAPLIBRE_TILE_SIZE),
    );

    // Skip unsupported layers (toLayerDescription returns null for unsupported types)
    if (!layerDesc) {
      return;
    }

    // Add layer
    const layer = view.addLayer(layerDesc);
    this.layers.push(layer);
    this.styleLayerEntries.set(styleLayer.id, {
      layer,
      source,
      fontFamily,
      rank,
      description: layerDesc,
    });

    if (MapLibreStylePlugin.layerFollowsZoom(styleLayer)) {
      this.zoomFollowingLayers.set(layer, {
        styleLayer,
        source,
        fontFamily,
        rank,
        appliedMaterials: serializeMaterials(layerDesc),
      });
    }

    // Set up feature evaluation for vector layers
    if (
      styleLayer.type === "fill" ||
      styleLayer.type === "fill-extrusion" ||
      styleLayer.type === "line" ||
      styleLayer.type === "circle" ||
      styleLayer.type === "heatmap" ||
      styleLayer.type === "symbol"
    ) {
      this.setupFeatureEvaluation(layer, styleLayer);
    }
  }

  /** The description of a style layer's Navara layer at `zoom`. */
  private buildLayerDescription(
    styleLayer: StyleLayer,
    source: Source,
    fontFamily: string | undefined,
    rank: number,
    zoom: number | undefined,
  ): LayerDescription | null {
    const layerDesc = toLayerDescription(
      source,
      styleLayer,
      fontFamily,
      this.engine,
      zoom,
      rank,
      this.parsedStyle?.sprite,
    );
    // A gradient depends on the layer's source, which the description does
    // not see.
    if (
      layerDesc?.type === "vector" &&
      layerDesc.polyline &&
      "source" in styleLayer
    ) {
      const gradient = toLineGradient(
        styleLayer,
        this.parsedStyle?.sources[styleLayer.source],
        this.globalState,
      );
      if (gradient) layerDesc.polyline.gradient = gradient;
    }
    return layerDesc;
  }

  /**
   * Track `layer` for re-evaluation on zoom changes: every step when an
   * expression of the style layer reads the zoom, only when the zoom crosses
   * the range when only `minzoom`/`maxzoom` depend on it.
   */
  private classifyZoomDependency(layer: Layer, styleLayer: StyleLayer): void {
    this.zoomDependentLayers.delete(layer);
    this.zoomRangeLayers.delete(layer);
    if (MapLibreStylePlugin.layerUsesZoom(styleLayer)) {
      this.zoomDependentLayers.add(layer);
    } else if (hasZoomRange(styleLayer)) {
      this.zoomRangeLayers.set(layer, styleLayer);
    }
  }

  /**
   * Set up feature evaluation callbacks for a layer.
   * This is where we bridge MapLibre expressions to Navara's evaluator API.
   */
  private setupFeatureEvaluation(layer: Layer, styleLayer: StyleLayer): void {
    this.classifyZoomDependency(layer, styleLayer);

    // MapLibre keeps a GeoJSON feature id only as an integer (see
    // toMapLibreGeoJsonId); vector tile ids are integers already.
    const sourceId = "source" in styleLayer ? styleLayer.source : undefined;
    const geoJsonSource =
      typeof sourceId === "string" &&
      this.parsedStyle?.sources[sourceId]?.type === "geojson";

    // Determine MapLibre feature geometry type for expression evaluation
    // This is the GeoJSON geometry type used in MapLibre expressions (e.g., ["geometry-type"])
    // Symbol layers placed along lines only consume line geometry (see toLayerDescription).
    const featureGeometryType =
      styleLayer.type === "fill" || styleLayer.type === "fill-extrusion"
        ? "Polygon"
        : styleLayer.type === "line" ||
            getSymbolPlacement(styleLayer, this.engine) !== "point"
          ? "LineString"
          : "Point";

    // Create base filter function from styleLayer.filter expression
    let baseFilterFn: (ctx: {
      properties: Record<string, unknown> | undefined;
      featureId?: string | number;
      zoom?: number;
    }) => boolean;

    try {
      baseFilterFn =
        "filter" in styleLayer && styleLayer.filter
          ? this.engine.createFilter(
              styleLayer.filter,
              styleLayer.type,
              featureGeometryType,
            )
          : () => true;
    } catch (err) {
      console.error(
        `Layer "${styleLayer.id}": Invalid filter expression. Skipping layer.`,
        err,
      );
      baseFilterFn = () => false;
    }

    // Wrap filter with zoom range check if minzoom/maxzoom are specified
    // This controls layer visibility based on zoom level
    const filterFn = (ctx: {
      properties: Record<string, unknown> | undefined;
      featureId?: string | number;
      zoom?: number;
    }) => {
      // Check layer minzoom/maxzoom (controls entire layer visibility)
      if (!inZoomRange(styleLayer, ctx.zoom ?? 0)) return false;

      // Then apply the style filter expression
      return baseFilterFn(ctx);
    };

    // Paint evaluators and the style layer are replaced by setPaintProperty.
    const state: FeatureLayerState = {
      layer,
      styleLayer,
      featureGeometryType,
      paintEvaluators: createPaintEvaluators(
        styleLayer,
        this.engine,
        featureGeometryType,
      ),
      transitions: new Map(),
    };
    this.featureLayers.set(styleLayer.id, state);

    // Create layout property evaluators (for symbol and line layers)
    const layoutEvaluators = createLayoutEvaluators(
      styleLayer,
      this.engine,
      featureGeometryType,
    );
    const hasLayoutEvaluators = Object.keys(layoutEvaluators).length > 0;

    /**
     * Evaluate layout properties for symbol and line layers. For symbol
     * layers, only the properties needed for the current rendering mode
     * (meshGeometryType) are evaluated.
     */
    const evaluateLayoutProperties = (
      ctx: {
        properties: Record<string, unknown> | undefined;
        featureId?: string | number;
      },
      meshGeometryType: string | undefined,
    ): Record<string, unknown> | undefined => {
      if (!hasLayoutEvaluators) {
        return undefined;
      }

      const layoutValues: Record<string, unknown> = {};

      // Icon properties (needed for billboard rendering)
      if (meshGeometryType === "billboard") {
        const iconProps = [
          "icon-image",
          "icon-size",
          "icon-rotate",
          "icon-anchor",
          "icon-offset",
          "symbol-sort-key",
        ];
        for (const key of iconProps) {
          const evalFn = layoutEvaluators[key];
          if (evalFn) {
            layoutValues[key] = evalFn(ctx);
          }
        }
      }

      // Text properties (needed for text rendering)
      if (meshGeometryType === "text") {
        const textProps = [
          "text-field",
          "text-size",
          "text-letter-spacing",
          "text-rotate",
          "text-transform",
          "text-anchor",
          "text-offset",
          "text-justify",
          // Not given spec-default evaluators: set only when the style does.
          "text-variable-anchor",
          "text-variable-anchor-offset",
          "text-radial-offset",
          "symbol-sort-key",
        ];
        for (const key of textProps) {
          const evalFn = layoutEvaluators[key];
          if (evalFn) {
            layoutValues[key] = evalFn(ctx);
          }
        }
      }

      // If meshGeometryType is undefined or other value, evaluate all (fallback for safety)
      if (meshGeometryType !== "billboard" && meshGeometryType !== "text") {
        for (const [key, evalFn] of Object.entries(layoutEvaluators)) {
          layoutValues[key] = evalFn(ctx);
        }
      }

      return layoutValues;
    };

    // Shared evaluation function for both featureCreated and featureUpdated
    const evaluateFeature = ({
      evaluator,
    }: {
      evaluator: FeatureEvaluator;
    }) => {
      // Get camera zoom once before evaluate to avoid recursive WASM borrowing
      // Use MapLibre tile size (512px) to match background layer zoom calculations
      const cameraZoom = this.view?.getZoomLevel(MAPLIBRE_TILE_SIZE) ?? 0;
      const now = performance.now();
      const running = runningTransitions(state.transitions, now);

      evaluator.evaluate(
        ({
          properties,
          featureId,
          meshGeomType: meshGeometryType,
        }: FeatureInfo) => {
          // Use camera zoom for all features (simpler than per-tile zoom)
          const ctx = {
            properties,
            featureId: geoJsonSource
              ? toMapLibreGeoJsonId(featureId)
              : featureId,
            zoom: cameraZoom,
          };

          // Check filter first
          if (!filterFn(ctx)) {
            return { show: false };
          }

          // Evaluate all paint properties
          const paintValues: Record<string, unknown> = {};
          for (const [key, evalFn] of Object.entries(state.paintEvaluators)) {
            try {
              paintValues[key] = evalFn(ctx);
            } catch (_err) {
              // Ignore evaluation errors for individual paint properties
            }
          }

          // Evaluate layout properties (for symbol and line layers)
          const layoutValues = evaluateLayoutProperties(ctx, meshGeometryType);

          // Convert to Navara's EvaluatedValue format
          // meshGeometryType is the Navara mesh type ("billboard" | "text" | "polygon" | ...)
          // used to determine which properties to apply when both icon and text are present
          const toResult = (values: Record<string, unknown>) =>
            toEvaluatedValue(
              state.styleLayer,
              values,
              layoutValues,
              meshGeometryType,
              this.warnedLayers,
              this.parsedStyle?.sprite,
            );
          const result = toResult(paintValues);
          if (running.length === 0 || result.show === false) return result;
          const transition = featureTransition(
            running,
            ctx,
            paintValues,
            result,
            toResult,
            now,
          );
          return transition ? { ...result, transition } : result;
        },
      );
    };

    // Register for both featureCreated and featureUpdated events
    layer.on("featureCreated", evaluateFeature);
    layer.on("featureUpdated", evaluateFeature);
  }

  /**
   * Set a paint property of a style layer, as MapLibre's
   * `map.setPaintProperty` does. A changed value of a property in
   * BLENDED_PAINT_PROPERTIES (the fill, extrusion, line, circle, text and
   * icon colors and opacities, `line-width`, `fill-extrusion-base` and
   * `-height`) blends from the value shown over the property's
   * `<name>-transition`, defaulting to the style's root `transition`
   * (300 ms), unless the old or the new value reads feature data; other
   * changes apply at once. A `<name>-transition`
   * name sets the timing of the property's later changes. `null` or
   * `undefined` resets the property to its default. A new value on a fill,
   * fill-extrusion, line, circle, heatmap or symbol layer re-evaluates every
   * loaded feature of the layer once.
   *
   * @param layerId - The `id` of the style layer
   * @param name - A paint property of the layer's type, or its `-transition`
   * @param value - A value or expression, as in a style
   */
  setPaintProperty(layerId: string, name: string, value: unknown): void {
    const style = this.parsedStyle;
    if (!style) {
      console.warn(
        `setPaintProperty("${layerId}", "${name}"): the style is not loaded.`,
      );
      return;
    }
    const index = style.layers.findIndex((l) => l.id === layerId);
    if (index < 0) {
      console.warn(`Cannot style non-existing layer "${layerId}".`);
      return;
    }
    const styleLayer = style.layers[index];
    const paint = (styleLayer.paint ?? {}) as Record<string, unknown>;
    const isTransition = name.endsWith(TRANSITION_SUFFIX);
    const property = isTransition
      ? name.slice(0, -TRANSITION_SUFFIX.length)
      : name;
    const spec = this.engine.getPaintSpec(styleLayer.type, property) as
      (PropertySpec & { transition?: boolean }) | undefined;
    if (!spec || (isTransition && !spec.transition)) {
      console.warn(
        `Layer "${layerId}": "${name}" is not a paint property of a ${styleLayer.type} layer.`,
      );
      return;
    }
    const given = unsetIfNull(value);
    const next =
      given === undefined
        ? undefined
        : this.migratePaintValue(styleLayer, name, given);
    if (next === null || sameStyleValue(paint[name], next)) return;

    const nextLayer = {
      ...styleLayer,
      paint: { ...paint, [name]: next },
    } as StyleLayer;
    style.layers[index] = nextLayer;
    if (isTransition) return;
    if (nextLayer.type === "line") markLineValuesChangeable(nextLayer);

    if (styleLayer.type === "background" && this.view) {
      this.backgroundHandler?.refreshLayers();
      this.backgroundHandler?.apply(
        this.view,
        this.view.getZoomLevel(MAPLIBRE_TILE_SIZE) ?? 0,
      );
      return;
    }

    const entry = this.styleLayerEntries.get(layerId);
    if (!entry) return;
    const zoom = this.view?.getZoomLevel(MAPLIBRE_TILE_SIZE);

    const before = entry.description;
    clearTimeout(entry.opaqueTimer);
    entry.opaqueTimer = undefined;
    let after = this.buildLayerDescription(
      nextLayer,
      entry.source,
      entry.fontFamily,
      entry.rank,
      zoom,
    );
    // An opacity blending back to 1 still draws translucent frames: the
    // opaque description waits for the layer's transitions to end.
    let opaque: LayerDescription | undefined;
    if (
      before.type === "vector" &&
      after?.type === "vector" &&
      before.polygon?.transparent &&
      after.polygon &&
      !after.polygon.transparent
    ) {
      opaque = after;
      after = {
        ...after,
        polygon: {
          ...after.polygon,
          transparent: true,
          depthPrePass: before.polygon.depthPrePass,
        },
      };
    }
    if (
      after &&
      serializeLayerDescription(before) !== serializeLayerDescription(after)
    ) {
      entry.layer.update(after);
      entry.description = after;
    }
    if (after && MapLibreStylePlugin.layerFollowsZoom(nextLayer)) {
      this.zoomFollowingLayers.set(entry.layer, {
        source: entry.source,
        fontFamily: entry.fontFamily,
        rank: entry.rank,
        styleLayer: nextLayer,
        appliedMaterials: serializeMaterials(after),
      });
    } else {
      this.zoomFollowingLayers.delete(entry.layer);
    }
    if (this.zoomRangeLayers.has(entry.layer)) {
      this.zoomRangeLayers.set(entry.layer, nextLayer);
    }

    const state = this.featureLayers.get(layerId);
    if (!state) return;
    this.classifyZoomDependency(state.layer, nextLayer);
    this.startTransition(state, nextLayer, property, spec, paint[property]);
    if (opaque) this.applyWhenTransitionsEnd(entry, state, opaque);
    state.styleLayer = nextLayer;
    state.paintEvaluators = createPaintEvaluators(
      nextLayer,
      this.engine,
      state.featureGeometryType,
    );
    state.layer.forceUpdate();
  }

  /**
   * Apply `description` to the layer once none of its transitions runs, now
   * when none does.
   */
  private applyWhenTransitionsEnd(
    entry: StyleLayerEntry,
    state: FeatureLayerState,
    description: LayerDescription,
  ): void {
    const now = performance.now();
    const running = runningTransitions(state.transitions, now);
    if (running.length === 0) {
      entry.layer.update(description);
      entry.description = description;
      return;
    }
    const end = Math.max(...running.map(([, t]) => t.end));
    entry.opaqueTimer = setTimeout(() => {
      entry.opaqueTimer = undefined;
      this.applyWhenTransitionsEnd(entry, state, description);
    }, end - now);
  }

  /**
   * A paint value given to setPaintProperty with legacy functions migrated
   * to expressions, or null after warning when it is not valid for the
   * property.
   */
  private migratePaintValue(
    styleLayer: StyleLayer,
    name: string,
    value: unknown,
  ): unknown {
    const layer = {
      id: styleLayer.id,
      type: styleLayer.type,
      ...("source" in styleLayer && { source: styleLayer.source }),
      paint: { [name]: value },
    };
    let migrated: unknown;
    let errors: string[];
    try {
      migrated = (
        migrate({
          version: 8,
          sources: this.parsedStyle?.sources ?? {},
          layers: [layer],
        } as StyleSpecification).layers[0] as {
          paint: Record<string, unknown>;
        }
      ).paint[name];
      errors = validateStyleMin
        .paintProperty({
          key: `layers.${styleLayer.id}.paint.${name}`,
          layerType: styleLayer.type,
          objectKey: name,
          value: migrated,
          styleSpec: v8,
          style: (this.parsedStyle ?? {}) as StyleSpecification,
        })
        .map((e: { message: string }) => e.message);
    } catch (err) {
      errors = [String(err)];
    }
    if (errors.length > 0) {
      console.warn(
        `Layer "${styleLayer.id}": invalid value for "${name}": ${errors.join(", ")}`,
      );
      return null;
    }
    return structuredClone(migrated);
  }

  /**
   * Start, replace or end the transition of `property` for a change from
   * `oldValue` to its value in `nextLayer`. A change to or from a value that
   * reads feature data applies at once.
   */
  private startTransition(
    state: FeatureLayerState,
    nextLayer: StyleLayer,
    property: string,
    spec: PropertySpec & { transition?: boolean },
    oldValue: unknown,
  ): void {
    const nextPaint = (nextLayer.paint ?? {}) as Record<string, unknown>;
    const oldExpr = oldValue ?? spec.default;
    const nextExpr = nextPaint[property] ?? spec.default;
    const now = performance.now();
    const previous = state.transitions.get(property);
    state.transitions.delete(property);
    if (
      !BLENDED_PAINT_PROPERTIES.has(property) ||
      expressionUsesFeatureData(oldExpr) ||
      expressionUsesFeatureData(nextExpr)
    ) {
      return;
    }
    const constant = (expr: unknown): PaintValueFn => {
      try {
        const fn = this.engine.createValueFn(
          expr as Parameters<RustStyleEngine["createValueFn"]>[0],
          spec,
          state.featureGeometryType,
        );
        return memoByZoom((ctx: EvaluationContext) => fn(ctx));
      } catch {
        return () => spec.default;
      }
    };
    const transition = startPaintTransition(
      previous,
      {
        value: state.paintEvaluators[property] ?? constant(oldExpr),
        followsZoom: expressionUsesZoom(oldExpr),
      },
      constant(nextExpr),
      resolveTransition(
        this.parsedStyle?.transition,
        nextPaint[`${property}${TRANSITION_SUFFIX}`] as
          { duration?: number; delay?: number } | undefined,
      ),
      now,
    );
    if (transition) state.transitions.set(property, transition);
  }

  /**
   * The style's camera merged over the current one, as MapLibre's
   * `jumpTo(style)` does: each root camera property the style sets replaces
   * the current value, and the rest are kept. Returns undefined when the style
   * sets none.
   *
   * - center: [lng, lat] of the target point; kept as the point under the camera
   * - zoom: Web Mercator zoom level (512 px tiles), converted to the
   *   camera-to-target distance
   * - centerAltitude: altitude of the target point in meters (defaults to 0;
   *   with terrain, the caller puts the center on the terrain instead)
   * - bearing → heading; pitch converted (MapLibre 0 = straight down,
   *   Navara -90 = straight down); roll unchanged
   *
   * @param view - ThreeView instance with a ready camera
   * @param fovRad - Optional FOV override in radians for zoom calculation
   */
  private resolveStyleCamera(
    view: ThreeView,
    fovRad?: number,
  ): CameraPosition | undefined {
    if (!this.parsedStyle) return undefined;
    const { center, zoom, centerAltitude, bearing, pitch, roll } =
      this.parsedStyle;
    if (
      [center, zoom, centerAltitude, bearing, pitch, roll].every(
        (v) => v === undefined,
      )
    ) {
      return undefined;
    }

    const current = view.camera.positionGeographic;
    const orientation = view.camera.orientation;
    const [lng, lat] = center ?? [current.lng, current.lat];
    const targetZoom = zoom ?? view.getZoomLevel(MAPLIBRE_TILE_SIZE) ?? 0;

    return {
      lng,
      lat,
      height: centerAltitude ?? 0,
      distance: zoomToCameraDistance(
        targetZoom,
        view,
        lat,
        MAPLIBRE_TILE_SIZE,
        fovRad,
      ),
      heading: bearing ?? orientation.heading,
      pitch:
        pitch !== undefined
          ? maplibrePitchToNavaraPitch(pitch)
          : orientation.pitch,
      roll: roll ?? orientation.roll,
    };
  }

  /**
   * Clean up all resources when the plugin is disposed.
   * Removes event listeners, deletes layers/sources, and disposes child plugins.
   * Call this method when removing the plugin to prevent memory leaks.
   */
  dispose(): void {
    // Clean up zoom change listener (registered on three events)
    if (this.view && this.zoomChangeListener) {
      this.view.camera.off("move", this.zoomChangeListener);
      this.view.camera.off("moveend", this.zoomChangeListener);
      this.view.camera.off("frustumChanged", this.zoomChangeListener);
      this.zoomChangeListener = undefined;
    }

    // Clean up camera ready listener
    if (this.view && this.cameraReadyListener) {
      this.view.camera.off("frustumChanged", this.cameraReadyListener);
      this.cameraReadyListener = undefined;
    }
    this.terrainPlacement?.abort();
    this.terrainPlacement = undefined;

    // Delete all layers (layers reference sources)
    for (const layer of this.layers) {
      layer.delete();
    }
    this.layers = [];

    // Delete all sources
    for (const source of this.sources.values()) {
      source.delete();
    }
    this.sources.clear();

    // Dispose TileJsonPlugin only if it was created internally
    if (this.ownsTileJsonPlugin) {
      this.tileJsonPlugin.dispose();
    }

    // Clear other state
    this.warnedLayers.clear();
    this.warnedSources.clear();
    this.zoomDependentLayers.clear();
    this.zoomRangeLayers.clear();
    this.zoomFollowingLayers.clear();
    for (const entry of this.styleLayerEntries.values()) {
      clearTimeout(entry.opaqueTimer);
    }
    this.styleLayerEntries.clear();
    this.featureLayers.clear();
    this.backgroundHandler?.clearCache();
    this.backgroundHandler = undefined;
    this.parsedStyle = null;
    this.view = undefined;
    this.lastZoom = undefined;
  }
}
