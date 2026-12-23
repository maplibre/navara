import {
  buildCompositeFragmentShader,
  composeCompositeContributions,
  compositeSlotMarker,
  COMPOSITE_VERTEX_SHADER,
  createCompositeLayerEnhancers,
} from "../material/enhancer/tileComposite";

import type { CompositeFeatures } from "./types";

// Re-exported from the composite enhancer modules so existing import sites
// (tests, index) keep resolving them from here.
export { compositeSlotMarker, COMPOSITE_VERTEX_SHADER };

/**
 * Produce the fragment shader for the offscreen composite pass.
 *
 * It emits one block per compact slot (see `planSlots`). What a slot holds,
 * raster or vector, reaches it through uniforms only.
 *
 * Each expression (hillshade, elevation heatmap, watermask) is owned by a
 * composite layer enhancer; `createCompositeLayerEnhancers` builds the chain for
 * this feature set and `composeCompositeContributions` folds it onto the base
 * enhancer's skeleton. CPU branch elision falls out naturally: an inactive
 * enhancer contributes empty GLSL, so absent features cost nothing.
 * `writesNormal` declares the normal output for an atlas that has it.
 */
export function generateCompositeFragmentShader(
  numTextures: number,
  features: CompositeFeatures,
  writesNormal = true,
): string {
  const enhancers = createCompositeLayerEnhancers(features);
  const contributions = composeCompositeContributions(enhancers, numTextures);
  return buildCompositeFragmentShader(numTextures, contributions, writesNormal);
}
