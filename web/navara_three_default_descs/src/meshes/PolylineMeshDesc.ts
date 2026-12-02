import type ThreeView from "@navaramap/three";
import {
  MeshDescWithSelectiveEffect,
  buildPolylineGeometry,
  polylineGroundVolume,
  createPolylineMaterialEnhancer,
  packLineGradient,
  SOLID_DASH_ROW,
  setupRTECallback,
  createLineSegmentTextureReleasedOnUpload,
  type CustomObject3DEventMap,
  type GBufferName,
  type GeographicExtent,
  type LineGradientStop,
  type MeshConfigWithSelectiveEffect,
  type MeshUpdateWithSelectiveEffect,
  type PackedLineGradient,
  type PassKey,
  type PolylineGeometryMaterial,
  type VectorLayer,
  type ViewContext,
} from "@navaramap/three";
import type { LineString } from "geojson";
import {
  BufferAttribute,
  BufferGeometry,
  type DataTexture,
  Matrix4,
  ShaderMaterial,
  type Object3DEventMap,
} from "three";

import {
  FeatureMesh,
  releaseFeatureMaterial,
  setBatchIdAttribute,
} from "./featureMeshes";
import {
  buildPositions,
  POSITION_KEYS,
  toGeoJsonRings,
  type PositionSource,
} from "./featurePositions";
import { isClampedToGround, toGeometryMaterial } from "./featureStyle";
import { GroundVolumeWatch } from "./groundVolume";

type PolylineMeshEventMap = Object3DEventMap & CustomObject3DEventMap;

/**
 * The `polyline` layer material without the layer-only options. `show` and
 * `lit` are covered by the mesh config's `visible` and `lit`.
 */
export type PolylineMeshStyle = Omit<
  NonNullable<VectorLayer["polyline"]>,
  | "tiled"
  | "geodesic"
  | "geometryTypes"
  | "show"
  | "lit"
  | "__internal__"
  // The mesh takes its own, by `lineLength`.
  | "gradient"
>;

type Description = {
  polyline?: PolylineMeshStyle &
    PositionSource & {
      /** Join a repeated first position as a seam instead of two end caps. */
      ring?: boolean;
      /**
       * Colors the line along its length instead of with `color`, like
       * MapLibre's `line-gradient`: stops of a `progress` from `0` at the
       * first position to `1` at the last, by
       * {@link PolylineMeshDesc.lineLength}, each with a color and an
       * opacity. Linear between two stops, clamped before the first and
       * after the last; a stop's opacity multiplies `opacity`. Stops in
       * ascending progress; `[]` removes the gradient. Throws on other
       * stops. As in MapLibre, drawn from a ramp of 256 colors, or up to
       * 4096 (and the device's texture size) when stops lie close together,
       * and also colors a `dashArray` pattern.
       */
      gradient?: LineGradientStop[];
      /**
       * Light a `clampToGround` line with the terrain normal instead of the
       * volume's.
       *
       * Off by default because it costs a full-screen copy of the globe normal
       * buffer. Enable it only where the globe writes normals: without them,
       * e.g. a `raster-dem` terrain without a `hillshade` layer, the line is
       * shaded with an undefined normal.
       */
      useGroundNormals?: boolean;
    };
};

export type PolylineMeshConfig = MeshConfigWithSelectiveEffect &
  Description & { pickable?: boolean };

export type PolylineMeshUpdate = MeshUpdateWithSelectiveEffect & Description;

type PolylineMeshInstance = FeatureMesh<ShaderMaterial, PolylineMeshEventMap>;

/** A built line, or an empty one (see {@link PolylineMeshDesc}). */
type BuiltLine =
  | {
      empty: false;
      geometry: BufferGeometry;
      extent: GeographicExtent;
      lineSegments: Float32Array;
      lineLength: number;
      /** The progress a gradient reads (`nvr_lineProgress`). */
      lineProgress: Float32Array;
    }
  | { empty: true; geometry: BufferGeometry };

/**
 * Style keys the geometry builder reads; patching one rebuilds the geometry.
 * `width` is applied in the vertex shader.
 */
const GEOMETRY_KEYS = ["clampToGround", "height", "ring"] as const;

/** Style keys the geometry builder does not read. */
const NON_GEOMETRY_KEYS = [
  ...POSITION_KEYS,
  "ring",
  "useGroundNormals",
  "gradient",
];

/**
 * A ground line is culled against the camera's globe depth, which is invalid
 * in a shadow pass.
 */
function castsShadow(style: NonNullable<Description["polyline"]>): boolean {
  return (style.castShadow ?? false) && !isClampedToGround(style);
}

function usesGroundNormals(
  style: NonNullable<Description["polyline"]>,
): boolean {
  return isClampedToGround(style) && (style.useGroundNormals ?? false);
}

/**
 * A single polyline outside the layer/source pipeline, built with the layer's
 * geometry builder and material. `update()` rebuilds it from positions without
 * re-tiling.
 *
 * With `clampToGround` (default), the volume encloses
 * {@link ThreeView.sampleTerrainHeightRange} and the fragment shader keeps
 * fragments whose ground point lies within half a line width of the segment.
 * A clamped line ignores `height`, casts no shadow, and receives directional
 * shadows at its ground point.
 * Otherwise the line is drawn at `height`.
 *
 * A line is empty when fewer than two of its positions are apart on the
 * ground: positions that differ only in height or lie within 1 mm of each
 * other count as one. An empty line draws and picks nothing until an update
 * gives it a line again.
 *
 * The line is lit, so it renders black without lights unless `lit: false`.
 */
export class PolylineMeshDesc extends MeshDescWithSelectiveEffect<
  PolylineMeshConfig,
  PolylineMeshUpdate,
  PolylineMeshInstance
> {
  private config: PolylineMeshConfig;
  private pickBatchId?: number;
  /** The transform the current geometry was built with. */
  private bakedTransform = new Matrix4();
  private enhancer?: ReturnType<typeof createPolylineMaterialEnhancer>;
  /** The dash atlas row this mesh holds. */
  private dashRow = SOLID_DASH_ROW;
  /** The current line's length in meters; 0 while empty. */
  private builtLineLength = 0;
  /** The style's gradient, packed for the material. */
  private gradient: PackedLineGradient | undefined;
  /**
   * The current line's progress, which goes on the geometry only once the
   * line has a gradient, so a line without one uploads none.
   */
  private lineProgress?: Float32Array;
  /** The current geometry's segment table. */
  private readonly lineSegments: { value: DataTexture | null } = {
    value: null,
  };
  /**
   * Whether the line is empty. Its geometry then has no index and no
   * `position`, for which three.js issues no draw.
   */
  private empty = false;
  /**
   * The geometry of every empty state, so a line that stays empty allocates
   * nothing.
   */
  private readonly emptyGeometry = new BufferGeometry();
  private readonly ground = new GroundVolumeWatch(
    this.view,
    polylineGroundVolume,
    () => {
      if (!this.enhancer || !this.config.polyline) return;
      this.enhancer.update({
        base: {
          minMaxHeight: this.minMaxHeight(this.config.polyline),
          groundHeightRange: this.groundHeightRange(this.config.polyline),
        },
      });
      this.emit("needsUpdate");
    },
  );

  constructor(view: ThreeView, ctx: ViewContext, config: PolylineMeshConfig) {
    if (config.polyline?.effectIds) {
      config.effectIds = config.polyline.effectIds;
    }
    super(view, ctx, config);
    this.config = config;
  }

  /** The batch ID assigned to this mesh when picking is enabled. */
  get batchId(): number | undefined {
    return this.pickBatchId;
  }

  /**
   * The line's length in meters, as `gradient` measures its progress: the
   * straight segments between its positions placed on the ellipsoid at
   * height 0, a segment longer than about 10 km split along the geodesic.
   * Neither the positions' heights nor the terrain count. `0` for an empty
   * line.
   *
   * A distance `d` meters from the first position lies at progress
   * `d / lineLength`, e.g. to fade the line in over its first 40 m. The
   * stops keep their progress when the length changes, so recompute stops
   * set in meters after each change that can change it: new positions
   * through `update()`, and a change of the transform (`geodetic`,
   * `position`, `rotation`, `scale`, or the terrain height under a
   * `geodetic` placement with `heightReference: "terrain"`).
   */
  get lineLength(): number {
    return this.builtLineLength;
  }

  private get style(): NonNullable<Description["polyline"]> {
    const style = this.config.polyline;
    if (!style) {
      throw new Error("PolylineMesh configuration is required");
    }
    return style;
  }

  protected override getPassKey(): PassKey {
    // Ground culling happens in the shader, not through the stencil drape.
    return "mrt";
  }

  createMesh(): PolylineMeshInstance {
    const style = this.style;
    // Before anything starts watching the ground, so a rejected gradient
    // leaves nothing behind.
    this.gradient = packLineGradient(style.gradient ?? []);

    this.pickBatchId = this.config.pickable
      ? this.ctx.genGlobalBatchId()
      : undefined;

    const transform = this.composeTransform();
    const built = this.buildGeometry(style, transform);
    this.bakedTransform = transform;
    this.adoptLine(built);
    const material = new ShaderMaterial();
    material.lights = true;

    const mesh = new FeatureMesh<ShaderMaterial, PolylineMeshEventMap>(
      built.geometry,
      material,
      this.pickBatchId ?? 0,
      (pickable: boolean) => this.enhancer?.update({ base: { pickable } }),
    );
    mesh.castShadow = castsShadow(style);
    mesh.receiveShadow = style.receiveShadow ?? false;
    // RTE positions make the CPU bounding volume meaningless.
    mesh.frustumCulled = false;

    const enhancer = createPolylineMaterialEnhancer(material);
    enhancer.mount({
      base: {
        ...this.baseProps(style),
        useRTE: true,
        isTexturized: false,
        pickable: false,
        groundCulling: isClampedToGround(style),
        useGroundNormals: style.useGroundNormals,
        viewportAndPixelRatio: this.ctx.getViewportAndPixelRatioUniform(),
        frustumNearFar: this.ctx.getFrustumNearFarUniform(),
        frustumRatio: this.ctx.getFrustumRatioUniform(),
        horizonMinHeight: this.ctx.getHorizonMinHeightUniform(),
        globeDepth: this.ctx.getGlobeDepthTextureUniform(),
        globeNormal: this.ctx.getGlobeNormalTextureUniform(),
        inverseProjectionMatrix: this.ctx.getInverseProjectionMatrixUniform(),
        lineDashAtlas: this.ctx.getLineDashAtlasUniform(),
        lineDashSegments: this.lineSegments,
      },
    });
    this.enhancer = enhancer;

    const mutates = enhancer.mutates();
    mutates.updateUniforms(material.uniforms, enhancer.states());

    const state = enhancer.states();
    const onBeforeRender = setupRTECallback(
      mesh,
      (modelViewMatrixRTE, cameraPositionHigh, cameraPositionLow) =>
        mutates.updateRteUniforms(
          modelViewMatrixRTE,
          cameraPositionHigh,
          cameraPositionLow,
          state,
        ),
      new Matrix4(),
      new Matrix4(),
    );
    mesh.onBeforeRender = onBeforeRender;
    mesh.onBeforeShadow = onBeforeRender;

    material.customProgramCacheKey = enhancer.programCacheKey;
    material.onBeforeCompile = enhancer.transformShader;
    this.ctx.applyShadowMaterial(material);

    if (this.pickBatchId !== undefined) {
      this.ctx.registerPickableMesh(this.id, mesh);
    }

    return mesh;
  }

  /** Requests the globe normal copy only while shading with it. */
  override getRequiredBuffers(): readonly GBufferName[] {
    return this.shadesWithGroundNormals() ? ["globeNormal"] : [];
  }

  private shadesWithGroundNormals(): boolean {
    return usesGroundNormals(this.style) && !this.empty;
  }

  /** Enhancer props derived from the style, shared by mount and update. */
  private baseProps(style: NonNullable<Description["polyline"]>) {
    return {
      color: style.color?.toHex(),
      opacity: style.opacity,
      transparent: style.transparent,
      depthWrite: style.depthWrite,
      width: style.width,
      maxWidth: style.maxWidth,
      blur: style.blur,
      gradient: this.gradient ?? null,
      gradientMaxWidth: this.ctx.getRenderer().capabilities.maxTextureSize,
      dashRow: this.lineDashRow(style),
      // A clamped volume must enclose the ground, so it is never offset.
      addHeight: isClampedToGround(style) ? 0 : (style.height ?? 0),
      emissiveColor: style.emissiveColor?.toHex(),
      emissiveIntensity: style.emissiveIntensity,
      minMaxHeight: this.minMaxHeight(style),
      groundHeightRange: this.groundHeightRange(style),
      effectIdsMask: this.effectIdsMask(),
    };
  }

  /** Registers `style`'s dash pattern, releasing the one it replaces. */
  private lineDashRow(style: NonNullable<Description["polyline"]>): number {
    const previous = this.dashRow;
    this.dashRow = this.ctx.registerLineDash(style.dashArray, style.cap);
    this.ctx.releaseLineDash(previous);
    return this.dashRow;
  }

  private effectIdsMask(): number {
    return this._effectIds.length > 0
      ? this.ctx.selectiveEffectRegistry.computeMask(this._effectIds)
      : 0;
  }

  protected override updateEffectIdsMask(): void {
    if (!this.enhancer) return;
    this.enhancer.update({ base: { effectIdsMask: this.effectIdsMask() } });
    this.emit("needsUpdate");
  }

  /**
   * Height range of the volume; zero when unclamped or empty. Call after the
   * ground is watched.
   */
  private minMaxHeight(
    style: NonNullable<Description["polyline"]>,
  ): [number, number] {
    if (!isClampedToGround(style) || this.empty) return [0, 0];

    const ground = this.ground.heights;
    if (!ground) {
      throw new Error(
        "PolylineMesh: the ground volume is read before it is watched",
      );
    }
    return ground;
  }

  /**
   * Height range of the terrain under the line; zero when unclamped or empty.
   * Call after the ground is watched.
   */
  private groundHeightRange(
    style: NonNullable<Description["polyline"]>,
  ): [number, number] {
    if (!isClampedToGround(style) || this.empty) return [0, 0];

    const terrain = this.ground.terrainHeights;
    if (!terrain) {
      throw new Error(
        "PolylineMesh: the ground volume is read before it is watched",
      );
    }
    return [terrain.min, terrain.max];
  }

  /**
   * Bakes the transform into the geometry, since the builder and the ground
   * volume need world positions. The mesh object stays at identity.
   */
  protected override applyTransform(): void {
    const transform = this.composeTransform();
    if (!this._instance || transform.equals(this.bakedTransform)) return;
    const shadedWithGroundNormals = this.shadesWithGroundNormals();
    this.replaceGeometry(this.buildGeometry(this.style, transform));
    this.bakedTransform = transform;
    if (this.shadesWithGroundNormals() !== shadedWithGroundNormals) {
      this.ctx.emit("gbufferRequirementsChanged");
    }
    this.emit("needsUpdate");
  }

  private replaceGeometry(built: BuiltLine): void {
    // A line that stays empty, e.g. one position following the pointer, keeps
    // its geometry.
    if (!this._instance || (built.empty && this.empty)) return;
    this._instance.geometry.dispose();
    this._instance.geometry = built.geometry;
    this.adoptLine(built);
  }

  /**
   * Takes the segment table, length, progress and ground extent of the new
   * geometry.
   */
  private adoptLine(built: BuiltLine): void {
    this.empty = built.empty;
    this.builtLineLength = built.empty ? 0 : built.lineLength;
    this.lineProgress = built.empty ? undefined : built.lineProgress;
    this.lineSegments.value?.dispose();
    if (built.empty) {
      this.lineSegments.value = null;
      this.ground.watch(undefined);
      return;
    }
    this.attachLineProgress(built.geometry);
    this.lineSegments.value = createLineSegmentTextureReleasedOnUpload(
      built.lineSegments,
    );
    this.ground.watch(isClampedToGround(this.style) ? built.extent : undefined);
  }

  /** Puts the line's progress on `geometry` once the line has a gradient. */
  private attachLineProgress(geometry: BufferGeometry): void {
    if (
      !this.gradient ||
      !this.lineProgress ||
      geometry.getAttribute("nvr_lineProgress")
    ) {
      return;
    }
    geometry.setAttribute(
      "nvr_lineProgress",
      new BufferAttribute(this.lineProgress, 2),
    );
  }

  /** Builds from `style` without touching the descriptor's state. */
  private buildGeometry(
    style: NonNullable<Description["polyline"]>,
    transform: Matrix4,
  ): BuiltLine {
    const positions = buildPositions(style, transform);
    if (positions.rings.length > 1) {
      throw new Error(
        "PolylineMesh takes a single line; add one mesh per part of a multi-line",
      );
    }
    // `positions: []` has no ring at all.
    const ring: Float64Array | undefined = positions.rings[0];
    // TODO: Build on a worker. This runs on the main thread for every position update.
    const built =
      ring &&
      buildPolylineGeometry(
        ring,
        positions.geocentric,
        style.ring ?? false,
        toGeometryMaterial<PolylineGeometryMaterial>(style, NON_GEOMETRY_KEYS),
      );
    if (!built) return { empty: true, geometry: this.emptyGeometry };
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(built.position, 3));
    geometry.setAttribute(
      "position_3d_high",
      new BufferAttribute(built.positionHigh, 3),
    );
    geometry.setAttribute(
      "position_3d_low",
      new BufferAttribute(built.positionLow, 3),
    );
    geometry.setAttribute(
      "start_3d_high",
      new BufferAttribute(built.startHigh, 3),
    );
    geometry.setAttribute(
      "start_3d_low",
      new BufferAttribute(built.startLow, 3),
    );
    geometry.setAttribute("end_3d_high", new BufferAttribute(built.endHigh, 3));
    geometry.setAttribute("end_3d_low", new BufferAttribute(built.endLow, 3));
    geometry.setAttribute(
      "start_normal_and_length_high",
      new BufferAttribute(built.startNormalAndLengthHigh, 4),
    );
    geometry.setAttribute(
      "end_normal_and_segment_length",
      new BufferAttribute(built.endNormalAndSegmentLength, 4),
    );
    geometry.setAttribute(
      "right_normal_and_line_length",
      new BufferAttribute(built.rightNormalAndLineLength, 4),
    );
    geometry.setIndex(new BufferAttribute(built.indices, 1));
    setBatchIdAttribute(
      geometry,
      built.position.length / 3,
      this.pickBatchId ?? 0,
    );
    // `position` holds world-space coordinates, used for depth sorting.
    geometry.computeBoundingSphere();
    return {
      empty: false,
      geometry,
      extent: built.extent,
      lineSegments: built.lineSegments,
      lineLength: built.lineLength,
      lineProgress: built.lineProgress,
    };
  }

  onUpdateConfig(updates: PolylineMeshUpdate): void {
    const patch = updates.polyline;
    if (patch && this._instance && this.enhancer) {
      const style = this.style;
      // Positions always rebuild, since an array may be mutated in place.
      const geometryChanged =
        POSITION_KEYS.some((key) => patch[key] !== undefined) ||
        GEOMETRY_KEYS.some(
          (key) => patch[key] !== undefined && patch[key] !== style[key],
        );
      const shadedWithGroundNormals = this.shadesWithGroundNormals();
      const next = { ...style };
      if (POSITION_KEYS.some((key) => patch[key] !== undefined)) {
        // Position sources are mutually exclusive.
        for (const key of POSITION_KEYS) {
          if (patch[key] === undefined) next[key] = undefined;
        }
      }
      Object.assign(next, patch);
      // Build and pack before committing anything, so a throwing patch
      // leaves the descriptor as it was.
      const gradient =
        patch.gradient !== undefined
          ? packLineGradient(patch.gradient)
          : this.gradient;
      const built = geometryChanged
        ? this.buildGeometry(next, this.bakedTransform)
        : undefined;

      Object.assign(style, next);
      this.gradient = gradient;
      const clamped = isClampedToGround(style);

      // `clampToGround` is a geometry key, so a toggle always rebuilds.
      if (built) this.replaceGeometry(built);
      else this.attachLineProgress(this._instance.geometry);

      if (this.shadesWithGroundNormals() !== shadedWithGroundNormals) {
        this.ctx.emit("gbufferRequirementsChanged");
      }

      this.enhancer.update({
        base: {
          ...this.baseProps(style),
          groundCulling: clamped,
          useGroundNormals: style.useGroundNormals,
        },
      });

      this._instance.castShadow = castsShadow(style);
      this._instance.receiveShadow = style.receiveShadow ?? false;
      if (patch.effectIds !== undefined) {
        updates.effectIds = patch.effectIds;
      }
      this.emit("needsUpdate");
    }

    // The base would copy a frameless `position`/`rotation`/`scale` onto the
    // mesh object, which stays at identity; `applyTransform` bakes them.
    const { position, rotation, scale, ...rest } = updates;
    super.onUpdateConfig(rest);
    if (position !== undefined) this.position = position;
    if (rotation !== undefined) this.rotation = rotation;
    if (scale !== undefined) this.scale = scale;
    this.applyTransform();
  }

  /** The line as drawn, in geodetic GeoJSON, e.g. to hand it to a layer source. */
  toGeoJSON(): LineString {
    if (this.empty) return { type: "LineString", coordinates: [] };
    const [coordinates] = toGeoJsonRings(
      buildPositions(this.style, this.composeTransform()),
    );
    return { type: "LineString", coordinates };
  }

  protected disposeMesh(): void {
    this.lineSegments.value?.dispose();
    this.lineSegments.value = null;
    this.ctx.releaseLineDash(this.dashRow);
    this.dashRow = SOLID_DASH_ROW;
    if (this._instance) {
      this._instance.geometry.dispose();
      releaseFeatureMaterial(this.ctx, this._instance.material);
    }
  }

  override onDestroy(): void {
    this.ground.watch(undefined);
    if (this.pickBatchId !== undefined) {
      this.ctx.unregisterPickableMesh(this.id);
      this.pickBatchId = undefined;
    }
    // Must run before `super.onDestroy()`, which detaches `raw` from its
    // scene and then clears `_instance`.
    this.disposeMesh();
    super.onDestroy();
  }
}
