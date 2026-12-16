import type { Material } from "three";

import type {
  BatchedAttributeName,
  BatchTextureSupport,
} from "../../../batchTexture";
import type { MaterialEnhancer, ShaderName } from "../MaterialEnhancer";
import type { ShaderMarkers } from "../ShaderReplacer";

/* eslint-disable @typescript-eslint/no-explicit-any -- any enhancer, whatever its state and props */
type InferProps<E> =
  E extends MaterialEnhancer<any, infer P, any, any, any> ? P : never;

export type AnyShaderEnhancer = MaterialEnhancer<
  Material,
  any,
  any,
  any,
  readonly ShaderName[]
>;
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * The shader paths of one enhancer that its tests cover: the unit test
 * (`testShaderCompatibility`) transforms each declared shader with each
 * props case as a string, and `shaderCompile.browser.test.ts` compiles the
 * same cases on a WebGL2 driver. An enhancer that declares only "shader"
 * supplies a ShaderMaterial's whole shader instead of patching a ShaderLib
 * one, so there is nothing to transform: only the browser test uses its
 * cases.
 */
export type ShaderCases<E extends AnyShaderEnhancer = AnyShaderEnhancer> = {
  enhancerName: string;
  createEnhancer: (material: Material) => E;
  /** Props whose shader paths differ. */
  propsTests: {
    name: string;
    props: InferProps<E>;
    /** Attributes its mesh never styles per feature with these props. */
    batchOmits?: BatchedAttributeName[];
  }[];
  /** Markers every transformed shader keeps. */
  markers: ShaderMarkers;
  /**
   * The per-feature attributes the enhancer's mesh styles through a batch
   * texture, when it has one: the browser test compiles each case once more
   * with every one of them written.
   */
  batchSupport?: BatchTextureSupport;
};

/** Types `cases` against its enhancer's props. */
export function defineShaderCases<E extends AnyShaderEnhancer>(
  cases: ShaderCases<E>,
): ShaderCases<E> {
  return cases;
}
