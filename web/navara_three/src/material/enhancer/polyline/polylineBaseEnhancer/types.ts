import type {
  Color,
  DataTexture,
  Matrix4,
  Texture,
  Vector2,
  Vector3,
} from "three";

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
   * (`packLineGradient`); `null` removes it. Needs the geometry's
   * `nvr_lineProgress` attribute (the Rust geometry's `line_progress`).
   */
  gradient?: PackedLineGradient | null;
  /**
   * The progress range the geometry's lines cover, which the gradient's ramp
   * is baked over (MapLibre bakes one per tile's piece of a line). Defaults
   * to `[0, 1]`.
   */
  gradientRange?: [number, number];
  /**
   * The widest ramp texture the device takes (its `MAX_TEXTURE_SIZE`).
   * Defaults to `MAX_LINE_GRADIENT_RAMP_WIDTH`.
   */
  gradientMaxWidth?: number;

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
  /** Transition clock of the batch texture, bound as `nvr_transitionTime`. */
  batchTransitionTime?: UniformValue<number>;

  // When batchColorEnabled is true, material.color is set to white and actual colors come from batch texture
  batchColorEnabled?: boolean;
  /** A feature has its own blur in the batch texture; turns blending on. */
  batchBlurEnabled?: boolean;

  /**
   * Draws relative to the eye. A volume line (`isTexturized: false`) needs it:
   * its shader does not compile without.
   */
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
  gradientRange: [number, number];
  gradientMaxWidth: number;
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
  /** Not a per-material ref: `updateUniforms` binds the shared
   * `DRAPE_TEXELS_PER_PIXEL_UNIFORM`, which the compositor sets per bake. */
  uDrapeTexelsPerPixel?: UniformValue<number>;
  uLineDashRow: UniformValue<number>;
  uLineBlur: UniformValue<number>;
  /** The gradient's ramp; `null` until the line has a gradient. */
  nvr_tLineGradient: UniformValue<DataTexture | null>;
  /** The ramp's progress range: its start and 1 / its length. */
  nvr_uLineGradientRange: UniformValue<[number, number]>;
  /**
   * The gradient's straight-alpha sRGB color at progress 0, for lines
   * without progress (polygon outlines), which the ramp may not cover.
   */
  nvr_uLineGradientStart: UniformValue<[number, number, number, number]>;

  // Optional uniforms
  batchDataTexture?: UniformValue<Texture | null>;
  nvr_transitionTime?: UniformValue<number>;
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
    /** Set the transition clock ref, an external ref like the batch data texture. */
    setBatchTransitionTime: (time: UniformValue<number>) => void;
    /**
     * Set the picking coordinate.
     * This is needed to update the picking coordinate uniform.
     */
    setPickingCoord: (coord: Vector2) => void;
    /** Frees the gradient's ramp texture. */
    dispose: () => void;
    /**
     * Set external uniform references shared across materials.
     * These are typically passed from CommonUniforms and should be set once during mount.
     */
    setExternalRefs: (externalRefs: {
      batchDataTexture?: UniformValue<Texture | null>;
      batchTransitionTime?: UniformValue<number>;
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
