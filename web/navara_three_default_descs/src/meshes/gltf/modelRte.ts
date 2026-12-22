import {
  RTE_ONE_UNIFORM,
  createReplacer,
  encodePositionRTE,
  setupRTEBeforeRender,
  type RTEUserData,
} from "@navaramap/three";
import ProjectVertexRteModel from "@shaders/glsl/chunks/project_vertex_rte_model.glsl";
import RteUniformParsVertex from "@shaders/glsl/chunks/rte_uniform_pars_vertex.glsl";
import { Matrix4, ShaderChunk, Vector3, type Material, type Mesh } from "three";

/**
 * Draws a glTF model relative to the eye: its world position goes to the
 * shaders split into high and low parts, and its matrices carry rotation and
 * scale alone. Shared by every material of the model.
 */
export type ModelRTE = {
  /** The model's world position; set it with {@link setModelRTEPosition}. */
  readonly position: Vector3;
  readonly positionHigh: Vector3;
  readonly positionLow: Vector3;
  /** What {@link modelRTECallback} writes for each draw. */
  readonly userData: Required<
    Pick<
      RTEUserData,
      "modelViewMatrixRTE" | "cameraPositionHigh" | "cameraPositionLow"
    >
  >;
};

export function createModelRTE(): ModelRTE {
  return {
    position: new Vector3(),
    positionHigh: new Vector3(),
    positionLow: new Vector3(),
    userData: {
      modelViewMatrixRTE: { value: new Matrix4() },
      cameraPositionHigh: { value: new Vector3() },
      cameraPositionLow: { value: new Vector3() },
    },
  };
}

export function setModelRTEPosition(rte: ModelRTE, position: Vector3): void {
  rte.position.copy(position);
  encodePositionRTE(rte.position, rte.positionHigh, rte.positionLow);
}

const patchedMaterials = new WeakSet<Material>();

/**
 * Makes `material` project its vertices with `rte`. The chunk branches on
 * `USE_INSTANCING`, so the same patch draws a `Mesh`, a `SkinnedMesh` and an
 * `InstancedMesh`. Patches a material that several meshes share once: the
 * replacements throw on a shader already patched.
 */
export function patchMaterialForModelRTE(
  material: Material,
  rte: ModelRTE,
): void {
  if (patchedMaterials.has(material)) return;
  patchedMaterials.add(material);

  const prevOnBeforeCompile = material.onBeforeCompile;
  const prevCacheKey = material.customProgramCacheKey.bind(material);

  material.onBeforeCompile = (shader, renderer) => {
    prevOnBeforeCompile.call(material, shader, renderer);

    shader.uniforms.u_cameraPositionHigh = rte.userData.cameraPositionHigh;
    shader.uniforms.u_cameraPositionLow = rte.userData.cameraPositionLow;
    shader.uniforms.rtePosHigh = { value: rte.positionHigh };
    shader.uniforms.rtePosLow = { value: rte.positionLow };
    shader.uniforms.modelViewMatrixRTE = rte.userData.modelViewMatrixRTE;
    shader.uniforms.u_rteOne = RTE_ONE_UNIFORM;

    shader.vertexShader = createReplacer(shader.vertexShader)
      .replace(
        "#include <common>",
        `
        #include <common>
        ${RteUniformParsVertex}
        `,
      )
      .replace("#include <project_vertex>", ProjectVertexRteModel)
      .replace(
        "#include <worldpos_vertex>",
        createReplacer(ShaderChunk.worldpos_vertex)
          .replace(
            "vec4 worldPosition = vec4( transformed, 1.0 );",
            "vec4 worldPosition = vec4( absTransformed, 1.0 );",
          )
          // `absTransformed` is already in world space, of the instance too.
          .replace("worldPosition = instanceMatrix * worldPosition;", "")
          .replace("worldPosition = modelMatrix * worldPosition;", "").source,
      ).source;
  };
  material.customProgramCacheKey = () => prevCacheKey() + "_nvr_rte_gltf";
  material.needsUpdate = true;
}

/**
 * The callback that writes `rte`'s uniforms for the camera about to draw
 * `mesh`: a shadow camera as `onBeforeShadow`, the view's as
 * `onBeforeRender`.
 */
export function modelRTECallback(mesh: Mesh, rte: ModelRTE) {
  return setupRTEBeforeRender(mesh, rte.userData, new Matrix4());
}
