import { RTE_ONE_UNIFORM } from "@navaramap/three-api";
import {
  ClampToEdgeWrapping,
  Color as ThreeColor,
  DataTexture,
  LinearFilter,
  Matrix4 as ThreeMatrix4,
  NearestFilter,
  NoColorSpace,
  RGBAFormat,
  Texture,
  UniformsLib,
  UnsignedByteType,
  Vector2 as ThreeVector2,
  Vector3 as ThreeVector3,
} from "three";

import { DRAPE_TEXELS_PER_PIXEL_UNIFORM } from "../../../../tileTexture/drapeLineScale";
import type { UniformValue } from "../../../types";

import {
  bakeLineGradientRamp,
  lineGradientColorAt,
  lineGradientRampWidth,
  type PackedLineGradient,
} from "./gradient";
import { DEFAULT_BASE_PROPS } from "./state";
import type {
  PolylineBaseMutates,
  PolylineBaseRefs,
  PolylineBaseState,
} from "./types";

/**
 * Default refs with initial values.
 * These are cloned in createBaseMutates and synced from state via update().
 */
const DEFAULT_BASE_REFS: PolylineBaseRefs = {
  minMaxHeightAndWidth: { value: [0, 0, 1] },
  nvr_uGroundHeightRange: { value: [0, 0] },
  maxWidth: { value: 10000 },
  uAddHeight: { value: 0 },
  color: { value: new ThreeColor(0xffffff) },
  nvr_uPickable: { value: 0 },
  uEffectIdsMask: { value: 0 },
  uEmissiveColor: { value: new ThreeVector3(0, 0, 0) },
  uEmissiveIntensity: { value: 0 },
  uOpacity: { value: 1 },
  nvr_uPickingCoord: { value: new ThreeVector2(-1, -1) },
  uDrapeRtSize: { value: DEFAULT_BASE_PROPS.drapeRtSize },
  uLineDashRow: { value: DEFAULT_BASE_PROPS.dashRow },
  uLineBlur: { value: DEFAULT_BASE_PROPS.blur },
  nvr_tLineGradient: { value: null },
  nvr_uLineGradientRange: { value: [0, 1] },
  nvr_uLineGradientStart: { value: [0, 0, 0, 0] },
};

/**
 * Writes a gradient's ramp into `texture`, creating it on the first one. The
 * texels are straight-alpha sRGB values the shader decodes itself, so the
 * texture has no color space; a stepped gradient is sampled without
 * filtering, as MapLibre samples a `step` expression.
 */
const writeGradientRamp = (
  texture: DataTexture | null,
  gradient: PackedLineGradient,
  range: readonly [number, number],
  maxWidth: number,
): DataTexture => {
  const width = lineGradientRampWidth(gradient, range, maxWidth);
  // A texture keeps its size; another width takes a new one.
  if (texture && texture.image.width !== width) texture.dispose();
  const ramp =
    texture?.image.width === width
      ? texture
      : new DataTexture(
          new Uint8Array(width * 4),
          width,
          1,
          RGBAFormat,
          UnsignedByteType,
        );
  bakeLineGradientRamp(gradient, range, ramp.image.data as Uint8Array);
  ramp.colorSpace = NoColorSpace;
  ramp.wrapS = ClampToEdgeWrapping;
  ramp.wrapT = ClampToEdgeWrapping;
  ramp.generateMipmaps = false;
  ramp.minFilter = gradient.stepped ? NearestFilter : LinearFilter;
  ramp.magFilter = gradient.stepped ? NearestFilter : LinearFilter;
  ramp.needsUpdate = true;
  return ramp;
};

/**
 * Create mutation functions for the polyline base enhancer.
 * Refs are created internally and captured via closure.
 *
 * @param useRTE - Whether RTE is enabled (determines if RTE refs are created)
 */
export const createBaseMutates = (useRTE: boolean): PolylineBaseMutates => {
  // Clone defaults so each enhancer instance gets independent ref objects
  const refs = structuredClone(DEFAULT_BASE_REFS) as PolylineBaseRefs;

  // Restore Three.js objects (structuredClone creates plain objects for Three.js types)
  refs.color.value = new ThreeColor(0xffffff);
  refs.uEmissiveColor.value = new ThreeVector3(0, 0, 0);
  refs.nvr_uPickingCoord.value = new ThreeVector2(-1, -1);

  // Conditionally create RTE refs (useRTE can't change after mount)
  if (useRTE) {
    refs.modelViewMatrixRTE = { value: new ThreeMatrix4() };
    refs.u_cameraPositionHigh = { value: new ThreeVector3() };
    refs.u_cameraPositionLow = { value: new ThreeVector3() };
  }

  // The gradient and range whose ramp the texture holds; a packed gradient is
  // never mutated, so the same object needs no copy.
  let uploadedGradient: PolylineBaseState["gradient"] = null;
  let uploadedRange: PolylineBaseState["gradientRange"] | null = null;

  return {
    update: (state) => {
      // Sync refs from state
      refs.minMaxHeightAndWidth.value = [
        state.minMaxHeight[0],
        state.minMaxHeight[1],
        state.width,
      ];
      refs.nvr_uGroundHeightRange.value = [
        state.groundHeightRange[0],
        state.groundHeightRange[1],
      ];
      refs.maxWidth.value = state.maxWidth;
      refs.uAddHeight.value = state.addHeight;
      refs.nvr_uPickable.value = state.pickable ? 1 : 0;
      refs.uEffectIdsMask.value = state.effectIdsMask;
      const c = state.emissiveColor;
      refs.uEmissiveColor.value.set(
        ((c >> 16) & 0xff) / 255,
        ((c >> 8) & 0xff) / 255,
        (c & 0xff) / 255,
      );
      refs.uEmissiveIntensity.value = state.emissiveIntensity;
      refs.uOpacity.value = state.opacity;
      refs.uDrapeRtSize.value = state.drapeRtSize;
      refs.uLineDashRow.value = state.dashRow;
      refs.uLineBlur.value = state.blur;
      const range = state.gradientRange;
      if (
        state.gradient &&
        (state.gradient !== uploadedGradient ||
          range[0] !== uploadedRange?.[0] ||
          range[1] !== uploadedRange?.[1])
      ) {
        uploadedGradient = state.gradient;
        uploadedRange = range;
        refs.nvr_tLineGradient.value = writeGradientRamp(
          refs.nvr_tLineGradient.value,
          state.gradient,
          range,
          state.gradientMaxWidth,
        );
        refs.nvr_uLineGradientStart.value = lineGradientColorAt(
          state.gradient,
          0,
        );
        refs.nvr_uLineGradientRange.value = [
          range[0],
          range[1] > range[0] ? 1 / (range[1] - range[0]) : 0,
        ];
      }

      // Update color uniform using Color.setHex()
      refs.color.value.setHex(state.color);
    },
    updateUniforms: (uniforms, state) => {
      // Include Three.js lighting uniforms
      Object.assign(uniforms, UniformsLib["lights"]);

      // Assign core uniform refs to shader.uniforms
      uniforms.minMaxHeightAndWidth = refs.minMaxHeightAndWidth;
      uniforms.nvr_uGroundHeightRange = refs.nvr_uGroundHeightRange;
      uniforms.maxWidth = refs.maxWidth;
      uniforms.uAddHeight = refs.uAddHeight;
      uniforms.color = refs.color;
      uniforms.nvr_uPickable = refs.nvr_uPickable;
      uniforms.uEffectIdsMask = refs.uEffectIdsMask;
      uniforms.uEmissiveColor = refs.uEmissiveColor;
      uniforms.uEmissiveIntensity = refs.uEmissiveIntensity;
      uniforms.uOpacity = refs.uOpacity;
      uniforms.nvr_uPickingCoord = refs.nvr_uPickingCoord;
      uniforms.uDrapeRtSize = refs.uDrapeRtSize;
      uniforms.uDrapeTexelsPerPixel = DRAPE_TEXELS_PER_PIXEL_UNIFORM;
      uniforms.uLineDashRow = refs.uLineDashRow;
      uniforms.uLineBlur = refs.uLineBlur;
      uniforms.nvr_tLineGradient = refs.nvr_tLineGradient;
      uniforms.nvr_uLineGradientRange = refs.nvr_uLineGradientRange;
      uniforms.nvr_uLineGradientStart = refs.nvr_uLineGradientStart;
      if (refs.tLineDashAtlas) {
        uniforms.tLineDashAtlas = refs.tLineDashAtlas;
      }
      if (refs.tLineDashSegments) {
        uniforms.tLineDashSegments = refs.tLineDashSegments;
      }

      // RTE uniforms
      if (
        state.useRTE &&
        refs.modelViewMatrixRTE &&
        refs.u_cameraPositionHigh &&
        refs.u_cameraPositionLow
      ) {
        uniforms.u_cameraPositionHigh = refs.u_cameraPositionHigh;
        uniforms.u_cameraPositionLow = refs.u_cameraPositionLow;
        uniforms.modelViewMatrixRTE = refs.modelViewMatrixRTE;
        uniforms.u_rteOne = RTE_ONE_UNIFORM;
      }

      // Batch texture
      if (refs.batchDataTexture) {
        uniforms.batchDataTexture = refs.batchDataTexture;
      }
      if (refs.nvr_transitionTime) {
        uniforms.nvr_transitionTime = refs.nvr_transitionTime;
      }

      // External shared uniforms
      if (refs.viewportAndPixelRatio) {
        uniforms.viewportAndPixelRatio = refs.viewportAndPixelRatio;
      }
      if (refs.frustumNearFar) {
        uniforms.frustumNearFar = refs.frustumNearFar;
      }
      if (refs.frustumRatio) {
        uniforms.frustumRatio = refs.frustumRatio;
      }
      if (refs.nvrHorizonMinHeight) {
        uniforms.nvrHorizonMinHeight = refs.nvrHorizonMinHeight;
      }

      // Ground culling reads the globe depth buffer and unprojects it.
      if (
        state.groundCulling &&
        refs.tGlobeDepth &&
        refs.inverseProjectionMatrix
      ) {
        uniforms.tGlobeDepth = refs.tGlobeDepth;
        uniforms.inverseProjectionMatrix = refs.inverseProjectionMatrix;
        if (state.useGroundNormals && refs.tGlobeNormal) {
          uniforms.tGlobeNormal = refs.tGlobeNormal;
        }
      }
    },
    dispose: (): void => {
      refs.nvr_tLineGradient.value?.dispose();
      refs.nvr_tLineGradient.value = null;
      uploadedGradient = null;
      uploadedRange = null;
    },
    setBatchDataTexture: (texture: UniformValue<Texture | null>): void => {
      refs.batchDataTexture = texture;
    },
    setBatchTransitionTime: (time: UniformValue<number>): void => {
      refs.nvr_transitionTime = time;
    },
    setPickingCoord: (coord: ThreeVector2): void => {
      refs.nvr_uPickingCoord.value.copy(coord);
    },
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
      inverseProjectionMatrix?: { value: ThreeMatrix4 | null | undefined };
      lineDashAtlas?: { value: Texture | null | undefined };
      lineDashSegments?: { value: Texture | null | undefined };
    }): void => {
      if (externalRefs.batchDataTexture) {
        refs.batchDataTexture = externalRefs.batchDataTexture;
      }
      if (externalRefs.batchTransitionTime) {
        refs.nvr_transitionTime = externalRefs.batchTransitionTime;
      }
      if (externalRefs.viewportAndPixelRatio) {
        refs.viewportAndPixelRatio = externalRefs.viewportAndPixelRatio;
      }
      if (externalRefs.frustumNearFar) {
        refs.frustumNearFar = externalRefs.frustumNearFar;
      }
      if (externalRefs.frustumRatio) {
        refs.frustumRatio = externalRefs.frustumRatio;
      }
      if (externalRefs.horizonMinHeight) {
        refs.nvrHorizonMinHeight = externalRefs.horizonMinHeight;
      }
      if (externalRefs.globeDepth) {
        refs.tGlobeDepth = externalRefs.globeDepth;
      }
      if (externalRefs.globeNormal) {
        refs.tGlobeNormal = externalRefs.globeNormal;
      }
      if (externalRefs.inverseProjectionMatrix) {
        refs.inverseProjectionMatrix = externalRefs.inverseProjectionMatrix;
      }
      if (externalRefs.lineDashAtlas) {
        refs.tLineDashAtlas = externalRefs.lineDashAtlas;
      }
      if (externalRefs.lineDashSegments) {
        refs.tLineDashSegments = externalRefs.lineDashSegments;
      }
    },
    updateRteUniforms: (
      modelViewMatrixRTE: ThreeMatrix4,
      cameraPositionHigh: ThreeVector3,
      cameraPositionLow: ThreeVector3,
      state: PolylineBaseState,
    ): void => {
      if (!state.useRTE) return;
      if (refs.modelViewMatrixRTE) {
        refs.modelViewMatrixRTE.value.copy(modelViewMatrixRTE);
      }
      if (refs.u_cameraPositionHigh) {
        refs.u_cameraPositionHigh.value.copy(cameraPositionHigh);
      }
      if (refs.u_cameraPositionLow) {
        refs.u_cameraPositionLow.value.copy(cameraPositionLow);
      }
    },
  };
};
