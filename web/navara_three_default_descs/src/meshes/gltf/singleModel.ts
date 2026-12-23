import {
  createShadowMapDepthEnhancer,
  type ShadowMapDepthSupportedMaterial,
} from "@navaramap/three";
import {
  Mesh,
  MeshPhysicalMaterial,
  RGBADepthPacking,
  type Object3D,
} from "three";

import {
  modelRTECallback,
  patchMaterialForModelRTE,
  type ModelRTE,
} from "./modelRte";

/**
 * Makes the meshes of a loaded glTF scene what a `GLTFModelDesc` draws,
 * relative to the eye in the view and in a shadow map. The descriptor calls
 * it on each model it loads, so a test draws the same without a view.
 */
export function setupGltfModel(
  scene: Object3D,
  options: { castShadow?: boolean; receiveShadow?: boolean },
  rte: ModelRTE,
): void {
  scene.traverse((child) => {
    if (!(child instanceof Mesh)) return;
    if (options.castShadow) child.castShadow = true;
    if (options.receiveShadow) child.receiveShadow = true;
    child.frustumCulled = false;

    for (const material of [child.material].flat()) {
      patchMaterialForModelRTE(material, rte);
    }
    setupDepthMaterial(child);

    // Refresh the shared RTE uniforms on every child draw. With the
    // callback on a single host mesh, children sorted earlier in the
    // render list would be drawn with the previous frame's camera and
    // visibly lag behind during camera movement.
    const callback = modelRTECallback(child, rte);
    if (callback) {
      child.onBeforeRender = callback;
      child.onBeforeShadow = callback;
    }
  });
}

/** Draws `mesh` in a shadow map with its own material's shader, writing depth. */
function setupDepthMaterial(mesh: Mesh): void {
  const source = Array.isArray(mesh.material)
    ? mesh.material[0]
    : mesh.material;
  const material = source.clone();
  mesh.customDepthMaterial = material;
  // A shadow map is drawn before three makes the texture a transmissive
  // material samples, and the depth needs none.
  if (material instanceof MeshPhysicalMaterial) material.transmission = 0;
  // The loader turns it off for a blended model, and a shadow map is depth.
  material.depthWrite = true;
  material.needsUpdate = true;

  const enhancer = createShadowMapDepthEnhancer(
    material as ShadowMapDepthSupportedMaterial,
  );
  enhancer.mount({});
  material.customProgramCacheKey = () => enhancer.programCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    // The original material's state is shared through `source`.
    source.onBeforeCompile(shader, renderer);

    enhancer.transformShader(shader);

    shader.defines ??= {};
    Object.assign(shader.defines, source.userData?.defines || {});
    shader.defines["USE_SHADOWMAP_DEPTH"] = 1;
    shader.defines["DEPTH_PACKING"] = RGBADepthPacking;
  };
}
