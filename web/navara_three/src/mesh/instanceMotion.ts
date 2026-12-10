import { encodePositionRTE, RTE_ONE_UNIFORM } from "@navaramap/three-api";
import {
  Camera,
  InstancedBufferAttribute,
  Material,
  MeshDepthMaterial,
  RGBADepthPacking,
  ShaderChunk,
  Vector2,
  Vector3,
  type IUniform,
  type InstancedMesh,
  type PerspectiveCamera,
  type WebGLProgramParametersWithUniforms,
} from "three";

import type { MotionBinding } from "../core/MotionDesc";
import { createReplacer } from "../utils/replacer";

/** Per-mesh state the patched vertex stage reads besides the motion's. */
type MotionMeshUniforms = {
  nvr_motionCameraHigh: { value: Vector3 };
  nvr_motionCameraLow: { value: Vector3 };
  nvr_motionRteOne: { readonly value: number };
  nvr_motionViewHigh: { value: Vector3 };
  nvr_motionViewLow: { value: Vector3 };
  nvr_motionPixelsPerRadian: { value: number };
  nvr_motionRadius: { value: number };
  nvr_motionMinPixelSize: { value: number };
};

/**
 * What a patched material compiles with; changed in place on a rebind.
 * `binding` and `uniforms` stay at the last ones bound after an unbind:
 * three hands a reused program the uniform map of the program compiled
 * last, so every map carries every uniform any of the material's programs
 * reads.
 */
type MaterialPatch = {
  active: boolean;
  /** `modelMatrix` is part of the instance's place in the object's frame. */
  modelLocal: boolean;
  binding?: MotionBinding;
  uniforms?: MotionMeshUniforms;
  /** Names of every motion uniform this material was bound with. */
  names: Set<string>;
};

const PARS = /* glsl */ `
attribute float nvr_motionObject;
uniform vec3 nvr_motionCameraHigh;
uniform vec3 nvr_motionCameraLow;
uniform float nvr_motionRteOne;
// The main camera, which sizes instances for the minimum pixel size in every pass.
uniform vec3 nvr_motionViewHigh;
uniform vec3 nvr_motionViewLow;
uniform float nvr_motionPixelsPerRadian;
uniform float nvr_motionRadius;
uniform float nvr_motionMinPixelSize;
vec3 nvr_motionHigh;
vec3 nvr_motionLow;
mat4 nvr_motionInstanceMatrix;
mat3 nvr_motionNormalMatrix;

// The object's frame times the instance's own matrix (and, under
// NVR_MOTION_MODEL_LOCAL, the mesh's model matrix after it), which places the
// instance in that frame. Returns whether the object is shown.
bool nvr_motionSetup() {
    mat3 axes;
    if (!nvr_motion(int(nvr_motionObject), nvr_motionHigh, nvr_motionLow, axes)) {
        return false;
    }
#ifdef NVR_MOTION_MODEL_LOCAL
    mat4 own = instanceMatrix * modelMatrix;
#else
    mat4 own = instanceMatrix;
#endif
    // The radius is of everything one instance draws, so the scale is the
    // instance's alone: every mesh of an instance then grows by one factor.
    mat3 local = mat3(instanceMatrix);
    float extent = max(length(local[0]), max(length(local[1]), length(local[2])));
    vec3 eye = (nvr_motionHigh - nvr_motionViewHigh) * nvr_motionRteOne
        + (nvr_motionLow - nvr_motionViewLow);
    // Diameter of the bounding sphere in pixels.
    float px = 2.0 * nvr_motionRadius * extent / max(length(eye), 1e-3)
        * nvr_motionPixelsPerRadian;
    float s = px > 0.0 && px < nvr_motionMinPixelSize ? nvr_motionMinPixelSize / px : 1.0;
    nvr_motionInstanceMatrix = mat4(
        vec4(axes[0] * s, 0.0),
        vec4(axes[1] * s, 0.0),
        vec4(axes[2] * s, 0.0),
        vec4(0.0, 0.0, 0.0, 1.0)
    ) * own;
    nvr_motionNormalMatrix = mat3(viewMatrix);
    return true;
}
`;

// After this, the material's own chunks read the moved instance matrix, and
// normals skip the mesh's own world matrix.
const MAIN = /* glsl */ `void main() {
    // A hidden object's vertices go outside the clip volume.
    if (!nvr_motionSetup()) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
#define instanceMatrix nvr_motionInstanceMatrix
#define normalMatrix nvr_motionNormalMatrix
`;

// Relative to the camera of the pass, as in project_vertex_rte_model.glsl,
// with the motion's position in place of the mesh's.
const PROJECT = /* glsl */ `
vec3 nvr_motionOffset = (nvr_motionHigh - nvr_motionCameraHigh) * nvr_motionRteOne
    + (nvr_motionLow - nvr_motionCameraLow);
vec4 nvr_motionLocal = instanceMatrix * vec4(transformed, 1.0);
vec4 mvPosition = vec4(mat3(viewMatrix) * (nvr_motionLocal.xyz + nvr_motionOffset), 1.0);
gl_Position = projectionMatrix * mvPosition;
vec3 absTransformed = (nvr_motionHigh + nvr_motionLow) + nvr_motionLocal.xyz;
`;

// Tangents, like normals, skip the mesh's own world matrix.
const DEFAULTNORMAL = createReplacer(ShaderChunk.defaultnormal_vertex).replace(
  "transformedTangent = ( modelViewMatrix * vec4( transformedTangent, 0.0 ) ).xyz;",
  "transformedTangent = ( viewMatrix * vec4( transformedTangent, 0.0 ) ).xyz;",
).source;

const WORLDPOS = createReplacer(ShaderChunk.worldpos_vertex)
  .replace(
    "vec4 worldPosition = vec4( transformed, 1.0 );",
    "vec4 worldPosition = vec4( absTransformed, 1.0 );",
  )
  .replace("worldPosition = modelMatrix * worldPosition;", "")
  .replace("worldPosition = instanceMatrix * worldPosition;", "").source;

const patches = new WeakMap<Material, MaterialPatch>();

/**
 * Wraps a material's compile hooks once; the wrapper reads its patch at
 * compile time, so a later bind or unbind only changes the patch and marks
 * the material for recompilation.
 */
function patchOf(material: Material): MaterialPatch {
  let patch = patches.get(material);
  if (patch) return patch;
  const state: MaterialPatch = {
    active: false,
    modelLocal: false,
    names: new Set(),
  };
  patch = state;
  patches.set(material, patch);
  const original = material.onBeforeCompile;
  const previous = original.bind(material);
  // three's default key is the source of `onBeforeCompile`, which the
  // wrapper replaces; keep the key the material had.
  const previousKey =
    material.customProgramCacheKey === Material.prototype.customProgramCacheKey
      ? () => original.toString()
      : material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (
    shader: WebGLProgramParametersWithUniforms,
    renderer,
  ) => {
    previous(shader, renderer);
    const binding = state.binding;
    const own = state.uniforms;
    if (!binding || !own) return;
    // Read through the patch so a rebind with the same program sees the
    // new motion's values.
    for (const name of state.names) {
      shader.uniforms[name] = {
        get value() {
          return state.binding?.shader.uniforms[name]?.value;
        },
      } as IUniform;
    }
    for (const name of Object.keys(own) as (keyof MotionMeshUniforms)[]) {
      shader.uniforms[name] = {
        get value() {
          return state.uniforms?.[name].value;
        },
      } as IUniform;
    }
    if (!state.active) return;
    shader.defines = { ...shader.defines, ...binding.shader.defines };
    if (state.modelLocal) shader.defines.NVR_MOTION_MODEL_LOCAL = 1;
    let vertex = createReplacer(shader.vertexShader)
      .replace(
        "#include <common>",
        `#include <common>\n${binding.shader.vertex}\n${PARS}`,
      )
      .replace("void main() {", MAIN)
      .replace("#include <project_vertex>", PROJECT).source;
    if (vertex.includes("#include <defaultnormal_vertex>")) {
      vertex = vertex.replace("#include <defaultnormal_vertex>", DEFAULTNORMAL);
    }
    if (vertex.includes("#include <worldpos_vertex>")) {
      vertex = vertex.replace("#include <worldpos_vertex>", WORLDPOS);
    }
    shader.vertexShader = vertex;
  };
  material.customProgramCacheKey = () => {
    const key = previousKey();
    return state.active && state.binding
      ? `${key}_nvr_motion${state.modelLocal ? "_model" : ""}|${state.binding.shader.cacheKey}`
      : key;
  };
  return patch;
}

export type InstanceMotionOptions = {
  /**
   * Radius in the instance's own units of what the meshes draw for one
   * instance, for `minimumPixelSize`.
   */
  radius: number;
  /** Smallest diameter on screen in pixels. Default 0. */
  minimumPixelSize?: number;
  /**
   * Places an instance in the object's frame by `instanceMatrix ×
   * matrixWorld` of its mesh instead of `instanceMatrix` alone, so one write
   * of `matrixWorld` per mesh moves every instance of it (a glTF node's
   * animated matrix). Until undone, the meshes' `matrixWorld` is the
   * caller's: three no longer derives it from the parent. Default false.
   */
  modelMatrixIsLocal?: boolean;
};

const _size = new Vector2();
const _cameraPosition = new Vector3();

/**
 * Moves the instances of `meshes` with a motion: instance `i` follows object
 * `binding.objects[i]`, and its `instanceMatrix` places it in the object's
 * frame (+Y up, +Z ahead, +X to its left) instead of in the mesh's. Every pass
 * draws it there: the materials (and the pick pass that shares them) and a
 * depth material for shadows go through the same vertex code.
 *
 * The meshes' instance count must already match `binding.objects`. Meshes
 * that share materials are passed together. Returns the function that
 * undoes it; until then the meshes ignore their own world matrix.
 */
export function applyInstanceMotion(
  meshes: readonly InstancedMesh[],
  binding: MotionBinding,
  options: InstanceMotionOptions,
): () => void {
  const uniforms: MotionMeshUniforms = {
    nvr_motionCameraHigh: { value: new Vector3() },
    nvr_motionCameraLow: { value: new Vector3() },
    nvr_motionRteOne: RTE_ONE_UNIFORM,
    nvr_motionViewHigh: { value: new Vector3() },
    nvr_motionViewLow: { value: new Vector3() },
    nvr_motionPixelsPerRadian: { value: 1 },
    nvr_motionRadius: { value: options.radius },
    nvr_motionMinPixelSize: { value: options.minimumPixelSize ?? 0 },
  };
  const index = new Float32Array(binding.objects);

  const setCamera = (camera: Camera) => {
    _cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    encodePositionRTE(
      _cameraPosition,
      uniforms.nvr_motionCameraHigh.value,
      uniforms.nvr_motionCameraLow.value,
    );
  };

  const patched = new Set<Material>();
  const restores: (() => void)[] = [];
  // Meshes may share a geometry (glTF nodes of one mesh): set the attribute
  // once per geometry and give back what it had before the first.
  const geometries = new Set(meshes.map((mesh) => mesh.geometry));
  for (const geometry of geometries) {
    const previousAttribute = geometry.getAttribute("nvr_motionObject");
    geometry.setAttribute(
      "nvr_motionObject",
      new InstancedBufferAttribute(index, 1),
    );
    restores.push(() => {
      if (previousAttribute) {
        geometry.setAttribute("nvr_motionObject", previousAttribute);
      } else {
        geometry.deleteAttribute("nvr_motionObject");
      }
    });
  }
  for (const mesh of meshes) {
    const materials = [mesh.material].flat() as Material[];
    for (const material of materials) patched.add(material);

    const depth = new MeshDepthMaterial({ depthPacking: RGBADepthPacking });
    patched.add(depth);

    const previous = {
      frustumCulled: mesh.frustumCulled,
      customDepthMaterial: mesh.customDepthMaterial,
      onBeforeRender: mesh.onBeforeRender,
      onBeforeShadow: mesh.onBeforeShadow,
      matrixAutoUpdate: mesh.matrixAutoUpdate,
      matrixWorldAutoUpdate: mesh.matrixWorldAutoUpdate,
    };
    if (options.modelMatrixIsLocal) {
      mesh.matrixAutoUpdate = false;
      mesh.matrixWorldAutoUpdate = false;
    }
    mesh.frustumCulled = false;
    mesh.customDepthMaterial = depth;
    mesh.onBeforeRender = (renderer, _scene, camera) => {
      setCamera(camera);
      uniforms.nvr_motionViewHigh.value.copy(
        uniforms.nvr_motionCameraHigh.value,
      );
      uniforms.nvr_motionViewLow.value.copy(uniforms.nvr_motionCameraLow.value);
      const fov = (camera as PerspectiveCamera).fov ?? 60;
      const height =
        renderer.getDrawingBufferSize(_size).y / renderer.getPixelRatio();
      uniforms.nvr_motionPixelsPerRadian.value =
        height / 2 / Math.tan((fov * Math.PI) / 360);
    };
    mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => {
      setCamera(shadowCamera);
    };

    restores.push(() => {
      mesh.frustumCulled = previous.frustumCulled;
      mesh.customDepthMaterial = previous.customDepthMaterial;
      mesh.onBeforeRender = previous.onBeforeRender;
      mesh.onBeforeShadow = previous.onBeforeShadow;
      if (options.modelMatrixIsLocal) {
        mesh.matrixAutoUpdate = previous.matrixAutoUpdate;
        mesh.matrixWorldAutoUpdate = previous.matrixWorldAutoUpdate;
        mesh.matrixWorldNeedsUpdate = true;
      }
      depth.dispose();
    });
  }

  for (const material of patched) {
    const patch = patchOf(material);
    patch.active = true;
    patch.modelLocal = options.modelMatrixIsLocal ?? false;
    patch.binding = binding;
    patch.uniforms = uniforms;
    for (const name of Object.keys(binding.shader.uniforms)) {
      patch.names.add(name);
    }
    material.needsUpdate = true;
  }

  return () => {
    for (const material of patched) {
      const patch = patches.get(material);
      if (patch?.uniforms === uniforms) {
        patch.active = false;
        material.needsUpdate = true;
      }
    }
    for (const restore of restores) restore();
  };
}
