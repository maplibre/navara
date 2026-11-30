import type { Color, Matrix4, Texture, Vector2, Vector3 } from "three";

import type { UniformValue } from "../../../types";
import type { Mutates } from "../../MaterialEnhancer";

import type { PackedLineGradient } from "./gradient";

/**
 * Props for the polyline base enhancer.
 */
export type PolylineBaseProps = {
  // Basic material props
  color?: number;

  transparent?: boolean;
  opacity?: number;
  depthWrite?: boolean;

  // Height/width
  minMaxHeight?: [number, number];
  /**
   * Height range of the terrain under a `groundCulling` line. A dash pattern
   * lifts the points it reads from the segment table, which lie on the
   * ellipsoid, to its middle. `minMaxHeight` encloses it, plus the volume's
   * allowance for the curvature.
   */
  groundHeightRange?: [number, number];
  addHeight?: number;
  width?: number;
  maxWidth?: number;
  /** Softens the line's edge over this many pixels; `0` draws a hard edge. */
  blur?: number;
  /**
   * Colors the line along its length instead of with `color`
   * (`packLineGradient`); `null` removes it. Volume lines only, and only of
   * a geometry with one line, whose length is `lineLength`.
   */
  gradient?: PackedLineGradient | null;
  /**
   * Length of a volume line in meters, as its lengths so far are measured
   * (`PolylineGeometryData.lineLength`). Needed while it has a `gradient`.
   */
  lineLength?: number;

  /**
   * Row of the line's dash pattern in `lineDashAtlas` (`LineDashAtlas.register`);
   * `SOLID_DASH_ROW` draws a solid line.
   */
  dashRow?: number;
  /** The view's dash pattern atlas (`LineDashAtlas.uniform`). */
  lineDashAtlas?: { value: Texture | null | undefined };
  /**
   * A volume line's segment table (`createLineSegmentTextureReleasedOnUpload`), needed while
   * the line has a dash pattern.
   */
  lineDashSegments?: { value: Texture | null | undefined };

  isTexturized?: boolean;

  /** Drape render-target side length in texels; scales the texturized shader's
   * pixel-denominated line width (TileTextureCompositor.size). */
  drapeRtSize?: number;

  // Picking
  pickable?: boolean;

  /**
   * Draw the line on the terrain: keep fragments whose ground point, read from
   * the globe depth, lies within half a line width of the segment. Needs
   * `globeDepth`, `inverseProjectionMatrix`, and a `minMaxHeight` enclosing
   * the terrain.
   */
  groundCulling?: boolean;

  /**
   * Light a `groundCulling` line with the terrain normal. Needs
   * `globeNormal`.
   */
  useGroundNormals?: boolean;
  globeDepth?: { value: Texture | null | undefined };
  globeNormal?: { value: Texture | null | undefined };
  inverseProjectionMatrix?: { value: Matrix4 | null | undefined };

  // SelectiveEffect
  effectIdsMask?: number;
  emissiveColor?: number;
  emissiveIntensity?: number;

  // External uniforms (passed from CommonUniforms)
  // Note: These use tuple types matching CommonUniforms, not Three.js Vector types
  viewportAndPixelRatio?: {
    value: [x: number, y: number, z: number] | undefined | null;
  };
  frustumNearFar?: { value: [x: number, y: number] | undefined | null };
  frustumRatio?: {
    value: [x: number, y: number, z: number, w: number] | undefined | null;
  };
  /** Height the ellipsoid is shrunk by for horizon culling, bound as `nvrHorizonMinHeight`. */
  horizonMinHeight?: { value: number };

  // Batch texture
  batchDataTexture?: UniformValue<Texture | null>;

  // When batchColorEnabled is true, material.color is set to white and actual colors come from batch texture
  batchColorEnabled?: boolean;
  /** A feature has its own blur in the batch texture; turns blending on. */
  batchBlurEnabled?: boolean;

  // RTE (Relative To Eye) support
  useRTE?: boolean;
};

/**
 * Immutable state for the polyline base enhancer.
 * This state is always replaced as a whole (never mutated).
 * Returned directly via states() - refresh after updates.
 */
export type PolylineBaseState = Readonly<{
  useRTE: boolean;
  isTexturized: boolean;
  drapeRtSize: number;
  pickable: boolean;
  groundCulling: boolean;
  useGroundNormals: boolean;
  effectIdsMask: number;
  emissiveColor: number;
  emissiveIntensity: number;
  minMaxHeight: [number, number];
  groundHeightRange: [number, number];
  addHeight: number;
  width: number;
  maxWidth: number;
  blur: number;
  gradient: PackedLineGradient | null;
  lineLength: number;
  dashRow: number;
  color: number;
  /**
   * The requested `transparent`; a blurred line, or one whose gradient has a
   * translucent stop, blends regardless.
   */
  transparent: boolean;
  opacity: number;
  // Batch texture state - when true, material.color is white and colors come from batch texture
  batchColorEnabled: boolean;
  batchBlurEnabled: boolean;
}>;

/**
 * Mutable references (uniforms) for the polyline base enhancer.
 *
 * These are shared references with shader.uniforms and can be mutated directly
 * for efficient GPU uniform updates without shader recompilation.
 * Internal type - not exposed externally.
 */
export type PolylineBaseRefs = {
  // Core uniforms
  minMaxHeightAndWidth: UniformValue<[number, number, number]>;
  nvr_uGroundHeightRange: UniformValue<[number, number]>;
  maxWidth: UniformValue<number>;
  uAddHeight: UniformValue<number>;
  color: UniformValue<Color>;
  nvr_uPickable: UniformValue<number>;
  uEffectIdsMask: UniformValue<number>;
  uEmissiveColor: UniformValue<Vector3>;
  uEmissiveIntensity: UniformValue<number>;
  uOpacity: UniformValue<number>;
  nvr_uPickingCoord: UniformValue<Vector2>;
  uDrapeRtSize: UniformValue<number>;
  uLineDashRow: UniformValue<number>;
  uLineBlur: UniformValue<number>;
  nvr_uLineGradientProgress: UniformValue<Float32Array>;
  nvr_uLineGradientColors: UniformValue<Float32Array>;
  nvr_uLineGradientStopCount: UniformValue<number>;
  nvr_uLineLength: UniformValue<number>;

  // Optional uniforms
  batchDataTexture?: UniformValue<Texture | null>;
  tLineDashAtlas?: { value: Texture | null | undefined };
  tLineDashSegments?: { value: Texture | null | undefined };
  tGlobeDepth?: { value: Texture | null | undefined };
  tGlobeNormal?: { value: Texture | null | undefined };
  inverseProjectionMatrix?: { value: Matrix4 | null | undefined };

  // External shared uniforms (references passed from CommonUniforms)
  // Note: These use tuple types matching CommonUniforms, not Three.js Vector types
  viewportAndPixelRatio?: {
    value: [x: number, y: number, z: number] | undefined | null;
  };
  frustumNearFar?: { value: [x: number, y: number] | undefined | null };
  frustumRatio?: {
    value: [x: number, y: number, z: number, w: number] | undefined | null;
  };
  nvrHorizonMinHeight?: { value: number };

  // RTE uniforms (only present if useRTE is true)
  modelViewMatrixRTE?: UniformValue<Matrix4>;
  u_cameraPositionHigh?: UniformValue<Vector3>;
  u_cameraPositionLow?: UniformValue<Vector3>;
  /** Always 1.0 — blocks fast-math reassociation of the RTE recombination. */
  u_rteOne?: UniformValue<number>;
};

export type PolylineBaseUniforms = Partial<PolylineBaseRefs>;

/**
 * Mutation functions for the polyline base enhancer.
 * Includes `update(state)` to sync refs from state, plus additional methods.
 */
export type PolylineBaseMutates = Mutates<
  PolylineBaseState,
  PolylineBaseUniforms,
  {
    /**
     * Update RTE (Relative-To-Eye) uniforms for high-precision rendering.
     * Call this per-frame to update the model-view matrix and camera position.
     * Does nothing if RTE is not enabled.
     *
     * @param modelViewMatrixRTE - The model-view matrix in RTE coordinates
     * @param cameraPositionHigh - High-precision component of camera position
     * @param cameraPositionLow - Low-precision component of camera position
     * @param state - PolylineBaseState
     */
    updateRteUniforms: (
      modelViewMatrixRTE: Matrix4,
      cameraPositionHigh: Vector3,
      cameraPositionLow: Vector3,
      state: PolylineBaseState,
    ) => void;
    /**
     * Set the batch data texture ref.
     * This is needed because batchDataTexture is an external ref passed via props.
     */
    setBatchDataTexture: (texture: UniformValue<Texture | null>) => void;
    /**
     * Set the picking coordinate.
     * This is needed to update the picking coordinate uniform.
     */
    setPickingCoord: (coord: Vector2) => void;
    /**
     * Set external uniform references shared across materials.
     * These are typically passed from CommonUniforms and should be set once during mount.
     */
    setExternalRefs: (externalRefs: {
      batchDataTexture?: UniformValue<Texture | null>;
      viewportAndPixelRatio?: {
        value: [x: number, y: number, z: number] | undefined | null;
      };
      frustumNearFar?: { value: [x: number, y: number] | undefined | null };
      frustumRatio?: {
        value: [x: number, y: number, z: number, w: number] | undefined | null;
      };
      horizonMinHeight?: { value: number };
      globeDepth?: { value: Texture | null | undefined };
      globeNormal?: { value: Texture | null | undefined };
      inverseProjectionMatrix?: { value: Matrix4 | null | undefined };
      lineDashAtlas?: { value: Texture | null | undefined };
      lineDashSegments?: { value: Texture | null | undefined };
    }) => void;
  }
>;
