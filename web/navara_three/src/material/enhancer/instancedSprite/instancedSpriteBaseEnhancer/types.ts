import type { Color, Matrix4, Texture, Vector2, Vector3 } from "three";

import type { UniformValue } from "../../../types";
import type { Mutates } from "../../MaterialEnhancer";

/**
 * Props for the instancedSprite base enhancer.
 */
export type InstancedSpriteBaseProps = {
  // Immutable after mount
  useRTE?: boolean;
  billboard?: boolean;
  /** Whether the geometry carries an `instanceBearing` attribute, which the
   *  shader adds to the resolved rotation. Set by along-line placement, where
   *  each anchor knows its line's tangent. */
  instanceBearing?: boolean;

  // Mutable state
  scale?: number;
  /** The anchor's position on the quad, corners at ±0.5, y up
   *  (`spriteCenter` in `material/anchor.ts`). */
  anchor?: [number, number];
  /** Shift from the anchor point, x right and y down, in the unit of the
   *  size. */
  offset?: [number, number];
  /** Screen-pixel shift of the drawn quad, x right and y down. */
  translate?: [number, number];
  /** `true` keeps `translate` on the screen axes; `false` turns it with the
   *  camera heading (MapLibre's `*-translate-anchor: map`). */
  translateViewport?: boolean;
  /** `false` (the default) keeps the quad in the screen plane; `true` lays it
   *  on the globe surface around the anchor, wrapped to its curvature.
   *  Material-level default; per-feature overrides come from the batch data
   *  texture. */
  flatFacing?: boolean;
  /** Whether the quad turns with the camera (`true`) or with the map.
   *  Material-level default. */
  rotateWithCamera?: boolean;
  /** Spin of the quad inside its own plane about the anchor, in **degrees**,
   *  clockwise seen from the front. Converted to radians in state. */
  rotation?: number;
  sizeInMeters?: boolean;
  /** `scale` multiplies the image's pixel height (billboards only). */
  sizeRelativeToImage?: boolean;
  /** Whether `color` tints images that are not SDF icons (billboards only). */
  tintImages?: boolean;
  offsetDepth?: boolean;
  alphaTest?: number;
  pickable?: boolean;

  // Mesh-level style defaults; per-feature overrides come from the batch
  // data texture.
  color?: number;
  opacity?: number;
  addHeight?: number;

  // SelectiveEffect
  effectIdsMask?: number;
  emissiveColor?: number;
  emissiveIntensity?: number;

  // Halo around SDF icons (billboards only), width and blur in screen px.
  outlineColor?: number;
  outlineOpacity?: number;
  outlineWidth?: number;
  outlineBlur?: number;

  // Material properties (set directly on material, not via uniforms)
  transparent?: boolean;
  depthTest?: boolean;
  /** Cull faces seen from behind (`FrontSide`); `false` (the default) draws
   *  both sides (`DoubleSide`). */
  backfaceCulling?: boolean;

  // External uniform refs / values (may change over time)
  rtcCenter?: [number, number, number];
  texture?: UniformValue<Texture | null>;
  /** Shared batch data texture ref; growth swaps its `.value` in place. */
  batchDataTexture?: UniformValue<Texture | null>;
  /** Transition clock of the batch texture, bound as `nvr_transitionTime`. */
  batchTransitionTime?: UniformValue<number>;
  /** Billboard atlas dimensions in pixels; normalizes instanceUvRect in the shader. */
  atlasSize?: [number, number];
  fovRad?: number;
  screenHeightPx?: number;
};

/**
 * Immutable state snapshot for the instancedSprite base enhancer.
 * This state is always replaced as a whole (never mutated).
 */
export type InstancedSpriteBaseState = Readonly<{
  // Immutable after mount
  useRTE: boolean;
  billboard: boolean;
  instanceBearing: boolean;

  // Mutable
  scale: number;
  anchor: [number, number];
  offset: [number, number];
  translate: [number, number];
  translateViewport: boolean;
  flatFacing: boolean;
  rotateWithCamera: boolean;
  rotation: number; // pre-converted: degrees -> radians
  sizeInMeters: boolean;
  sizeRelativeToImage: boolean;
  tintImages: boolean;
  offsetDepth: boolean;
  alphaTest: number;
  pickable: boolean;
  color: number;
  opacity: number;
  addHeight: number;
  effectIdsMask: number;
  emissiveColor: number;
  emissiveIntensity: number;
  outlineColor: number;
  outlineOpacity: number;
  outlineWidth: number;
  outlineBlur: number;

  // Material properties
  transparent: boolean;
  depthTest: boolean;
  backfaceCulling: boolean;

  // External ref state
  atlasSize: [number, number];
  fovRad: number;
  screenHeightPx: number;
}>;

/**
 * Mutable references (uniforms) for the instancedSprite base enhancer.
 * These are shared references with shader.uniforms.
 * Internal type - not exposed externally.
 */
export type InstancedSpriteBaseRefs = {
  uRTCCenter: UniformValue<Vector3>;
  uRTCCenterView: UniformValue<Vector3>;
  uEyeRTELow: UniformValue<Vector3>;
  uEyeRTEHigh: UniformValue<Vector3>;
  /** Always 1.0 — blocks fast-math reassociation of the RTE recombination. */
  u_rteOne?: UniformValue<number>;
  uScale: UniformValue<number>;
  uColor: UniformValue<Color>;
  uOpacity: UniformValue<number>;
  uAddHeight: UniformValue<number>;
  uAnchor: UniformValue<Vector2>;
  uOffset: UniformValue<Vector2>;
  uTranslate: UniformValue<Vector2>;
  uTranslateViewport: UniformValue<boolean>;
  uFlatFacing: UniformValue<boolean>;
  uRotateWithCamera: UniformValue<boolean>;
  uRotation: UniformValue<number>;
  uSizeInMeters: UniformValue<boolean>;
  uSizeRelativeToImage: UniformValue<boolean>;
  uTintImages: UniformValue<boolean>;
  uOffsetDepth: UniformValue<boolean>;
  uAlphaTest: UniformValue<number>;
  uFarPlane: UniformValue<number>;
  uAtlasSize: UniformValue<Vector2>;
  nvr_uPickable: UniformValue<number>;
  uEffectIdsMask: UniformValue<number>;
  uEmissiveColor: UniformValue<Color>;
  uEmissiveIntensity: UniformValue<number>;
  uOutlineColor: UniformValue<Color>;
  uOutlineOpacity: UniformValue<number>;
  uOutlineWidth: UniformValue<number>;
  uOutlineBlur: UniformValue<number>;
  uFovRad: UniformValue<number>;
  uScreenHeightPx: UniformValue<number>;

  // External ref - only present in billboard mode
  uTexture?: UniformValue<Texture | null>;

  // Shared batch data texture ref (set once per-feature styling starts)
  batchDataTexture?: UniformValue<Texture | null>;
  nvr_transitionTime?: UniformValue<number>;
};

export type InstancedSpriteBaseUniforms = Partial<InstancedSpriteBaseRefs>;

/**
 * Mutation functions for the instancedSprite base enhancer.
 */
export type InstancedSpriteBaseMutates = Mutates<
  InstancedSpriteBaseState,
  InstancedSpriteBaseUniforms,
  {
    /**
     * Update RTE uniforms per-frame.
     * Calls encodePosition internally to split camera position into high/low.
     */
    updateRteUniforms: (
      cameraX: number,
      cameraY: number,
      cameraZ: number,
      state: InstancedSpriteBaseState,
    ) => void;
    /**
     * Update the RTC uniforms per-frame. Transforms the RTC center into view
     * space on the CPU (float64) so the shader avoids a large-coordinate
     * float32 subtraction that would otherwise cause jitter.
     */
    updateRtcUniforms: (
      viewMatrix: Matrix4,
      state: InstancedSpriteBaseState,
    ) => void;
    /**
     * Update far plane per-frame from camera.
     */
    updateFarPlane: (far: number) => void;

    /**
     * Update FOV per-frame from camera, in radians.
     */
    updateFovRad: (fovRad: number) => void;

    /**
     * Update screen height per-frame from renderer size, in pixels.
     */
    updateScreenHeightPx: (height: number) => void;

    /**
     * Set texture external ref.
     */
    setTexture: (texture: UniformValue<Texture | null>) => void;

    /**
     * Set the batch data texture ref (an external ref shared with the
     * batchTexture core, whose `.value` is swapped on growth).
     */
    setBatchDataTexture: (texture: UniformValue<Texture | null>) => void;
    /** Set the transition clock ref of the batch texture. */
    setBatchTransitionTime: (time: UniformValue<number>) => void;
  }
>;
