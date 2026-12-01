import { MeshBasicMaterial, type WebGLRenderer } from "three";
import { vi } from "vitest";

import { initBatchedMaterial } from "./material";
import { BATCH_TRANSITION_KEYS, type BatchTextureConfig } from "./types";

/**
 * Helper: create a Material and initialize it for batch styling. Uses the
 * polygon capability list (height + extrudedHeight) unless overridden.
 * With `transitions`, every key the capability lists receive can blend.
 * No texture exists until the first attribute write.
 */
export function setupBatchMaterial(
  batchLength: number,
  scalars: BatchTextureConfig["scalars"] = ["height", "extrudedHeight"],
  vec3s?: BatchTextureConfig["vec3s"],
  transitions?: boolean,
): {
  material: MeshBasicMaterial;
  config: BatchTextureConfig;
} {
  const config: BatchTextureConfig = {
    scalars,
    vec3s,
    transitions: transitions ? BATCH_TRANSITION_KEYS : undefined,
    batchLength,
  };
  const material = new MeshBasicMaterial();
  initBatchedMaterial(material, { ...config, batchLength: 0 });
  initBatchedMaterial(material, config);
  return { material, config };
}

export function mockRenderer(): WebGLRenderer {
  return {
    initTexture: vi.fn(),
    capabilities: { maxTextureSize: 16384 },
  } as unknown as WebGLRenderer;
}
