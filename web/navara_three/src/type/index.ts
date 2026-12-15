import type {
  FeatureSetId,
  NormalizeWASMClass,
  TileHandle,
} from "@navaramap/core";
import type {
  VectorLayerDescription,
  RasterLayerDescription,
  TerrainSourceLayerDescription,
  Tiles3dLayerDescription,
  GeoJsonSourceDescription,
  VectorTileSourceDescription,
  RasterTileSourceDescription,
  RasterDemSourceDescription,
  QuantizedMeshSourceDescription,
  Tiles3dSourceDescription,
  SourceDescription as SourceDescriptionImpl,
} from "@navaramap/engine";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { Mesh, Sprite, Object3D } from "three";

import type { Color } from "../Color";
import type { FeatureInfo } from "../evaluations";
import type { FeatureSetContent } from "../layer";
import type {
  FinalCopyPassConfig,
  HeatmapPassConfig,
  MRTPassConfig,
  SkyEnvMapPassConfig,
  TransparentPassConfig,
} from "../layers/effect";
import type { LineCap } from "../lineDash";
import type { TileMesh } from "../mesh";
import type { Quality } from "../quality";
import type { Source } from "../source";

export type { Promise as WorkerPoolPromise } from "@navaramap/worker";
export type { LineCap } from "../lineDash";

export type Descriptions = {
  mesh?: object;
  light?: object;
  effect?: object;
  motion?: object;
};

export type EmptyDescriptions = {
  mesh: undefined;
  light: undefined;
  effect: undefined;
  motion: undefined;
};

export type OmitType<T> = T extends unknown ? Omit<T, "type"> : never;

export type BuiltInEffectDescription =
  | FinalCopyPassConfig
  | HeatmapPassConfig
  | MRTPassConfig
  | SkyEnvMapPassConfig
  | TransparentPassConfig;

type Layer<LD> = NormalizeWASMClass<LD>;

/**
 * Helper type to add Navara Color object support to color-related number fields.
 * This recursively transforms any field named 'color' or ending with 'Color'
 * to accept both number and Navara Color objects.
 */
type ConvertColorFields<T> = {
  [K in keyof T]: K extends `${string}Color` | "color"
    ? T[K] extends number | undefined
      ? Color | undefined
      : T[K] extends number
        ? Color
        : T[K]
    : T[K] extends object | undefined
      ? ConvertColorFields<T[K]> | Extract<T[K], undefined>
      : T[K];
};

/**
 * Helper type to enable Navara Color objects in all color-related fields.
 * This applies to model, point, billboard, text, polyline, polygon, raster, etc.
 * Both number and Navara Color objects are accepted for backward compatibility.
 */
type WithColorSupport<T> = ConvertColorFields<T>;

/**
 * Source geometry categories a vector appearance can consume via its
 * `geometryTypes` option. Each appearance defaults to its native geometry only
 * (`"point"` for point/billboard/text, `"line"` for polyline); adding entries
 * derives extra representations, e.g. `polyline: { geometryTypes: ["line",
 * "polygon"] }` also renders polygon boundary rings as polylines.
 */
export type SourceGeometryType = "point" | "line" | "polygon";

/**
 * The plane a label or sprite lies in: the screen (`"upright"`, never
 * foreshortened) or the globe surface around its anchor (`"flat"`), following
 * its curvature so it reads as painted on the surface — MapLibre's
 * `*-pitch-alignment` `viewport` and `map`. The value of `textFacing` /
 * `billboardFacing` / `pointFacing`. Pair with `rotateWithCamera`, which
 * chooses whether the quad turns with the camera or with the map. Left unset,
 * it is `"flat"` when `rotateWithCamera` resolves to `false` and `"upright"`
 * otherwise.
 */
export type Facing = "upright" | "flat";

/** @deprecated Use {@link Facing}, which covers all three material types. */
export type TextFacing = Facing;

/**
 * Whether a decluttered label or sprite may be drawn over the ones placed
 * before it — MapLibre's `*-overlap`. `"never"` hides it on any collision,
 * `"always"` never does, `"cooperative"` hides it only when it collides with a
 * `"never"` one. The value of `overlap` on text, billboard and point materials.
 */
export type Overlap = "never" | "always" | "cooperative";

/**
 * Part of a label or sprite placed at its anchor point — MapLibre's
 * `text-anchor` / `icon-anchor`. The value of `anchor` on text, billboard and
 * point materials.
 */
export type Anchor =
  | "center"
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

/**
 * One placement a label may take — an entry of MapLibre's
 * `text-variable-anchor-offset`: the part of the block placed at the anchor
 * point, and the shift after it in ems, x right and y down. An entry of
 * `variableAnchors` on the text material.
 */
export type VariableAnchor = {
  anchor: Anchor;
  offset?: { x: number; y: number };
};

/**
 * One model of a mixed scatter — an entry of `models` on the `scatter`
 * material: the model's URL, its share of the instances relative to the other
 * entries' weights (default `1`), the values of the material's
 * `modelProperty` of the features it is placed in (every feature when
 * absent), and its own height and spread over the material's `size` and
 * `sizeVariation`.
 */
export type ScatterModel = {
  url: string;
  weight?: number;
  values?: string[];
  size?: number;
  sizeVariation?: number;
};

/**
 * Icon sheets that a billboard's `icon` names refer to — MapLibre's `sprite`:
 * a URL (one sheet whose icons are named `<name>`), or a list of sheets whose
 * icons are named `<id>:<name>`, except those of the sheet with id
 * `"default"`. A URL names the sheet without extension.
 */
export type BillboardSprite = string | { id: string; url: string }[];

/**
 * Horizontal alignment of the lines of a multi-line label — MapLibre's
 * `text-justify`. `"auto"` aligns towards the horizontal side of the text's
 * `anchor`.
 */
export type TextAlign = "left" | "center" | "right" | "auto";

/**
 * Frame of a label's or sprite's `translate` — MapLibre's
 * `*-translate-anchor`. `"map"` turns it with the camera heading so +x points
 * east and +y south; `"viewport"` keeps it on the screen axes.
 */
export type TranslateAnchor = "map" | "viewport";

/**
 * What the bottom of a polygon with `perPositionHeight` follows. `"position"`
 * keeps both caps at the heights of the positions; `"ellipsoid"` lays the
 * bottom flat on the ellipsoid. The value of `extrusionBase` on the polygon
 * material.
 */
export type ExtrusionBase = "position" | "ellipsoid";

/**
 * A stop of a `polyline` layer material's `gradient`, as MapLibre's
 * `line-gradient` takes it over `["line-progress"]`.
 */
type PolylineGradientStopDescription = {
  /**
   * Where the stop lies along the line, from `0` at its first position to `1`
   * at its last, by length in Web Mercator over the whole line.
   */
  progress: number;
  /** Color of the line at the stop. */
  color: number;
  /** Opacity of the line at the stop, from `0` to `1`. Defaults to `1`. */
  opacity?: number;
};

/**
 * Helper type to narrow the material fields that wasm-bindgen generates as
 * bare `string`s to their literal unions, and its typed arrays to the plain
 * arrays the layer description accepts. One recursive pass covers them all.
 */
type ConvertStringUnionFields<T> = {
  [K in keyof T]: K extends "geometryTypes"
    ? SourceGeometryType[] | Extract<T[K], undefined>
    : K extends "textFacing" | "billboardFacing" | "pointFacing"
      ? Facing | Extract<T[K], undefined>
      : K extends "cap"
        ? LineCap | Extract<T[K], undefined>
        : K extends "overlap"
          ? Overlap | Extract<T[K], undefined>
          : K extends "anchor"
            ? Anchor | Extract<T[K], undefined>
            : K extends "textAlign"
              ? TextAlign | Extract<T[K], undefined>
              : K extends "translateAnchor"
                ? TranslateAnchor | Extract<T[K], undefined>
                : K extends "extrusionBase"
                  ? ExtrusionBase | Extract<T[K], undefined>
                  : K extends "variableAnchors"
                    ? VariableAnchor[] | Extract<T[K], undefined>
                    : K extends "models"
                      ? ScatterModel[] | Extract<T[K], undefined>
                      : K extends "sprite"
                        ? BillboardSprite | Extract<T[K], undefined>
                        : K extends "quality"
                          ? Quality | Extract<T[K], undefined>
                          : K extends
                                "dashArray" | "declutterPadding" | "offsets"
                            ? number[] | Extract<T[K], undefined>
                            : K extends "gradient"
                              ? | PolylineGradientStopDescription[]
                                | Extract<T[K], undefined>
                              : T[K] extends object | undefined
                                ? | ConvertStringUnionFields<T[K]>
                                  | Extract<T[K], undefined>
                                : T[K];
};

/**
 * A reference to a {@link Source}: either the source handle returned by
 * `addSource`, or its `id` string.
 */
export type SourceRef = string | Source;

export type SourceLayerBase<Layer extends { source?: string | undefined }> =
  Omit<Layer, "source"> & {
    source?: SourceRef;
  };

type VectorLayerBase = WithColorSupport<
  ConvertStringUnionFields<Layer<VectorLayerDescription & { type: "vector" }>>
>;

/**
 * A `vector` layer renders a `geojson` or `vector-tile` source as points,
 * lines, polygons, text and billboards.
 */
export type VectorLayer = SourceLayerBase<VectorLayerBase>;

type RasterLayerBase = WithColorSupport<
  Layer<RasterLayerDescription & { type: "raster" }>
>;

/** A `raster` layer renders a `raster-tile` (imagery) or `raster-dem` source. */
export type RasterLayer = SourceLayerBase<RasterLayerBase>;

type TerrainSourceLayerBase = WithColorSupport<
  Layer<TerrainSourceLayerDescription & { type: "terrain" }>
>;

/**
 * A `terrain` layer renders a `raster-dem` or `quantized-mesh` source as the
 * globe surface. Alternatively, omit `source` and pass `ellipsoid` to render a
 * flat ellipsoid surface (e.g. to drape clamp-to-ground data on).
 */
export type TerrainSourceLayer = SourceLayerBase<TerrainSourceLayerBase> & {
  /** Render a source-less flat ellipsoid surface. Mutually exclusive with `source`. */
  ellipsoid?: TerrainSourceLayerBase["terrain"];
};

type Tiles3dLayerBase = WithColorSupport<
  Layer<Tiles3dLayerDescription & { type: "3d-tiles" }>
>;

/** A `3d-tiles` layer renders a `3d-tiles`, `b3dm`, or `pnts` source. */
export type Tiles3dLayer = SourceLayerBase<Tiles3dLayerBase>;

export type LayerDescription =
  VectorLayer | RasterLayer | TerrainSourceLayer | Tiles3dLayer;

/**
 * Fields common to every source, independent of its `type`.
 *
 * An optional `id` may be given; when omitted a random id is generated. Adding a
 * source with an existing id overrides it (later definition wins). Combined with
 * referencing a source by its id string from a layer, this enables defining the
 * whole map declaratively (MapLibre-style) from JSON.
 */
export type SourceBase = Omit<
  NormalizeWASMClass<SourceDescriptionImpl>,
  "type"
>;

/** A `geojson` source: inline GeoJSON, or GeoJSON fetched from a `url`. */
export type GeoJsonSource = SourceBase &
  Omit<
    WithColorSupport<Layer<GeoJsonSourceDescription & { type: "geojson" }>>,
    "data"
  > & {
    /** Inline GeoJSON. Use `url` instead to fetch from a URL. */
    data?: FeatureCollection | Feature | Geometry;
  };

/** A `vector-tile` source: Mapbox Vector Tiles fetched from a `url` template. */
export type VectorTileSource = SourceBase &
  WithColorSupport<
    Layer<VectorTileSourceDescription & { type: "vector-tile" }>
  >;

/** A `raster-tile` source: raster imagery tiles fetched from a `url` template. */
export type RasterTileSource = SourceBase &
  WithColorSupport<
    Layer<RasterTileSourceDescription & { type: "raster-tile" }>
  >;

/** A `raster-dem` source: RGB-encoded elevation tiles fetched from a `url` template. */
export type RasterDemSource = SourceBase &
  WithColorSupport<Layer<RasterDemSourceDescription & { type: "raster-dem" }>>;

/** A `quantized-mesh` source: Cesium quantized-mesh terrain tiles. */
export type QuantizedMeshSource = SourceBase &
  WithColorSupport<
    Layer<QuantizedMeshSourceDescription & { type: "quantized-mesh" }>
  >;

/** A `3d-tiles` source: a 3D Tiles tileset (`tileset.json`). */
export type Tiles3dSource = SourceBase &
  WithColorSupport<
    Layer<
      Tiles3dSourceDescription & {
        type: "3d-tiles";
        /**
         * The `EXT_mesh_features` feature ID sets to expose (3D Tiles 1.1), by
         * `label`, or `featureId_N` for the `N`th set of a primitive without
         * one; `"all"` exposes every set. Features are those of the set with
         * the most features, and their properties nest under each set's
         * label. When omitted, each primitive exposes its first set and the
         * properties are flat.
         */
        featureIdLabels?: string[] | "all";
      }
    >
  >;

/** A `b3dm` source: a single Batched 3D Model tile. */
export type B3dmSource = SourceBase &
  WithColorSupport<Layer<Tiles3dSourceDescription & { type: "b3dm" }>>;

/** A `pnts` source: a single Point Cloud tile. */
export type PntsSource = SourceBase &
  WithColorSupport<Layer<Tiles3dSourceDescription & { type: "pnts" }>>;

/**
 * A source describes where data comes from and how it is fetched/decoded.
 * Register one with `addSource` and reference it from layers by handle or id.
 *
 * This is the discriminated union of every per-type source description
 * ({@link GeoJsonSource}, {@link QuantizedMeshSource}, ...); use an individual
 * member type when you only accept one source type.
 */
export type SourceDescription =
  | GeoJsonSource
  | VectorTileSource
  | RasterTileSource
  | RasterDemSource
  | QuantizedMeshSource
  | Tiles3dSource
  | B3dmSource
  | PntsSource;

export type MeshCache = Map<string, Mesh | Sprite | Object3D>;

// Make a reference of TileMesh by TileHandle.
export type TileMapByHandle = Map<TileHandle, TileMesh>;

export type PickedFeature = FeatureInfo & {
  /**
   * The feature set the feature belongs to, as in the layer's
   * `featureCreated` / `featureRemoved` events. `undefined` when the feature
   * is not in a feature set.
   */
  featureSetId?: FeatureSetId;
  /** Source content of the feature set, as in `featureCreated`. */
  content?: FeatureSetContent;
};

export type RenderFlag = {
  forceUpdate: boolean;
  animation: boolean;
};
