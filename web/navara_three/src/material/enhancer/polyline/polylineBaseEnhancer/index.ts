import { defaults } from "lodash-es";
import type { WebGLProgramParametersWithUniforms } from "three";
import invariant from "tiny-invariant";

import { SOLID_DASH_ROW } from "../../../../lineDash";
import type { MaterialEnhancer } from "../../MaterialEnhancer";

import { AVAILABLE_SHADERS, type SupportedMaterial } from "./material";
import { updateMaterialProps } from "./material";
import { createBaseMutates } from "./mutates";
import { transformShader } from "./shader";
import { DEFAULT_BASE_PROPS, DEFAULT_BASE_STATE, updateState } from "./state";
import type {
  PolylineBaseMutates,
  PolylineBaseProps,
  PolylineBaseState,
} from "./types";

/**
 * Factory function to create a polyline base enhancer.
 *
 * This enhancer handles:
 * - Color (via shader uniforms)
 * - Height (minMaxHeight) and width
 * - Clamp to ground (with ground normals support)
 * - Texturized rendering (draped on terrain)
 * - Picking
 * - Batch texture attributes (color, show, height, lineWidth, lineBlur)
 * - RTE (Relative-To-Eye) support for high-precision coordinates
 *
 * Supports ShaderMaterial with custom polyline shaders. `opacity` reaches the
 * volume shader as a uniform; it blends only with `transparent` or while the
 * line is blurred.
 *
 * @param material - The Three.js ShaderMaterial to enhance
 */
export function createPolylineBaseEnhancer(
  material: SupportedMaterial,
): MaterialEnhancer<
  SupportedMaterial,
  PolylineBaseProps,
  PolylineBaseState,
  PolylineBaseMutates,
  typeof AVAILABLE_SHADERS
> {
  // Internal state - immutable, always replaced as a whole
  let state: PolylineBaseState | null = null;
  // Internal mutates object (refs are hidden inside)
  let mutates: PolylineBaseMutates | null = null;
  let disposesWithMaterial = false;

  return {
    material,
    availableShaders: AVAILABLE_SHADERS,

    transformShader: (shader: WebGLProgramParametersWithUniforms): void => {
      invariant(
        state && mutates,
        "mount() must be called before transformShader",
      );
      transformShader(shader, state, mutates, material);
    },

    mount: (props: PolylineBaseProps): void => {
      const mergedProps = defaults({}, props, DEFAULT_BASE_PROPS);
      // Create initial state with useRTE from props (useRTE can't change after mount)
      const initialState = {
        ...DEFAULT_BASE_STATE,
        useRTE: mergedProps.useRTE,
      };
      state = updateState(mergedProps, initialState);
      // Create mutates (refs are created inside with default values)
      mutates = createBaseMutates(mergedProps.useRTE);
      mutates.update(state);
      // Set all external refs at once
      mutates.setExternalRefs({
        batchDataTexture: props.batchDataTexture,
        batchTransitionTime: props.batchTransitionTime,
        viewportAndPixelRatio: props.viewportAndPixelRatio,
        frustumNearFar: props.frustumNearFar,
        frustumRatio: props.frustumRatio,
        horizonMinHeight: props.horizonMinHeight,
        globeDepth: props.globeDepth,
        globeNormal: props.globeNormal,
        inverseProjectionMatrix: props.inverseProjectionMatrix,
        lineDashAtlas: props.lineDashAtlas,
        lineDashSegments: props.lineDashSegments,
      });
      updateMaterialProps(material, mergedProps, state);
      // The ramp texture lives as long as the material.
      if (!disposesWithMaterial) {
        disposesWithMaterial = true;
        material.addEventListener("dispose", () => mutates?.dispose());
      }
    },

    update: (props: PolylineBaseProps): void => {
      invariant(state && mutates, "mount() must be called before update");

      // Capture previous state for shader-affecting properties
      const prevIsTexturized = state.isTexturized;
      const prevGroundCulling = state.groundCulling;
      const prevUseGroundNormals = state.useGroundNormals;
      const prevDashed = state.dashRow !== SOLID_DASH_ROW;
      const prevBlurred = state.blur > 0;
      const prevGradient = state.gradient !== null;

      state = updateState(props, state);
      mutates.update(state);

      // Trigger shader recompilation if shader-affecting state changed
      if (
        state.isTexturized !== prevIsTexturized ||
        state.groundCulling !== prevGroundCulling ||
        state.useGroundNormals !== prevUseGroundNormals ||
        (state.dashRow !== SOLID_DASH_ROW) !== prevDashed ||
        state.blur > 0 !== prevBlurred ||
        (state.gradient !== null) !== prevGradient
      ) {
        material.needsUpdate = true;
      }

      if (props.batchDataTexture) {
        mutates.setBatchDataTexture(props.batchDataTexture);
      }
      if (props.batchTransitionTime) {
        mutates.setBatchTransitionTime(props.batchTransitionTime);
      }

      updateMaterialProps(material, props, state);
    },

    states: (): PolylineBaseState => {
      invariant(state, "mount() must be called before states");
      return state;
    },

    mutates: (): PolylineBaseMutates => {
      invariant(mutates, "mount() must be called before mutates");
      return mutates;
    },

    programCacheKey: (): string => {
      invariant(state, "mount() must be called before programCacheKey");
      // Return cache key based on state that affects shader sources/defines.
      return JSON.stringify({
        isTexturized: state.isTexturized,
        groundCulling: state.groundCulling,
        useGroundNormals: state.useGroundNormals,
        useRTE: state.useRTE,
        dashed: state.dashRow !== SOLID_DASH_ROW,
        blurred: state.blur > 0,
        gradient: state.gradient !== null,
        // Custom defines that may influence shader variants
        userDataDefines: material.userData?.defines ?? undefined,
      });
    },
  };
}

// Re-export public types
export type { PolylineBaseMutates, PolylineBaseProps, PolylineBaseState };

export { clampLineBlur, drawsTranslucent } from "./state";

export {
  bakeLineGradientRamp,
  LINE_GRADIENT_RAMP_WIDTH,
  lineGradientRampWidth,
  MAX_LINE_GRADIENT_RAMP_WIDTH,
  packLineGradient,
  packLineGradientHex,
  type LineGradientStop,
  type PackedLineGradient,
  type PackedLineGradientStop,
} from "./gradient";

// Re-export SupportedMaterial for use by composing enhancers
export type { SupportedMaterial } from "./material";

// Re-export marker types for composing enhancers
export {
  POLYLINE_BASE_SHADER_MARKERS,
  createPolylineBaseShaderReplacer,
} from "./markers";
