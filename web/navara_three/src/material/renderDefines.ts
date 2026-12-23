import type { Material } from "three";

import { GBUFFER_DEFINE_NAMES } from "./gbufferLayout";
import {
  NVR_BLENDED_DEFINE,
  NVR_UNLIT_SCENE_DEFINE,
  overrideMaterialsForMRT,
} from "./overrideMaterialsForMRT";

/**
 * The scenes `CustomRenderPass` draws into the G-buffer, by the pass key a
 * mesh descriptor's `getPassKey()` returns.
 */
export const GBUFFER_PASS_KEYS = ["globe", "mrt", "draped"] as const;

/**
 * The scenes drawn to the color buffer alone: their materials must declare
 * no G-buffer output.
 */
export const FORWARD_PASS_KEYS = [
  "background",
  "opaque",
  "transparent",
] as const;

/** What decides the defines a material is drawn with. */
export type RenderDefineState = {
  /**
   * `computeGBufferDefines` of the view's G-buffer, for a material drawn
   * into it; `null` for one drawn in a forward scene; `undefined` for one in
   * a scene `CustomRenderPass` does not stamp. {@link gbufferDefinesOfPass}
   * gives it from a pass key.
   */
  gbuffer: Readonly<Record<string, number>> | null | undefined;
  /** The scene-level `lit` default (`view.lit`). */
  sceneLit: boolean;
};

/**
 * The G-buffer state of a material drawn in the scene of `passKey`:
 * `gbufferDefines` in a G-buffer scene, `null` in a forward one, `undefined`
 * in a scene `CustomRenderPass` does not draw (such as `skyEnvMap`), whose
 * materials it leaves as they are.
 */
export function gbufferDefinesOfPass(
  passKey: string,
  gbufferDefines: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> | null | undefined {
  if ((GBUFFER_PASS_KEYS as readonly string[]).includes(passKey)) {
    return gbufferDefines;
  }
  if ((FORWARD_PASS_KEYS as readonly string[]).includes(passKey)) {
    return null;
  }
  return undefined;
}

/**
 * Sets the G-buffer output defines to `gbufferDefines`, clearing those of
 * buffers it leaves out. Returns whether a define changed; the caller sets
 * `needsUpdate`.
 */
export function writeGBufferDefines(
  material: Material,
  gbufferDefines: Readonly<Record<string, number>>,
): boolean {
  material.defines ??= {};
  let changed = false;
  for (const name of GBUFFER_DEFINE_NAMES) {
    // `false` clears a stale define: three's generateDefines skips it.
    const value = gbufferDefines[name] ?? false;
    if ((material.defines[name] ?? false) !== value) {
      material.defines[name] = value;
      changed = true;
    }
  }
  return changed;
}

/**
 * Sets `NVR_BLENDED` from `material.transparent`: under blending a G-buffer
 * write keeps what lies behind unless it writes a blend factor of 1. Returns
 * whether it changed.
 */
export function writeBlendedDefine(material: Material): boolean {
  material.defines ??= {};
  const blended = material.transparent ? 1 : false;
  if ((material.defines[NVR_BLENDED_DEFINE] ?? false) === blended) {
    return false;
  }
  material.defines[NVR_BLENDED_DEFINE] = blended;
  return true;
}

/**
 * Removes the G-buffer defines from a material that left the G-buffer
 * scenes, so it declares no output a forward target lacks. Returns whether
 * one was removed.
 */
export function removeGBufferDefines(material: Material): boolean {
  const defines = material.defines;
  if (!defines) return false;
  let changed = false;
  for (const name of [...GBUFFER_DEFINE_NAMES, NVR_BLENDED_DEFINE]) {
    if (name in defines) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete defines[name];
      changed = true;
    }
  }
  return changed;
}

/**
 * Sets `NVR_UNLIT_SCENE` from the scene-level `lit` default; a material's
 * own `lit` wins over it in the shader. Returns whether it changed.
 */
export function writeSceneLitDefine(
  material: Material,
  sceneLit: boolean,
): boolean {
  material.defines ??= {};
  const sceneUnlit = sceneLit ? false : 1;
  if ((material.defines[NVR_UNLIT_SCENE_DEFINE] ?? false) === sceneUnlit) {
    return false;
  }
  material.defines[NVR_UNLIT_SCENE_DEFINE] = sceneUnlit;
  return true;
}

/**
 * Gives `material` what a view gives it before drawing it in a scene of
 * `state`, so a test compiles the program the view draws: three's
 * `ShaderLib` patched with the G-buffer outputs (once per page, as a
 * `ThreeView` does), and the defines `CustomRenderPass` stamps. Sets
 * `needsUpdate` when a define changed. A draped material also gets
 * `setupMaterialForDrape`, which this leaves to the caller.
 */
export function stampRenderDefines(
  material: Material,
  state: RenderDefineState,
): void {
  overrideMaterialsForMRT();
  if (state.gbuffer === undefined) return;
  let changed = state.gbuffer
    ? writeGBufferDefines(material, state.gbuffer)
    : removeGBufferDefines(material);
  if (state.gbuffer) changed = writeBlendedDefine(material) || changed;
  changed = writeSceneLitDefine(material, state.sceneLit) || changed;
  if (changed) material.needsUpdate = true;
}
