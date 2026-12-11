import { encodePositionRTE, RTE_ONE_UNIFORM } from "@navaramap/three-api";
import {
  Camera,
  InstancedBufferAttribute,
  InstancedMesh,
  Material,
  MeshDepthMaterial,
  RGBADepthPacking,
  ShaderChunk,
  Vector2,
  Vector3,
  type IUniform,
  ShaderLib,
  UniformsUtils,
  type Object3D,
  type PerspectiveCamera,
  type ShaderMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";

import type { MotionBinding } from "../core/MotionDesc";
import type { ViewContext } from "../core/ViewContext";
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
  label?: string;
  /** The material's own compile hook, which the wrapper calls first. */
  own: CompileHook;
  /** The hook this patch installed, to tell when the material's hook was replaced. */
  wrapper?: CompileHook;
  /** The cache key function this patch installed. */
  keyWrapper?: () => string;
  /** While set, a wrapper runs only its own hook (one a newer hook chains). */
  inside: boolean;
  /**
   * Bumped when a bind finds its program key refused, so that three
   * compiles the key afresh instead of drawing the refused program again.
   */
  generation: number;
  /** Refusals already reported, so a recompile does not repeat them. */
  reported: Set<string>;
  /**
   * Why its own vertex code would not reach the shadow, by program cache
   * key: three draws a cached program without compiling it again.
   */
  displacements: Map<string, string[]>;
  /** Hides the meshes drawn with it, after a refusal found while drawing. */
  onRefused?: () => void;
  /** Program cache keys refused, until the material's programs are freed. */
  refused: Set<string>;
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
const MAIN_SETUP = /* glsl */ `void main() {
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

const COMMON = /^[ \t]*#include +<common>/m;
const MAIN = /void\s+main\s*\(\s*(?:void\s*)?\)\s*\{/;
const PROJECT_VERTEX = /^[ \t]*#include +<project_vertex>/m;
const DEFAULTNORMAL_VERTEX = /^[ \t]*#include +<defaultnormal_vertex>/m;
const WORLDPOS_VERTEX = /^[ \t]*#include +<worldpos_vertex>/m;

/** `source` with its comments blanked, so offsets and line numbers still hold. */
function withoutComments(source: string): string {
  // One pass, so whichever comment opens first decides what is a comment.
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) =>
    comment.replace(/[^\n]/g, " "),
  );
}

const lineAt = (source: string, index: number) =>
  source.slice(0, index).split("\n").length;

/**
 * Where the motion's GLSL goes. A shader without a required anchor cannot be
 * moved, and `missing` says why and how to fix it.
 */
function anchorsOf(
  binding: MotionBinding,
): { pattern: RegExp; replacement: string; missing?: string }[] {
  return [
    {
      pattern: COMMON,
      replacement: `#include <common>\n${binding.shader.vertex}\n${PARS}`,
      missing:
        "its vertex shader has no `#include <common>`, after which the motion's GLSL goes: build it from three's shader chunks",
    },
    {
      pattern: MAIN,
      replacement: MAIN_SETUP,
      missing:
        "its vertex shader has no `void main() {`, where the motion places the instance: write `main` without parameters or a return type other than `void`",
    },
    {
      pattern: PROJECT_VERTEX,
      replacement: PROJECT,
      missing:
        "its vertex shader has no `#include <project_vertex>`, which the motion replaces to project the moved position: project through that chunk instead of writing `gl_Position`",
    },
    { pattern: DEFAULTNORMAL_VERTEX, replacement: DEFAULTNORMAL },
    { pattern: WORLDPOS_VERTEX, replacement: WORLDPOS },
  ];
}

/** Statements that move `transformed`, other than three's own declaration. */
const DISPLACEMENT = [
  // An assignment to it or to its components.
  /\btransformed\b(?:\s*\[[^\]]*\]|\.[xyzwrgbastpq]+)?\s*[-+*/]?=(?!=)/g,
  /(?:\+\+|--)\s*\btransformed\b|\btransformed\b(?:\s*\[[^\]]*\]|\.[xyzwrgbastpq]+)?\s*(?:\+\+|--)/g,
];
/** A declaration that leaves the vertex where it is, as `<begin_vertex>` does. */
const DECLARED =
  /^vec3\s+transformed\s*=\s*(?:vec3\s*\(\s*position\s*\)|position)\s*;/;

/**
 * The motion's vertex shader made from `vertex` (the source after the
 * material's own compile hook), and why it cannot be moved. Drawing and the
 * check both make it here, so what the check accepts is what is drawn.
 * three's `#include`s are not expanded yet at that point, so every name
 * found is in code three did not write.
 */
function motionVertex(
  vertex: string,
  binding: MotionBinding,
): {
  /** The patched source; `vertex` itself when anything refuses it. */
  vertex: string;
  problems: string[];
  /** Why its own code would not reach the shadow the motion draws. */
  displacement: string[];
} {
  const code = withoutComments(vertex);
  const problems: string[] = [];
  const displacement: string[] = [];
  const found: { index: number; length: number; replacement: string }[] = [];
  for (const { pattern, replacement, missing } of anchorsOf(binding)) {
    const match = pattern.exec(code);
    if (match) {
      found.push({ index: match.index, length: match[0].length, replacement });
    } else if (missing) {
      problems.push(missing);
    }
  }
  for (const match of code.matchAll(/\b(modelMatrix|modelViewMatrix)\b/g)) {
    problems.push(
      `its vertex shader reads \`${match[1]}\` (line ${lineAt(code, match.index)}), which leaves out where the motion places the instance: read \`worldPosition\` after \`#include <worldpos_vertex>\`, or \`mvPosition\` after \`#include <project_vertex>\``,
    );
  }
  const main = MAIN.exec(code);
  const beforeMain = main ? code.slice(0, main.index) : "";
  for (const match of beforeMain.matchAll(
    /\b(instanceMatrix|normalMatrix)\b/g,
  )) {
    problems.push(
      `its vertex shader reads \`${match[1]}\` before \`main()\` (line ${lineAt(code, match.index)}), where the motion's matrix does not replace it: read it inside \`main()\``,
    );
  }
  const moves = DISPLACEMENT.flatMap((pattern) => [...code.matchAll(pattern)])
    .filter((match) => {
      const declaration = code.slice(0, match.index).search(/\bvec3\s+$/);
      return declaration < 0 || !DECLARED.test(code.slice(declaration));
    })
    .map((match) => match.index);
  for (const index of [...new Set(moves)].sort((a, b) => a - b)) {
    displacement.push(
      `its vertex shader moves \`transformed\` (line ${lineAt(code, index)}) while the mesh casts a shadow, which the motion draws with a depth material that does not run this code: set \`castShadow\` to false, or displace with \`displacementMap\`, which the shadow follows`,
    );
  }
  if (problems.length > 0) return { vertex, problems, displacement };
  let out = vertex;
  for (const { index, length, replacement } of found.sort(
    (a, b) => b.index - a.index,
  )) {
    out = out.slice(0, index) + replacement + out.slice(index + length);
  }
  return { vertex: out, problems, displacement };
}

/** Depth materials {@link applyInstanceMotion} gave a mesh. */
const motionDepths = new WeakSet<Material>();

/** Why `mesh` cannot be moved, found without its shader. */
function meshProblems(mesh: Object3D): string[] {
  const name = mesh.name ? `"${mesh.name}" ` : "";
  if (!(mesh as InstancedMesh).isInstancedMesh) {
    return [
      `${name}is a ${mesh.type}, not an InstancedMesh: a motion places instances through \`instanceMatrix\`, so draw it with an \`InstancedMesh\` (an \`InstancedMeshDesc\` makes one)`,
    ];
  }
  const instanced = mesh as InstancedMesh;
  const problems: string[] = [];
  const materials = [instanced.material].flat();
  if (materials.some((material) => material.type === "RawShaderMaterial")) {
    problems.push(
      `${name}uses a RawShaderMaterial, which has none of three's shader chunks the motion's GLSL goes into: use a ShaderMaterial or a built-in material`,
    );
  }
  if (instanced.castShadow) problems.push(...shadowProblems(instanced));
  const depth = instanced.customDepthMaterial;
  if (depth && !motionDepths.has(depth)) {
    problems.push(
      `${name}has its own \`customDepthMaterial\`, which the motion replaces with one that places the instance: remove it (three hands \`alphaTest\`, \`alphaMap\`, \`map\` and \`displacementMap\` to the motion's)`,
    );
  }
  return problems;
}

/**
 * What three hands a depth material from the mesh's material when it draws
 * the shadow (`WebGLShadowMap` `getDepthMaterial`), for the state that
 * changes the depth program: a cut-out or a displacement.
 */
function shadowState(material: Material): string {
  const m = material as Material & {
    map?: { uuid: string } | null;
    alphaMap?: { uuid: string } | null;
    displacementMap?: { uuid: string } | null;
    displacementScale?: number;
  };
  const cut =
    m.alphaTest > 0 && (m.map || m.alphaMap)
      ? `${m.alphaTest}|${m.map?.uuid}|${m.alphaMap?.uuid}`
      : "";
  const moved =
    m.displacementMap && m.displacementScale !== 0
      ? m.displacementMap.uuid
      : "";
  return `${cut}/${moved}`;
}

/**
 * Why a shadow caster's materials cannot share the one depth material the
 * motion gives the mesh: three copies each material's cut-out and
 * displacement onto it per draw but compiles it once.
 */
function shadowProblems(mesh: InstancedMesh): string[] {
  const states = new Set([mesh.material].flat().map(shadowState));
  if (states.size <= 1) return [];
  const name = mesh.name ? `"${mesh.name}" ` : "";
  return [
    `${name}casts a shadow with materials that cut it out or displace it differently (\`alphaTest\` with \`map\` or \`alphaMap\`, \`displacementMap\`), which the motion's one depth material per mesh cannot follow: make them agree, or draw each material with its own mesh`,
  ];
}

function refusal(
  binding: MotionBinding,
  label: string | undefined,
  problems: readonly string[],
): string {
  const mesh = label ? `mesh "${label}"` : "the mesh";
  return `Motion "${binding.motionId}" cannot move ${mesh}:\n${listOf(problems)}`;
}

const listOf = (problems: readonly string[]) =>
  [...new Set(problems)].map((problem) => `- ${problem}`).join("\n");

type CompileHook = (
  shader: WebGLProgramParametersWithUniforms,
  renderer: WebGLRenderer,
) => void;

const patches = new WeakMap<Material, MaterialPatch>();

/**
 * Wraps a material's compile hooks; the wrapper reads its patch at compile
 * time, so a later bind or unbind only changes the patch and marks the
 * material for recompilation. A hook set on the material since it was
 * wrapped becomes its own hook and is wrapped again.
 */
function patchOf(material: Material): MaterialPatch {
  let state = patches.get(material);
  if (!state) {
    state = {
      active: false,
      modelLocal: false,
      names: new Set(),
      own: material.onBeforeCompile.bind(material),
      inside: false,
      generation: 0,
      reported: new Set(),
      displacements: new Map(),
      refused: new Set(),
    };
    const created = state;
    patches.set(material, created);
    // three frees the material's programs on dispose.
    material.addEventListener("dispose", () => {
      created.refused.clear();
      created.displacements.clear();
    });
  }
  if (material.onBeforeCompile !== state.wrapper) wrap(material, state);
  return state;
}

/** The hook three runs for `material` with the motion's patch made from `state`. */
function wrap(material: Material, state: MaterialPatch): void {
  const original = material.onBeforeCompile;
  const own: CompileHook = original.bind(material);
  // three's default key is the source of `onBeforeCompile`, which the
  // wrapper replaces; keep the key the material had.
  const current = material.customProgramCacheKey;
  const previousKey =
    current === Material.prototype.customProgramCacheKey ||
    current === state.keyWrapper
      ? () => original.toString()
      : current.bind(material);
  state.own = own;
  const wrapper: CompileHook = (shader, renderer) => {
    // A newer hook that chains this wrapper runs the motion's patch itself.
    if (state.inside) {
      own(shader, renderer);
      return;
    }
    state.inside = true;
    try {
      own(shader, renderer);
    } finally {
      state.inside = false;
    }
    const binding = state.binding;
    const uniforms = state.uniforms;
    if (!binding || !uniforms) return;
    // Read through the patch so a rebind with the same program sees the
    // new motion's values.
    for (const name of state.names) {
      shader.uniforms[name] = {
        get value() {
          return state.binding?.shader.uniforms[name]?.value;
        },
      } as IUniform;
    }
    for (const name of Object.keys(uniforms) as (keyof MotionMeshUniforms)[]) {
      shader.uniforms[name] = {
        get value() {
          return state.uniforms?.[name].value;
        },
      } as IUniform;
    }
    if (!state.active) return;
    const made = motionVertex(shader.vertexShader, binding);
    const key = material.customProgramCacheKey();
    // Displacement refuses only a shadow that is drawn: `onBeforeShadow`.
    state.displacements.set(key, made.displacement);
    const problems = made.problems;
    if (problems.length > 0) {
      state.refused.add(key);
      refuseWhileDrawing(state, problems);
      return;
    }
    state.refused.delete(key);
    shader.defines = { ...shader.defines, ...binding.shader.defines };
    if (state.modelLocal) shader.defines.NVR_MOTION_MODEL_LOCAL = 1;
    shader.vertexShader = made.vertex;
  };
  const keyWrapper = () => {
    const key = previousKey();
    return state.active && state.binding
      ? `${key}_nvr_motion${state.modelLocal ? "_model" : ""}${state.generation ? `_${state.generation}` : ""}|${state.binding.shader.cacheKey}`
      : key;
  };
  state.wrapper = wrapper;
  state.keyWrapper = keyWrapper;
  material.onBeforeCompile = wrapper;
  material.customProgramCacheKey = keyWrapper;
}

/**
 * A draw cannot throw: reports `problems` once and hides the meshes that
 * would be drawn with the material's own shader in the wrong place.
 */
function refuseWhileDrawing(patch: MaterialPatch, problems: string[]): void {
  if (!patch.binding) return;
  const message = refusal(patch.binding, patch.label, problems);
  if (!patch.reported.has(message)) {
    patch.reported.add(message);
    console.error(message);
  }
  patch.onRefused?.();
}

function bindPatch(
  patch: MaterialPatch,
  binding: MotionBinding,
  uniforms: MotionMeshUniforms,
  options: Pick<InstanceMotionOptions, "modelMatrixIsLocal" | "label">,
): void {
  patch.active = true;
  patch.modelLocal = options.modelMatrixIsLocal ?? false;
  patch.binding = binding;
  patch.uniforms = uniforms;
  patch.label = options.label;
  patch.reported = new Set();
  patch.onRefused = undefined;
  for (const name of Object.keys(binding.shader.uniforms)) {
    patch.names.add(name);
  }
}

function meshUniforms(
  radius: number,
  minimumPixelSize = 0,
): MotionMeshUniforms {
  return {
    nvr_motionCameraHigh: { value: new Vector3() },
    nvr_motionCameraLow: { value: new Vector3() },
    nvr_motionRteOne: RTE_ONE_UNIFORM,
    nvr_motionViewHigh: { value: new Vector3() },
    nvr_motionViewLow: { value: new Vector3() },
    nvr_motionPixelsPerRadian: { value: 1 },
    nvr_motionRadius: { value: radius },
    nvr_motionMinPixelSize: { value: minimumPixelSize },
  };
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
  /** Names the mesh in the errors a refusal reports (e.g. the descriptor's id). */
  label?: string;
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
 *
 * Throws, before changing anything, for a mesh that is not an
 * `InstancedMesh`, a `RawShaderMaterial`, an own `customDepthMaterial`, a
 * shadow caster whose materials cut out or displace the shadow differently,
 * or an instance count that is not the number of objects. What only the shader
 * shows ({@link checkInstanceMotion} finds it before binding) is reported
 * with `console.error` when the mesh is drawn, and every mesh passed is
 * hidden until it is undone.
 */
export function applyInstanceMotion(
  meshes: readonly InstancedMesh[],
  binding: MotionBinding,
  options: InstanceMotionOptions,
): () => void {
  const problems = meshes.flatMap((mesh) => [
    ...meshProblems(mesh),
    ...(mesh.isInstancedMesh && mesh.count !== binding.objects.length
      ? [
          `draws ${mesh.count} instances for ${binding.objects.length} objects: set its count to the number of objects`,
        ]
      : []),
  ]);
  if (problems.length > 0) {
    throw new Error(refusal(binding, options.label, problems));
  }
  const uniforms = meshUniforms(options.radius, options.minimumPixelSize);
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
  /** Meshes a refusal found while drawing hid. */
  const hidden = new Map<InstancedMesh, number>();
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
    motionDepths.add(depth);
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
    let shadowChecked = mesh.castShadow;
    mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => {
      setCamera(shadowCamera);
      // `castShadow` turned on after the bind, which no check saw.
      if (!shadowChecked) {
        shadowChecked = true;
        const problems = shadowProblems(mesh);
        const patch = patches.get(materials[0]);
        if (patch && problems.length > 0) refuseWhileDrawing(patch, problems);
      }
      for (const material of materials) {
        const patch = patches.get(material);
        const displacement = patch?.active
          ? patch.displacements.get(material.customProgramCacheKey())
          : undefined;
        if (patch && displacement?.length) {
          refuseWhileDrawing(patch, displacement);
        }
      }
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
    bindPatch(patch, binding, uniforms, options);
    // By the instance count, which three reads after compiling, so the draw
    // that finds the refusal draws nothing either; `visible` is the owner's.
    // The meshes passed together are one target, hidden as a whole.
    patch.onRefused = () => {
      for (const mesh of meshes) {
        if (hidden.has(mesh)) continue;
        hidden.set(mesh, mesh.count);
        mesh.count = 0;
      }
    };
    material.needsUpdate = true;
  }
  // three would draw a refused key's program again without compiling it:
  // a new key makes it compile, so the patch decides again.
  for (const material of patched) {
    const patch = patchOf(material);
    if (patch.refused.has(material.customProgramCacheKey())) {
      patch.generation++;
    }
  }

  return () => {
    for (const material of patched) {
      const patch = patches.get(material);
      if (patch?.uniforms === uniforms) {
        patch.active = false;
        patch.onRefused = undefined;
        material.needsUpdate = true;
      }
    }
    for (const [mesh, count] of hidden) mesh.count = count;
    for (const restore of restores) restore();
  };
}

/**
 * Throws when a motion cannot move `meshes` with `binding`, listing every
 * reason and its fix. Besides what {@link applyInstanceMotion} refuses
 * before binding, it runs each material's own compile hook on the source
 * three would hand it and makes the motion's vertex shader from the result,
 * as drawing does, without compiling or changing the material. Instance
 * counts are not checked, so it runs before the caller sets them.
 */
export function checkInstanceMotion(
  ctx: ViewContext,
  meshes: readonly Object3D[],
  binding: MotionBinding,
): void {
  let problems = meshes.flatMap(meshProblems);
  if (problems.length === 0) {
    problems = shaderProblems(
      ctx.getRenderer(),
      meshes as InstancedMesh[],
      binding,
    );
  }
  if (problems.length > 0) throw new Error(listOf(problems));
}

/** three's `ShaderLib` entry by material type (`WebGLPrograms` `shaderIDs`). */
const SHADER_IDS: Record<string, keyof typeof ShaderLib> = {
  MeshDepthMaterial: "depth",
  MeshDistanceMaterial: "distance",
  MeshNormalMaterial: "normal",
  MeshBasicMaterial: "basic",
  MeshLambertMaterial: "lambert",
  MeshPhongMaterial: "phong",
  MeshToonMaterial: "toon",
  MeshStandardMaterial: "physical",
  MeshPhysicalMaterial: "physical",
  MeshMatcapMaterial: "matcap",
  ShadowMaterial: "shadow",
};

function shaderProblems(
  renderer: WebGLRenderer,
  meshes: readonly InstancedMesh[],
  binding: MotionBinding,
): string[] {
  const problems: string[] = [];
  const materials = new Set(meshes.flatMap((mesh) => [mesh.material].flat()));
  for (const material of materials) {
    const shader = compileParameters(renderer, material);
    if (!shader) {
      problems.push(
        `uses a ${material.type}, which is neither a mesh material of three nor a ShaderMaterial: use one of those`,
      );
      continue;
    }
    const patch = patches.get(material);
    // The hook three would run first: a hook set since the bind is the
    // material's own from then on.
    const own =
      patch && material.onBeforeCompile === patch.wrapper
        ? patch.own
        : material.onBeforeCompile.bind(material);
    if (patch) patch.inside = true;
    try {
      own(shader, renderer);
    } finally {
      if (patch) patch.inside = false;
    }
    const made = motionVertex(shader.vertexShader, binding);
    const castShadow = meshes.some(
      (mesh) => mesh.castShadow && [mesh.material].flat().includes(material),
    );
    problems.push(...made.problems);
    if (castShadow) problems.push(...made.displacement);
  }
  return problems;
}

/**
 * What three hands the compile hook of `material` (`WebGLPrograms`
 * `getParameters`), or `undefined` for a material it has no shader for.
 * The uniforms are the map the material draws with: a hook may keep them
 * (cascaded shadows update the ones they are given), and three draws a
 * cached program with the map of its last compile, without the hook.
 */
function compileParameters(
  renderer: WebGLRenderer,
  material: Material,
): WebGLProgramParametersWithUniforms | undefined {
  const id = SHADER_IDS[material.type];
  const shaderMaterial = material as ShaderMaterial;
  if (!id && !shaderMaterial.isShaderMaterial) return undefined;
  const library = id ? ShaderLib[id] : undefined;
  const drawn = (
    renderer.properties.get(material) as {
      uniforms?: Record<string, IUniform>;
    }
  ).uniforms;
  return {
    shaderID: id,
    shaderType: material.type,
    shaderName: material.type,
    vertexShader: library?.vertexShader ?? shaderMaterial.vertexShader,
    fragmentShader: library?.fragmentShader ?? shaderMaterial.fragmentShader,
    uniforms:
      drawn ??
      (library
        ? UniformsUtils.clone(library.uniforms)
        : shaderMaterial.uniforms),
    defines: { ...material.defines },
  } as unknown as WebGLProgramParametersWithUniforms;
}
