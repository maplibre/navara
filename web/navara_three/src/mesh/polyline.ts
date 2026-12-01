import {
  PolylineMesh as NavaraPolylineMesh,
  PolylineMaterial,
} from "@navaramap/engine";
import {
  BufferAttribute,
  BufferGeometry,
  Color as ThreeColor,
  type DataTexture,
  Matrix4,
  ShaderMaterial,
  Vector2,
} from "three";
import invariant from "tiny-invariant";

import {
  getBatchTransitionTimeUniform,
  registerBatchedMaterial,
  POLYLINE_BATCH_SUPPORT,
  type BatchedAttributeName,
  type BatchTextureSupport,
  type BatchTransitionKey,
  type BatchTransitionStart,
  type BatchTransitionTiming,
  type BatchTransitionValue,
} from "../batchTexture";
import type { EventContext } from "../event/context";
import {
  createLineSegmentTextureReleasedOnUpload,
  SOLID_DASH_ROW,
  type LineCap,
} from "../lineDash";
import { applyLitOption } from "../material";
import { createPolylineMaterialEnhancer } from "../material/enhancer";
import {
  clampLineBlur,
  drawsTranslucent,
  packLineGradientHex,
  type PackedLineGradient,
} from "../material/enhancer/polyline/polylineBaseEnhancer";
import type { DrapeBakedMesh } from "../tileTexture/types";

import {
  BatchedFeatureMesh,
  type BatchedFeatureAttributes,
} from "./batchedFeature";
import { GEOMETRY_TYPES } from "./constants";
import {
  releaseAttributeAfterUpload,
  releaseGeometryArraysAfterUpload,
} from "./releaseGeometryArrays";
import { setupRTECallback } from "./rtcRteHelper";

// Sentinel value for picking coordinate when not picking (reused to avoid allocations)
const PICKING_COORD_SENTINEL = new Vector2(-1, -1);

/**
 * Minimum stroke width used while rendering the pick pass. A hairline stroke
 * covers too few pick-buffer texels to click reliably — on the draped path the
 * 512px tile atlas resolves a thin line to scattered partial texels, so the
 * decoded batch id is background almost everywhere the line is visible.
 * Fattening the stroke only for the pick render gives lines the same "click
 * tolerance" pointing devices get elsewhere; the visible width is untouched.
 */
const MIN_PICK_WIDTH = 10;

/** Whether the warning about a gradient on lines without progress was shown. */
let warnedGradientWithoutProgress = false;

type MaterialGradient = PolylineMaterial["gradient"];

/**
 * The range of the known progress values (negative ones are unknown); `[0,
 * 1]` when none is known.
 */
export function progressRange(progress: Float32Array): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const value of progress) {
    if (value < 0) continue;
    if (value < lo) lo = value;
    if (value > hi) hi = value;
  }
  return lo <= hi ? [lo, hi] : [0, 1];
}

/**
 * The progress range of a `line_progress` attribute, measured when a gradient
 * first attaches it, while its array is still in memory. Clones share the
 * attribute, and with it the range.
 */
const lineProgressRanges = new WeakMap<BufferAttribute, [number, number]>();

function lineProgressRangeOf(attribute: BufferAttribute): [number, number] {
  let range = lineProgressRanges.get(attribute);
  if (!range) {
    range = progressRange(attribute.array as Float32Array);
    lineProgressRanges.set(attribute, range);
  }
  return range;
}

/**
 * Packed gradients by their stops, shared by the tile meshes of a layer so
 * each new tile does not validate and convert the same stops again. The
 * oldest is dropped past {@link PACKED_GRADIENT_CACHE_SIZE}.
 */
const packedGradients = new Map<string, PackedLineGradient | null>();
const PACKED_GRADIENT_CACHE_SIZE = 32;

function packMaterialGradient(
  stops: NonNullable<MaterialGradient>,
): PackedLineGradient | null {
  const key = JSON.stringify(
    stops.map((stop) => [stop.progress, stop.color, stop.opacity ?? 1]),
  );
  let packed = packedGradients.get(key);
  if (packed === undefined) {
    packed = packLineGradientHex(stops) ?? null;
    if (packedGradients.size >= PACKED_GRADIENT_CACHE_SIZE) {
      const oldest = packedGradients.keys().next().value;
      if (oldest !== undefined) packedGradients.delete(oldest);
    }
    packedGradients.set(key, packed);
  }
  return packed;
}

function sameGradient(a: MaterialGradient, b: MaterialGradient): boolean {
  if (!a?.length || !b?.length) return !a?.length === !b?.length;
  return (
    a.length === b.length &&
    a.every(
      (stop, i) =>
        stop.progress === b[i].progress &&
        stop.color === b[i].color &&
        (stop.opacity ?? 1) === (b[i].opacity ?? 1),
    )
  );
}

type Attributes = BatchedFeatureAttributes<{
  position: BufferAttribute;
  // RTE mode attributes (only present when useRTE=true)
  position_3d_high?: BufferAttribute;
  position_3d_low?: BufferAttribute;
  start_3d_high?: BufferAttribute;
  start_3d_low?: BufferAttribute;
  end_3d_high?: BufferAttribute;
  end_3d_low?: BufferAttribute;
  // Non-RTE mode attributes (only present when useRTE=false)
  start?: BufferAttribute;
  forward_offset?: BufferAttribute;
  // Common attributes (present for non-flat polylines)
  start_normal_and_length_high?: BufferAttribute;
  end_normal_and_segment_length?: BufferAttribute;
  // Flat polylines: distance along the original line and the line's own ends
  line_distance_and_ends?: BufferAttribute;
  // Progress along the whole line, for a gradient
  nvr_lineProgress?: BufferAttribute;
  // Always present
  right_normal_and_line_length: BufferAttribute;
  attrBatchId: BufferAttribute;
}>;

/** A feature's own dash pattern; an omitted half follows the material's. */
type FeatureLineDash = {
  row: number;
  dashArray: number[] | undefined;
  cap: LineCap | undefined;
};

function sameDashArray(
  a: ArrayLike<number> | undefined,
  b: ArrayLike<number> | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const layerColor = new ThreeColor();
export class PolylineMesh
  extends BatchedFeatureMesh<BufferGeometry<Attributes>, ShaderMaterial>
  implements DrapeBakedMesh
{
  readonly ctx: EventContext;
  /** Material enhancer for managing shader state */
  private _enhancedMaterial?: ReturnType<typeof createPolylineMaterialEnhancer>;
  /** Flag indicating geometry initialization failed - mesh should never be visible */
  private _geometryInitFailed = false;

  // The layer's values, where a transition starts when a feature enters.
  private _layerColor = 0xffffff;
  private _layerHeight = 0;
  /** Material dash pattern, completing a per-feature one that sets only half. */
  private _dashArray?: number[];
  private _cap: LineCap = "butt";
  /** Atlas row this mesh holds for the material's pattern. */
  private _dashRow = SOLID_DASH_ROW;
  /** Per-feature patterns by batch id, as set, with the atlas row each holds. */
  private readonly _featureLineDashes = new Map<number, FeatureLineDash>();
  /** Segment table of an RTE volume line (the geometry's `line_segments`). */
  private readonly _lineSegmentTexture: { value: DataTexture | null } = {
    value: null,
  };
  /**
   * A flat line's `line_distance_and_ends`, kept off the geometry until a dash
   * may be drawn so that a line never dashed never uploads it.
   */
  private _pendingLineDistanceAndEnds?: BufferAttribute;
  /**
   * The geometry's `line_progress`, kept off the geometry until the line has
   * a gradient, so a line never given one does not upload it. Its array stays
   * in memory until then: only the worker can rebuild it. Absent when the
   * source does not measure where its lines lie on the whole line (a vector
   * tile, or a `geojson` source without `lineMetrics`); polygon outlines of a
   * source that does carry negative values.
   */
  private _pendingLineProgress?: BufferAttribute;
  private _hasLineProgress = false;
  /**
   * The progress range the geometry's lines cover, for the gradient's ramp,
   * measured when a gradient first attaches the progress.
   */
  private _lineProgressRange: [number, number] = [0, 1];
  /** The material's gradient stops the enhancer holds, as last packed. */
  private _gradientStops: MaterialGradient = undefined;
  private _packedGradient: PackedLineGradient | null = null;

  constructor(ctx: EventContext) {
    super(new BufferGeometry<Attributes>(), new ShaderMaterial());
    this.ctx = ctx;
  }

  /**
   * Geometry type of this mesh.
   */
  readonly geometryType = GEOMETRY_TYPES.Polyline;

  init(mesh: NavaraPolylineMesh) {
    this.batchLength = mesh.batch_length;
    const geometryResult = this.initGeometry(mesh);

    // If geometry init failed (missing required buffers), mark as permanently invisible
    if (!geometryResult.success) {
      console.warn(
        "PolylineMesh: Failed to initialize geometry due to missing required buffers. Mesh will be permanently invisible.",
      );
      this._geometryInitFailed = true;
      this.visible = false;
    }

    this.initMaterial(mesh, geometryResult.useRTE);

    this.addEventListener("removedFromWorld", () => {
      this.dispose();
    });

    return this;
  }

  private initGeometry(
    mesh: NavaraPolylineMesh,
  ): { success: true; useRTE: boolean } | { success: false; useRTE: false } {
    const { buf } = this.ctx;
    const g = mesh.geometry;
    const position = buf.removeF32(g.position.data);
    const position_high = g.position_high
      ? buf.removeF32(g.position_high.data)
      : null;
    const position_low = g.position_low
      ? buf.removeF32(g.position_low.data)
      : null;
    const start_high = g.start_high ? buf.removeF32(g.start_high.data) : null;
    const start_low = g.start_low ? buf.removeF32(g.start_low.data) : null;
    const end_high = g.end_high ? buf.removeF32(g.end_high.data) : null;
    const end_low = g.end_low ? buf.removeF32(g.end_low.data) : null;
    const start_normal_and_length_high = g.start_normal_and_length_high
      ? buf.removeF32(g.start_normal_and_length_high.data)
      : null;
    const end_normal_and_segment_length = g.end_normal_and_segment_length
      ? buf.removeF32(g.end_normal_and_segment_length.data)
      : null;
    const right_normal_and_line_length = buf.removeF32(
      g.right_normal_and_line_length.data,
    );
    const indices = buf.removeU32(g.indices);
    const batchIds = g.batch_ids ? buf.removeF32(g.batch_ids.data) : undefined;
    const batchIdSize = g.batch_ids ? g.batch_ids.size : 0;
    const batchIndex = g.batch_index
      ? buf.removeU32(g.batch_index.data)
      : undefined;
    const batchIndexSize = g.batch_index ? g.batch_index.size : 0;
    const lineSegments = g.line_segments
      ? buf.removeF32(g.line_segments.data)
      : undefined;
    const lineDistanceAndEnds = g.line_distance_and_ends
      ? buf.removeF32(g.line_distance_and_ends.data)
      : undefined;
    const lineProgress = g.line_progress
      ? buf.removeF32(g.line_progress.data)
      : undefined;

    if (!position || !right_normal_and_line_length || !indices) {
      return { success: false, useRTE: false };
    }

    const geometry = this.geometry;
    const useRTE = !!(
      position_high &&
      position_low &&
      start_high &&
      start_low &&
      end_high &&
      end_low
    );

    geometry.setAttribute(
      "position",
      new BufferAttribute(position, g.position.size),
    );

    if (useRTE) {
      // RTE attributes
      if (position_high && position_low) {
        geometry.setAttribute(
          "position_3d_high",
          new BufferAttribute(position_high, 3),
        );
        geometry.setAttribute(
          "position_3d_low",
          new BufferAttribute(position_low, 3),
        );
      }
      if (start_high && start_low) {
        geometry.setAttribute(
          "start_3d_high",
          new BufferAttribute(start_high, 3),
        );
        geometry.setAttribute(
          "start_3d_low",
          new BufferAttribute(start_low, 3),
        );
      }
      if (end_high && end_low) {
        geometry.setAttribute("end_3d_high", new BufferAttribute(end_high, 3));
        geometry.setAttribute("end_3d_low", new BufferAttribute(end_low, 3));
      }
    } else if (g.start && g.forward_offset) {
      const start = buf.removeF32(g.start.data);
      const forward_offset = buf.removeF32(g.forward_offset.data);

      if (!start || !forward_offset) {
        return { success: false, useRTE: false };
      }

      // Non-RTE mode: use regular start attribute
      geometry.setAttribute("start", new BufferAttribute(start, g.start.size));

      geometry.setAttribute(
        "forward_offset",
        new BufferAttribute(forward_offset, g.forward_offset.size),
      );
    }

    if (start_normal_and_length_high && g.start_normal_and_length_high) {
      geometry.setAttribute(
        "start_normal_and_length_high",
        new BufferAttribute(
          start_normal_and_length_high,
          g.start_normal_and_length_high.size,
        ),
      );
    }
    if (end_normal_and_segment_length && g.end_normal_and_segment_length) {
      geometry.setAttribute(
        "end_normal_and_segment_length",
        new BufferAttribute(
          end_normal_and_segment_length,
          g.end_normal_and_segment_length.size,
        ),
      );
    }
    geometry.setAttribute(
      "right_normal_and_line_length",
      new BufferAttribute(
        right_normal_and_line_length,
        g.right_normal_and_line_length.size,
      ),
    );
    if (lineDistanceAndEnds && g.line_distance_and_ends) {
      this._pendingLineDistanceAndEnds = new BufferAttribute(
        lineDistanceAndEnds,
        g.line_distance_and_ends.size,
      );
    }
    if (lineProgress && g.line_progress) {
      this._pendingLineProgress = new BufferAttribute(
        lineProgress,
        g.line_progress.size,
      );
      this._hasLineProgress = true;
    }

    if (batchIds) {
      geometry.setAttribute(
        "attrBatchId",
        new BufferAttribute(batchIds, batchIdSize),
      );
    }

    if (batchIndex) {
      this._setBatchIndex(Float32Array.from(batchIndex), batchIndexSize);
    }

    geometry.setIndex(new BufferAttribute(indices, 1));
    // geometry.computeVertexNormals();

    // The renderer lazily calls computeBoundingSphere(), which reads
    // position.array, for every polyline: non-RTE ones through frustum culling
    // (RTE disables it below), and ALL of them through depth sorting —
    // renderer.sortObjects reads geometry.boundingSphere even when
    // frustumCulled is false. Compute it eagerly so that read happens before
    // we drop the CPU arrays. In RTE mode `position` still holds the f32
    // world-space coordinates, so the resulting sphere is valid.
    geometry.computeBoundingSphere();

    // With the bounding sphere resolved and batch-id data consumed on the GPU,
    // no CPU read survives the first upload. Drop the JS-heap copies to keep a
    // single resident (GPU) copy — see releaseGeometryArraysAfterUpload for the
    // context-loss trade-off.
    if (lineSegments) {
      this._lineSegmentTexture.value =
        createLineSegmentTextureReleasedOnUpload(lineSegments);
    }

    releaseGeometryArraysAfterUpload(geometry);

    return { success: true, useRTE };
  }

  private initMaterial(mesh: NavaraPolylineMesh, useRTE: boolean) {
    const { uniforms } = this.ctx;
    const meshMaterial = mesh.material;

    const [minHeight, maxHeight] = meshMaterial.__internal__?.minMaxHeights ?? [
      0, 0,
    ];

    this.castShadow = !!meshMaterial.castShadow;
    this.receiveShadow = !!meshMaterial.receiveShadow;
    applyLitOption(this.material, meshMaterial.lit);

    const isTexturized = mesh.should_be_texturized;

    // Shader selection is handled by enhancer's transformShader
    this.material.depthTest = false;

    // Disable lighting for texturized rendering - the texture will be applied to the lit tile
    this.material.lights = !isTexturized;
    this.material.vertexColors = false;

    // Ignored if it is cloned.
    if (!this._enhancedMaterial) {
      // Create enhanced material with encapsulated state
      const enhancer = createPolylineMaterialEnhancer(this.material);
      this._enhancedMaterial = enhancer;
    }
    const enhancer = this._enhancedMaterial;

    enhancer.mount({
      base: {
        color: meshMaterial.color,
        minMaxHeight: [minHeight, maxHeight],
        addHeight: meshMaterial.height ?? 0,
        width: meshMaterial.width,
        maxWidth: meshMaterial.maxWidth,
        blur: meshMaterial.blur,
        gradient: this._gradientFor(meshMaterial.gradient),
        // After `gradient`, as in `_update`.
        gradientRange: this._lineProgressRange,
        gradientMaxWidth:
          this.ctx.viewContext.getRenderer().capabilities.maxTextureSize,
        lineDashAtlas: this.ctx.viewContext.getLineDashAtlasUniform(),
        lineDashSegments: this._lineSegmentTexture,
        isTexturized,
        drapeRtSize: this.ctx.tileTextureCompositor.size,
        pickable: false,
        useRTE,
        transparent: meshMaterial.transparent,
        opacity: meshMaterial.opacity,
        depthWrite: meshMaterial.depthWrite,
        // External shared uniforms from CommonUniforms
        viewportAndPixelRatio: uniforms.viewportAndPixelRatio,
        frustumNearFar: uniforms.frustumNearFar,
        frustumRatio: uniforms.frustumRatio,
        horizonMinHeight: uniforms.horizonMinHeight,
      },
    });

    // Initialize enhancer uniforms early so they're available before onBeforeCompile
    const mutates = enhancer.mutates();
    mutates.updateUniforms(this.material.uniforms, enhancer.states());

    // Set up RTE callback if needed
    const state = enhancer.states();
    if (state.useRTE) {
      const mutates = enhancer.mutates();
      const callback = setupRTECallback(
        this,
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
      this.onBeforeRender = callback;
      this.onBeforeShadow = callback;

      // Disable frustum culling for RTE mode
      this.frustumCulled = false;
    }

    // Set up custom program cache key based on config flags that affect shader defines
    this.material.customProgramCacheKey = enhancer.programCacheKey;

    // Set onBeforeCompile to use enhancer
    this.material.onBeforeCompile = enhancer.transformShader;

    this.ctx.viewContext.applyShadowMaterial(this.material);

    this._initBatchedMaterial();
    enhancer.update({
      base: {
        batchTransitionTime: getBatchTransitionTimeUniform(this.material),
      },
    });

    this._update(meshMaterial, mesh.active);
  }

  _getBatchTextureSupport(): BatchTextureSupport {
    return POLYLINE_BATCH_SUPPORT;
  }

  _initBatchDataTexture(): void {
    invariant(this.batchLength != null);
    // Register batchLength; the texture itself is created lazily on the
    // first attribute write.
    const uniform = registerBatchedMaterial(
      this.material,
      { ...this._getBatchTextureSupport(), batchLength: this.batchLength },
      this.ctx.viewContext.getRenderer(),
    );
    this.getEnhancer().update({ base: { batchDataTexture: uniform } });
  }

  _updateBatchAttribute(
    batchId: number,
    attribute: BatchedAttributeName,
    value: number | number[] | boolean,
  ): boolean {
    // Only the "material's blur" sentinel is negative in the slot.
    if (attribute === "lineBlur" && typeof value === "number") {
      value = clampLineBlur(value);
    }

    // Write the texture first: a rejected write must not stamp any define —
    // the shaders have no safety net for an unwritten receiver.
    if (!super._updateBatchAttribute(batchId, attribute, value)) return false;
    this._onBatchAttributeWritten(attribute, value);
    return true;
  }

  _updateBatchTransition(
    batchId: number,
    key: BatchTransitionKey,
    to: BatchTransitionValue,
    start: BatchTransitionStart,
    timing: BatchTransitionTiming,
    now: number,
  ): boolean {
    if (!super._updateBatchTransition(batchId, key, to, start, timing, now)) {
      return false;
    }
    if (key === "color") this._onBatchAttributeWritten(key);
    return true;
  }

  _layerTransitionValue(key: BatchTransitionKey, out: number[]): void {
    switch (key) {
      case "color":
        layerColor.setHex(this._layerColor).toArray(out);
        return;
      case "height":
        out[0] = this._layerHeight;
        return;
      default:
        super._layerTransitionValue(key, out);
    }
  }

  private _onBatchAttributeWritten(
    attribute: BatchedAttributeName,
    value?: number | number[] | boolean,
  ) {
    if (attribute === "color") {
      // When batch color is first used, set material.color to white
      // (multiplier identity: white * batch color = batch color).
      if (!this.getEnhancer().states().batchColorEnabled) {
        this.getEnhancer().update({
          base: { batchColorEnabled: true, color: 0xffffff },
        });
      }
    }
    // A feature's blur of 0 is a hard edge, so blending waits for a blurred
    // one.
    if (
      attribute === "lineBlur" &&
      typeof value === "number" &&
      value > 0 &&
      !this.getEnhancer().states().batchBlurEnabled
    ) {
      this.getEnhancer().update({ base: { batchBlurEnabled: true } });
    }
  }

  /**
   * Sets one feature's dash pattern. An omitted `dashArray` or `cap` takes the
   * material's.
   */
  _setFeatureLineDash(
    batchId: number,
    dashArray: readonly number[] | undefined,
    cap: LineCap | undefined,
  ): boolean {
    const previous = this._featureLineDashes.get(batchId);
    if (
      previous &&
      previous.cap === cap &&
      sameDashArray(previous.dashArray, dashArray)
    ) {
      return true;
    }
    return this._writeFeatureLineDash(
      batchId,
      dashArray && Array.from(dashArray),
      cap,
      previous?.row,
    );
  }

  /**
   * Registers one feature's pattern, completed by the material's, writes its
   * row and releases `previousRow`, the row it replaces.
   */
  private _writeFeatureLineDash(
    batchId: number,
    dashArray: number[] | undefined,
    cap: LineCap | undefined,
    previousRow: number | undefined,
  ): boolean {
    const { viewContext } = this.ctx;
    // The write turns on the batch dash path, which reads the attribute.
    this._attachLineDistanceAndEnds();
    const row = viewContext.registerLineDash(
      dashArray ?? this._dashArray,
      cap ?? this._cap,
    );
    if (!this._updateBatchAttribute(batchId, "lineDash", row)) {
      viewContext.releaseLineDash(row);
      return false;
    }
    if (previousRow !== undefined) viewContext.releaseLineDash(previousRow);
    this._featureLineDashes.set(batchId, { row, dashArray, cap });
    return true;
  }

  private _setMaterialLineDash(
    dashArray: number[] | undefined,
    cap: LineCap,
  ): void {
    const { viewContext } = this.ctx;
    const previousRow = this._dashRow;
    this._dashArray = dashArray;
    this._cap = cap;
    this._dashRow = viewContext.registerLineDash(dashArray, cap);
    if (this._dashRow !== SOLID_DASH_ROW) this._attachLineDistanceAndEnds();
    // A feature that sets only half of its pattern follows the material's
    // other half.
    for (const [batchId, dash] of this._featureLineDashes) {
      if (dash.dashArray === undefined || dash.cap === undefined) {
        this._writeFeatureLineDash(batchId, dash.dashArray, dash.cap, dash.row);
      }
    }
    viewContext.releaseLineDash(previousRow);
  }

  /**
   * The packed gradient of the material's `gradient`, repacked only when its
   * stops change; `null` without one. A line whose source does not measure
   * its progress (a vector tile, or a `geojson` source without
   * `lineMetrics`) draws `color`, with a warning.
   */
  private _gradientFor(stops: MaterialGradient): PackedLineGradient | null {
    if (!sameGradient(stops, this._gradientStops)) {
      this._gradientStops = stops;
      this._packedGradient = stops?.length ? packMaterialGradient(stops) : null;
    }
    if (!this._packedGradient) return null;
    if (!this._hasLineProgress) {
      if (!warnedGradientWithoutProgress) {
        warnedGradientWithoutProgress = true;
        console.warn(
          "polyline: `gradient` needs a `geojson` source with `lineMetrics: true`, which measures where each line lies on the whole line; other lines draw with `color`.",
        );
      }
      return null;
    }
    this._attachLineProgress();
    return this._packedGradient;
  }

  private _attachLineProgress(): void {
    const attribute = this._pendingLineProgress;
    if (!attribute) return;
    this._pendingLineProgress = undefined;
    this._lineProgressRange = lineProgressRangeOf(attribute);
    this.geometry.setAttribute("nvr_lineProgress", attribute);
    releaseAttributeAfterUpload(attribute);
  }

  private _attachLineDistanceAndEnds(): void {
    const attribute = this._pendingLineDistanceAndEnds;
    if (!attribute) return;
    this._pendingLineDistanceAndEnds = undefined;
    this.geometry.setAttribute("line_distance_and_ends", attribute);
    releaseAttributeAfterUpload(attribute);
  }

  _update(material: PolylineMaterial, active: boolean) {
    // If geometry initialization failed, keep mesh permanently invisible
    // to prevent WebGL errors from missing attributes/buffers
    if (this._geometryInitFailed) {
      this.visible = false;
      return;
    }

    const enhancer = this.getEnhancer();

    // Update mesh properties (not handled by enhancer).
    // Draped polylines render only through the offscreen bake, never the main
    // scene, and the Rust drape resolve — not this LOD `active` flag — decides
    // which baked tile is composited per terrain region. Tying bake visibility
    // to `active` makes the drape flicker on every LOD swap (the tile goes
    // invisible → bakes empty before its replacement is ready). Keep a draped
    // mesh bakeable whenever its material is shown, so every built tile stays a
    // stable drape source — the vector twin of a loaded raster texture.
    const shown = material.show ?? true;
    this.visible = enhancer.states().isTexturized ? shown : shown && active;
    this._layerColor = material.color ?? 0xffffff;
    this._layerHeight = material.height ?? 0;
    this.castShadow = !!material.castShadow;
    this.receiveShadow = !!material.receiveShadow;
    applyLitOption(this.material, material.lit);

    const base = enhancer.states();

    const dashArray = material.dashArray;
    const cap = (material.cap as LineCap | undefined) ?? "butt";
    if (cap !== this._cap || !sameDashArray(this._dashArray, dashArray)) {
      this._setMaterialLineDash(dashArray && Array.from(dashArray), cap);
    }

    // Build update props from material
    const minMaxHeights = material.__internal__?.minMaxHeights;
    enhancer.update({
      base: {
        // `material.color` is used only when `batchColorEnabled` is `false`.
        // Otherwise the color comes from the batch data texture.
        color: base.batchColorEnabled ? undefined : material.color,
        minMaxHeight:
          minMaxHeights !== undefined
            ? [minMaxHeights[0], minMaxHeights[1]]
            : undefined,
        addHeight: material.height,
        width: material.width,
        maxWidth: material.maxWidth,
        blur: material.blur,
        gradient: this._gradientFor(material.gradient),
        // After `gradient`, which measures it when the gradient first attaches
        // the progress.
        gradientRange: this._lineProgressRange,
        dashRow: this._dashRow,
        transparent: material.transparent,
        opacity: material.opacity,
        depthWrite: material.depthWrite,
        effectIdsMask:
          this.ctx.viewContext.selectiveEffectRegistry?.computeMask(
            material.effectIds ?? [],
          ) ?? 0,
        emissiveColor: material.emissiveColor ?? 0,
        emissiveIntensity: material.emissiveIntensity ?? 0,
      },
    });

    // Update material.lights flag based on isTexturized state
    // (lighting should be disabled for texturized/draped polylines)
    this.material.lights = !base.isTexturized;
  }

  /**
   * Get the enhancer, throwing if not initialized.
   * @throws Error if enhancer is not initialized
   */
  private getEnhancer(): NonNullable<typeof this._enhancedMaterial> {
    if (!this._enhancedMaterial) {
      throw new Error(
        "PolylineMesh material enhancer is not initialized. This usually indicates a failure during construction or geometry/material setup.",
      );
    }
    return this._enhancedMaterial;
  }

  get color() {
    return this.material.uniforms.color.value;
  }

  get draped(): boolean {
    return this.getEnhancer().states().isTexturized;
  }

  /**
   * See {@link DrapeBakedMesh}. A blurred edge draws translucent texels too.
   */
  get drapeTransparent(): boolean {
    const state = this._enhancedMaterial?.states();
    return !!state && drawsTranslucent(state);
  }

  /** See {@link DrapeBakedMesh}. A draped line's width follows the zoom. */
  readonly drapeZoomDependent = true;

  get emissiveColor(): number {
    return this.getEnhancer().states().emissiveColor;
  }
  get emissiveIntensity(): number {
    return this.getEnhancer().states().emissiveIntensity;
  }
  get effectIdsMask(): number {
    return this.getEnhancer().states().effectIdsMask;
  }

  /** Visible stroke width to restore after a pick-pass width bump. */
  private _pickSavedWidth?: number;

  onBeforePicking(pickingCoord?: Vector2) {
    const enhancer = this.getEnhancer();
    const width = enhancer.states().width;
    if (width < MIN_PICK_WIDTH) {
      this._pickSavedWidth = width;
      enhancer.update({ base: { pickable: true, width: MIN_PICK_WIDTH } });
    } else {
      enhancer.update({ base: { pickable: true } });
    }
    this.needsUpdate();

    const mutates = enhancer.mutates();
    if (pickingCoord) {
      mutates.setPickingCoord(pickingCoord);
    } else {
      mutates.setPickingCoord(PICKING_COORD_SENTINEL);
    }
  }

  onAfterPicking() {
    const enhancer = this.getEnhancer();
    if (this._pickSavedWidth !== undefined) {
      enhancer.update({
        base: { pickable: false, width: this._pickSavedWidth },
      });
      this._pickSavedWidth = undefined;
    } else {
      enhancer.update({ base: { pickable: false } });
    }
    this.needsUpdate();
    enhancer.mutates().setPickingCoord(PICKING_COORD_SENTINEL);
  }

  clone() {
    const cloned = new PolylineMesh(this.ctx) as this;
    cloned.geometry = this.geometry;
    cloned.material = this.material;
    cloned._enhancedMaterial = this._enhancedMaterial;
    cloned._pendingLineDistanceAndEnds = this._pendingLineDistanceAndEnds;
    cloned._pendingLineProgress = this._pendingLineProgress;
    cloned._hasLineProgress = this._hasLineProgress;
    cloned._lineProgressRange = this._lineProgressRange;
    cloned._gradientStops = this._gradientStops;
    cloned._packedGradient = this._packedGradient;
    return cloned;
  }

  dispose() {
    this._lineSegmentTexture.value?.dispose();
    // The gradient's ramp goes with the material, which clones share.
    const { viewContext } = this.ctx;
    viewContext.releaseLineDash(this._dashRow);
    this._dashRow = SOLID_DASH_ROW;
    for (const { row } of this._featureLineDashes.values()) {
      viewContext.releaseLineDash(row);
    }
    this._featureLineDashes.clear();
    viewContext.removeShadowMaterial(this.material);
  }
}
