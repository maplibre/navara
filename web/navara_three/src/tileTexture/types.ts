import type { TileHandle } from "@navaramap/core";
import type {
  Color,
  Texture,
  Vector2,
  Vector4,
  WebGLRenderTarget,
} from "three";

import type { ColorRampRow } from "../colorMapAtlas";

/**
 * A mesh drawn into a vector drape bake. A bake material always blends, so
 * `drapeTransparent` keeps whether the mesh draws translucent texels (the
 * material's `transparent` option, or a polyline's blurred edge), one of the
 * signals `TileScene.hasTransparentMesh` reads: only a translucent layer
 * needs its overlapping sources clipped (see
 * `TileTextureCompositor.renderVectorScenes`).
 */
export type DrapeBakedMesh = {
  drapeTransparent: boolean;
  /** Whether the mesh's bake follows the view's zoom: a line's width is in
   * pixels at that zoom (see `drapeLineScale.ts`), so a tile draping one
   * bakes again when the quantized zoom changes. */
  drapeZoomDependent?: boolean;
  /** Whether the mesh draws strokes: an opaque bake draws every source's
   * fills before any source's strokes, so one source's fill does not cover a
   * stroke another source draws over its tile. */
  drapeStroke?: boolean;
  /** Whether the mesh draws a dash pattern, which `TileScene.hasDashedMesh`
   * reads: each source's copy of a line starts its dashes where its clip cut
   * it, so two copies over the same texels draw different dashes, and the
   * layer's sources are clipped as a translucent layer's are. */
  drapeDashed?: boolean;
};

/**
 * Why a tile's composite atlas needs to be re-rendered.
 * Aggregated per-handle so a single composite pass services multiple updates.
 */
export type DirtyReason =
  | "material"
  | "texture-binding"
  | "vector-revision"
  | "raster-revision"
  | "hillshade"
  | "watermask";

/**
 * A composite atlas is a single MRT render target with named attachments:
 * - color: composited diffuse (sRGB)
 * - attr:  packed per-pixel material attributes (water flag/scale/speed, …)
 * - normal: hillshade normal map in [0,1], `a = 1` where a hillshade slot won
 *
 * `normal` exists only while the tile's main shader reads it (its hillshade
 * branch). One draw call writes all attachments; the main TileMesh shader
 * samples them as Textures.
 */
export type CompositeAtlas = {
  readonly target: WebGLRenderTarget;
  readonly color: Texture;
  readonly attr: Texture;
  readonly normal: Texture | null;
  dispose: () => void;
};

/** Creates a per-tile MRT atlas, with the normal attachment when
 * `withNormal`. Injected so tests can supply fakes. */
export type AtlasFactory = (
  size: number,
  withNormal: boolean,
) => CompositeAtlas;

/**
 * View on the atlas suitable for binding as TileMesh uniforms. One object per
 * cache entry, shared by every holder of the handle, that reads the entry's
 * current atlas: it follows the atlas the composite pass picks (see
 * `TileTextureCache.prepareAtlasForBake`). Every field is null until the
 * first composite pass, which runs before the tile's first draw.
 */
export type CompositeOutputs = {
  readonly color: Texture | null;
  readonly attr: Texture | null;
  /** Null without a normal attachment: three binds an all-zero texture to a
   * null sampler, and its `a = 0` is what the composite pass writes where no
   * hillshade slot won. */
  readonly normal: Texture | null;
};

/** Features detected from the Rust material — drives CPU shader branch elision. */
export type CompositeFeatures = {
  hasHillshade: boolean;
  hasWater: boolean;
  hasElevationHeatmap: boolean;
  /**
   * Quantized-mesh watermask is present. Sampled once after the slot loop
   * and OR'd into `isWater` so it takes priority even when no per-slot
   * `uWaters[k]` is set. Independent of `hasWater` (per-slot flag path).
   */
  hasWatermask: boolean;
};

/** A handle's cache entry. Public surface is via TileTextureCache methods. */
export type CacheEntry = {
  readonly handle: TileHandle;
  /** Null until the first composite pass, and again once `releaseAtlas` takes
   * it from an undrawn tile. three allocates a render target on
   * its first render, which follows right after the atlas is picked, so a
   * non-null atlas holds GPU memory. */
  atlas: CompositeAtlas | null;
  readonly outputs: CompositeOutputs;
  refCount: number;
  dirty: Set<DirtyReason>;
};

// ---------------------------------------------------------------------------
// Composite domain model
//
// Typed replacement for the parallel-array bridge (shows[]/colors[]/
// isHillshades[]/… read out of material.userData). Each active layer is one
// self-describing record; the SlotPlanner flattens them into compact slots and
// the composite layer enhancers consume them. `region` keeps the existing
// raster/vector split (the compact-slot space skips the gap between them) and
// drives the compile-time `isTexturized` constant.
// ---------------------------------------------------------------------------

/** Which compact-slot region a layer lives in (raster low indices vs vector). */
export type CompositeLayerRegion = "raster" | "vector";

type CompositeLayerBase = {
  /**
   * Absolute slot index into the TileMesh main shader's per-slot uniform
   * arrays. Baked into the atlas as the winning slot so the main shader can
   * look the layer's precision-sensitive attrs back up.
   */
  absSlot: number;
  region: CompositeLayerRegion;
  texture: Texture | null;
  uvOffset: Vector2;
  uvScale: Vector2;
};

/** A sampled color layer — a raster tile or a texturized vector scene. */
export type RasterCompositeLayer = CompositeLayerBase & {
  kind: "raster";
  color: Color;
  opacity: number;
  water: boolean;
  /**
   * `[south, north]` latitude (radians) of the terrain tile when this slot is a
   * WebMercator raster draped on Geographic terrain — the composite shader uses
   * it to reproject the latitude axis (Mercator). `undefined` for same-scheme
   * drapes (no reprojection).
   */
  reproject?: [number, number];
};

/** A DEM-derived normal map; contributes no color, only a hillshade normal. */
export type HillshadeCompositeLayer = CompositeLayerBase & {
  kind: "hillshade";
  /** How strongly the hillshade normal replaces the tile's own normal. */
  opacity: number;
};

/** A DEM elevation raster colorized through the shared colormap. */
export type ElevationHeatmapCompositeLayer = CompositeLayerBase & {
  kind: "elevationHeatmap";
  opacity: number;
  /**
   * Same Mercator latitude reprojection band as {@link RasterCompositeLayer}:
   * the elevation heatmap decode samples the reprojected per-slot UV, so a DEM draped on
   * Geographic terrain (baked or direct) remaps identically to color imagery.
   */
  reproject?: [number, number];
  /**
   * Texture filtering mode for the elevation data.
   * "linear" uses bilinear interpolation, "nearest" uses nearest neighbor.
   */
  filter?: "linear" | "nearest";
  /**
   * The layer's color ramp in the colorMap atlas (row, stop count, and whether
   * the layer set `colorStops`). Each elevation heatmap layer has its own row.
   */
  colorRamp?: ColorRampRow;
  /**
   * Minimum height for elevation normalization (meters).
   * Heights below this value map to the start of the colorMap.
   */
  minHeight?: number;
  /**
   * Maximum height for elevation normalization (meters).
   * Heights above this value map to the end of the colorMap.
   */
  maxHeight?: number;
  /**
   * Whether to apply logarithmic scaling to this layer.
   * Enables more nuanced visualization of low-elevation areas when the elevation range is large.
   */
  logarithmic?: boolean;
  /**
   * Boundary value for pseudo-logarithmic scaling.
   * Values between -logBoundary and +logBoundary are scaled linearly; values outside
   * this range use logarithmic scaling. Only used when logarithmic is true.
   */
  logBoundary?: number;
  /**
   * DEM decoder parameters (r_scaler, g_scaler, b_scaler, boundary) for this layer's source.
   * Each elevation heatmap layer can use a different DEM encoding (Terrarium, Mapbox, etc.).
   */
  rgbScalersAndBoundary?: Vector4;
  /**
   * DEM decoder offset parameters (minOffset, maxOffset, epsilon, offset) for this layer's source.
   */
  decoderOffsets?: Vector4;
};

/**
 * Pseudo-log boundary used when an elevation heatmap enables `logarithmic`
 * without a usable `logBoundary` (matches Rust's default). The boundary must
 * be > 1: the shader divides by ln(logBoundary).
 */
export const DEFAULT_ELEVATION_HEATMAP_LOG_BOUNDARY = 10;

export type CompositeLayer =
  | RasterCompositeLayer
  | HillshadeCompositeLayer
  | ElevationHeatmapCompositeLayer;

/**
 * Tile-wide inputs that are not per-slot. Kept separate from CompositeLayer so
 * adding a new per-layer expression doesn't bloat a shared struct (and vice
 * versa). Consumed by the layer enhancers that own slot-independent uniforms.
 */
export type CompositeGlobals = {
  /** Quantized-mesh watermask (1×1 uniform or 256×256), or null. */
  watermask: Texture | null;
  /** Elevation heatmap colormap ramp, or null. */
  colorMapTexture: Texture | null;
};
