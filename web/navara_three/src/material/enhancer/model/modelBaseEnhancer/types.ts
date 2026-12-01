import type { Texture } from "three";

import type { UniformValue } from "../../../types";
import type { Mutates } from "../../MaterialEnhancer";

/**
 * Props for the model base enhancer.
 */
export type ModelBaseProps = {
  // Basic material props
  color?: number;
  metalness?: number;
  roughness?: number;

  transparent?: boolean;
  opacity?: number;
  depthWrite?: boolean;

  // Emissive (for selective effects)
  emissiveColor?: number;
  emissiveIntensity?: number;

  // Picking
  pickable?: boolean;

  // Selective Effect
  effectIdsMask?: number;

  // Batch texture
  batchDataTexture?: UniformValue<Texture | null>;
  /** Transition clock of the batch texture, bound as `nvr_transitionTime`. */
  batchTransitionTime?: UniformValue<number>;

  // When batchColorEnabled is true, material.color is the untinted base color and actual colors come from batch texture
  batchColorEnabled?: boolean;
};

/**
 * Immutable state for the model base enhancer.
 * This state is always replaced as a whole (never mutated).
 * Returned directly via states() - refresh after updates.
 */
export type ModelBaseState = Readonly<{
  pickable: boolean;
  emissiveColor: number;
  emissiveIntensity: number;
  effectIdsMask: number;
  // Batch texture state - when true, material.color is the untinted base color and colors come from batch texture
  batchColorEnabled: boolean;
}>;

/**
 * Mutable references (uniforms) for the model base enhancer.
 *
 * These are shared references with shader.uniforms and can be mutated directly
 * for efficient GPU uniform updates without shader recompilation.
 * Internal type - not exposed externally.
 */
export type ModelBaseRefs = {
  nvr_uPickable: UniformValue<number>;
  uEffectIdsMask: UniformValue<number>;
  uEmissiveIntensity: UniformValue<number>;

  // Optional uniforms
  batchDataTexture?: UniformValue<Texture | null>;
  nvr_transitionTime?: UniformValue<number>;
};

export type ModelBaseUniforms = Partial<ModelBaseRefs>;

/**
 * Mutation functions for the model base enhancer.
 * Includes `update(state)` to sync refs from state, plus additional methods.
 */
export type ModelBaseMutates = Mutates<
  ModelBaseState,
  ModelBaseUniforms,
  {
    /**
     * Set the batch data texture ref.
     * This is needed because batchDataTexture is an external ref passed via props.
     */
    setBatchDataTexture: (texture: UniformValue<Texture | null>) => void;
    /** Set the transition clock ref of the batch texture. */
    setBatchTransitionTime: (time: UniformValue<number>) => void;
  }
>;
