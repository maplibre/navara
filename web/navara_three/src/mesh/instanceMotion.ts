import { encodePositionRTE, RTE_ONE_UNIFORM } from "@navaramap/three-api";
import {
  Camera,
  InstancedBufferAttribute,
  InstancedMesh,
  Material,
  MeshDepthMaterial,
  RGBADepthPacking,
  Vector2,
  Vector3,
  type BufferGeometry,
  type IUniform,
  ShaderLib,
  UniformsUtils,
  type Object3D,
  type PerspectiveCamera,
  type ShaderMaterial,
  type SkinnedMesh,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";

import type { MotionBinding } from "../core/MotionDesc";
import type { ViewContext } from "../core/ViewContext";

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
  /** The skin its meshes are drawn with, by three's skinning chunks. */
  skin?: SkinnedMesh;
  /**
   * Bound with a skin once: its programs' uniform maps carry the skin's
   * uniforms from then on, and the maps of other materials never do.
   */
  skinned: boolean;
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
   * Why its own vertex code would not reach the shadow, by
   * `customProgramCacheKey()`, for the keys whose last compile displaced:
   * three draws a cached program without compiling it again.
   */
  displacements: Map<string, string[]>;
  /** Hides the meshes drawn with it, after a refusal found while drawing. */
  onRefused?: () => void;
  /** Program cache keys refused, until the material's programs are freed. */
  refused: Set<string>;
};

// The material's own code after this reads three's matrices as the moved
// ones; until `nvr_motionSetup()` runs at the start of `main`, they hold
// nothing.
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
mat4 nvr_motionModelViewMatrix;
mat4 nvr_motionModelMatrix;
mat3 nvr_motionNormalMatrix;

// instanceMatrix: the object's axes times the instance's own matrix (and,
// under NVR_MOTION_MODEL_LOCAL, the mesh's model matrix after it), which
// places the instance in the object's frame. modelViewMatrix: the pass's view
// rotation, translated by the object's offset from the pass's camera relative
// to the eye. modelMatrix: the object's position in f32. normalMatrix: the
// view rotation. Returns whether the object is shown.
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
    vec3 offset = (nvr_motionHigh - nvr_motionCameraHigh) * nvr_motionRteOne
        + (nvr_motionLow - nvr_motionCameraLow);
    mat3 view = mat3(viewMatrix);
    nvr_motionModelViewMatrix = mat4(
        vec4(view[0], 0.0), vec4(view[1], 0.0), vec4(view[2], 0.0),
        vec4(view * offset, 1.0)
    );
    nvr_motionModelMatrix = mat4(1.0);
    nvr_motionModelMatrix[3] = vec4(nvr_motionHigh + nvr_motionLow, 1.0);
    nvr_motionNormalMatrix = view;
    return true;
}
#define instanceMatrix nvr_motionInstanceMatrix
#define modelViewMatrix nvr_motionModelViewMatrix
#define modelMatrix nvr_motionModelMatrix
#define normalMatrix nvr_motionNormalMatrix
`;

// A hidden object's vertices go outside the clip volume.
const SETUP = /* glsl */ `
    if (!nvr_motionSetup()) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }`;

const MAIN = /void\s+main\s*\(\s*(?:void\s*)?\)\s*\{/;
// After it, the motion's GLSL can use three's common definitions (`PI`).
const COMMON = /^[ \t]*#include +<common>/m;

/** `source` with its comments blanked, so offsets and line numbers still hold. */
function withoutComments(source: string): string {
  // One pass, so whichever comment opens first decides what is a comment.
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) =>
    comment.replace(/[^\n]/g, " "),
  );
}

const lineAt = (source: string, index: number) =>
  source.slice(0, index).split("\n").length;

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
 * check both make it here, so what the check accepts is what is drawn. It
 * replaces nothing: the motion's GLSL goes after `#include <common>`, or at
 * the start of a shader without it, and one line at the start of `main()`
 * places the instance. three's `#include`s are not
 * expanded yet at that point, so a statement found is in code three did not
 * write.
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
  const main = MAIN.exec(code);
  if (!main) {
    problems.push(
      "its vertex shader has no `void main() {`, at the start of which the motion places the instance: write `main` without parameters or a return type other than `void`",
    );
  }
  const common = COMMON.exec(code);
  const at =
    common && main && common.index < main.index
      ? common.index + common[0].length
      : 0;
  for (const match of code
    .slice(0, at)
    .matchAll(
      /\b(instanceMatrix|modelViewMatrix|modelMatrix|normalMatrix)\b/g,
    )) {
    problems.push(
      `its vertex shader reads \`${match[1]}\` before \`#include <common>\` (line ${lineAt(code, match.index)}), where the motion's matrices do not reach yet: read it after \`#include <common>\``,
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
  if (!main || problems.length > 0) return { vertex, problems, displacement };
  const end = main.index + main[0].length;
  return {
    vertex: [
      vertex.slice(0, at),
      `\n${binding.shader.vertex}\n${PARS}`,
      vertex.slice(at, end),
      SETUP,
      vertex.slice(end),
    ].join(""),
    problems,
    displacement,
  };
}

/** Depth materials {@link applyInstanceMotion} gave a mesh. */
const motionDepths = new WeakSet<Material>();

/**
 * The meshes of the bind that moves each geometry, until it is undone. The
 * geometry holds one object index for all of them.
 */
const geometryOwners = new WeakMap<BufferGeometry, ReadonlySet<Object3D>>();
/** Object indices the motion added to a geometry, which it reuses. */
const objectIndices = new WeakSet<InstancedBufferAttribute>();

/**
 * Why `meshes`, moved together, cannot be moved: a geometry a bind moves.
 * `rebinding` lets the meshes of that bind through, for a check made before
 * the caller undoes the bind and binds again.
 */
function geometryProblems(
  meshes: readonly Object3D[],
  rebinding: boolean,
): string[] {
  const problems = new Set<string>();
  for (const mesh of meshes) {
    const geometry = (mesh as InstancedMesh).geometry as
      BufferGeometry | undefined;
    const owners = geometry && geometryOwners.get(geometry);
    if (!owners || (rebinding && owners.has(mesh))) continue;
    const name = mesh.name ? `"${mesh.name}" ` : "";
    problems.add(
      `${name}shares its geometry with a mesh another bind moves, and a geometry holds one object index: pass meshes that share a geometry to one bind`,
    );
  }
  return [...problems];
}

/**
 * The object index of `geometry`, holding `objects`: the one the motion
 * added before when it has room, so that a geometry keeps one buffer, which
 * three frees with the geometry.
 */
function objectIndexOf(
  geometry: BufferGeometry,
  objects: Int32Array,
  capacity: number,
): InstancedBufferAttribute {
  const current = geometry.getAttribute("nvr_motionObject") as
    InstancedBufferAttribute | undefined;
  const size = Math.max(capacity, objects.length);
  if (current && objectIndices.has(current) && current.array.length >= size) {
    (current.array as Float32Array).set(objects);
    current.needsUpdate = true;
    return current;
  }
  // A larger one replaces it; three frees only the one on the geometry
  // when the geometry is disposed, and leaves the replaced one to the browser.
  const index = new InstancedBufferAttribute(new Float32Array(size), 1);
  (index.array as Float32Array).set(objects);
  objectIndices.add(index);
  geometry.setAttribute("nvr_motionObject", index);
  return index;
}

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
      `${name}uses a RawShaderMaterial, for which three declares none of the matrices and attributes the motion's GLSL reads: use a ShaderMaterial or a built-in material`,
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

/** What three's skinning chunks read, which three sets only for a SkinnedMesh. */
const SKIN_UNIFORMS = [
  "bindMatrix",
  "bindMatrixInverse",
  "boneTexture",
] as const;

function skinUniform(
  skin: SkinnedMesh,
  name: (typeof SKIN_UNIFORMS)[number],
): unknown {
  if (name !== "boneTexture") return skin[name];
  if (skin.skeleton.boneTexture === null) skin.skeleton.computeBoneTexture();
  return skin.skeleton.boneTexture;
}

/**
 * Why `meshes` cannot be drawn with the skins `skin` gives them: a patch
 * holds one skin per material, and three's chunks read the skin's
 * attributes from the geometry.
 */
function skinProblems(
  meshes: readonly Object3D[],
  skin: InstanceMotionOptions["skin"],
): string[] {
  if (!skin) return [];
  const problems = new Set<string>();
  const skins = new Map<Material, SkinnedMesh | undefined>();
  for (const mesh of meshes) {
    const instanced = mesh as InstancedMesh;
    if (!instanced.isInstancedMesh) continue;
    const name = mesh.name ? `"${mesh.name}" ` : "";
    const own = skin(instanced);
    if (own && !own.skeleton) {
      problems.add(
        `${name}is drawn with a SkinnedMesh that has no skeleton: bind one with \`bind()\` first`,
      );
    }
    const geometry = instanced.geometry;
    if (
      own &&
      (!geometry.getAttribute("skinIndex") ||
        !geometry.getAttribute("skinWeight"))
    ) {
      problems.add(
        `${name}is drawn with a skin, but its geometry has no \`skinIndex\` and \`skinWeight\`: draw it with the SkinnedMesh's geometry`,
      );
    }
    for (const material of [instanced.material].flat()) {
      if (skins.has(material) && skins.get(material) !== own) {
        problems.add(
          `${name}shares a material with a mesh drawn with another skin or with none, and a material is drawn with one skin: give each skinned mesh its own material`,
        );
      }
      skins.set(material, own);
    }
  }
  return [...problems];
}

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
      skinned: false,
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
    for (const name of state.skinned ? SKIN_UNIFORMS : []) {
      shader.uniforms[name] = {
        get value() {
          return state.skin && skinUniform(state.skin, name);
        },
      } as IUniform;
    }
    if (!state.active) return;
    const made = motionVertex(shader.vertexShader, binding);
    const key = material.customProgramCacheKey();
    // Displacement refuses only a shadow that is drawn: `onBeforeShadow`.
    if (made.displacement.length > 0) {
      state.displacements.set(key, made.displacement);
    } else {
      state.displacements.delete(key);
    }
    const problems = made.problems;
    if (problems.length > 0) {
      state.refused.add(key);
      refuseWhileDrawing(state, problems);
      return;
    }
    state.refused.delete(key);
    shader.defines = { ...shader.defines, ...binding.shader.defines };
    if (state.modelLocal) shader.defines.NVR_MOTION_MODEL_LOCAL = 1;
    // three defines it only for a SkinnedMesh; its chunks then skin
    // `transformed` and `objectNormal` in every pass.
    if (state.skin) shader.defines.USE_SKINNING = "";
    shader.vertexShader = made.vertex;
  };
  const keyWrapper = () => {
    const key = previousKey();
    return state.active && state.binding
      ? `${key}_nvr_motion${state.modelLocal ? "_model" : ""}${state.skin ? "_skin" : ""}${state.generation ? `_${state.generation}` : ""}|${state.binding.shader.cacheKey}`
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
  skin: SkinnedMesh | undefined,
): void {
  patch.active = true;
  patch.modelLocal = options.modelMatrixIsLocal ?? false;
  patch.skin = skin;
  if (skin) patch.skinned = true;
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
  /**
   * The SkinnedMesh whose skin bends a mesh's vertices, as three draws that
   * SkinnedMesh, before the instance is placed; `undefined` for a mesh
   * without one. The SkinnedMesh is not drawn, so three does not update it:
   * pose its bones and call `skeleton.update()` before the frame is drawn.
   * Its geometry's `skinIndex` and `skinWeight` must be on the mesh's
   * geometry, and a skinned mesh needs materials of its own.
   */
  skin?: (mesh: InstancedMesh) => SkinnedMesh | undefined;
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
 * that share materials or a geometry are passed together. Returns the
 * function that undoes it; until then the meshes ignore their own world
 * matrix. Each geometry keeps the object index the motion adds to it
 * (`nvr_motionObject`, one float per instance its meshes can draw) after it
 * is undone: the next bind reuses it, and three frees it with the geometry.
 * A bind whose meshes can draw more instances replaces it with a larger one,
 * which leaves the replaced buffer unfreed.
 *
 * Throws, before changing anything, for a mesh that is not an
 * `InstancedMesh`, a `RawShaderMaterial`, an own `customDepthMaterial`, a
 * shadow caster whose materials cut out or displace the shadow differently,
 * a geometry another bind moves, an instance count that is not the number
 * of objects, or a `skin` its mesh cannot be drawn with (a SkinnedMesh
 * without a skeleton, a geometry without skin attributes, a material shared
 * with a mesh of another skin). What only the shader
 * shows ({@link checkInstanceMotion} finds it before binding) is reported
 * with `console.error` when the mesh is drawn, and every mesh passed is
 * hidden until it is undone.
 */
export function applyInstanceMotion(
  meshes: readonly InstancedMesh[],
  binding: MotionBinding,
  options: InstanceMotionOptions,
): () => void {
  const problems = [
    ...geometryProblems(meshes, false),
    ...skinProblems(meshes, options.skin),
    ...meshes.flatMap((mesh) => [
      ...meshProblems(mesh),
      ...(mesh.isInstancedMesh && mesh.count !== binding.objects.length
        ? [
            `draws ${mesh.count} instances for ${binding.objects.length} objects: set its count to the number of objects`,
          ]
        : []),
    ]),
  ];
  if (problems.length > 0) {
    throw new Error(refusal(binding, options.label, problems));
  }
  const uniforms = meshUniforms(options.radius, options.minimumPixelSize);

  // The meshes of one bind share the uniforms, and the encoding depends on
  // the position alone: it is encoded once per position the drawing camera
  // takes, whichever camera that is.
  const encoded = new Vector3(NaN, NaN, NaN);
  const setCamera = (camera: Camera) => {
    _cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    if (_cameraPosition.equals(encoded)) return;
    encodePositionRTE(
      _cameraPosition,
      uniforms.nvr_motionCameraHigh.value,
      uniforms.nvr_motionCameraLow.value,
    );
    encoded.copy(_cameraPosition);
  };

  const patched = new Set<Material>();
  /** The skin each patched material is drawn with. */
  const skins = new Map<Material, SkinnedMesh | undefined>();
  const restores: (() => void)[] = [];
  /** Meshes a refusal found while drawing hid. */
  const hidden = new Map<InstancedMesh, number>();
  // Meshes may share a geometry (glTF nodes of one mesh): one object index
  // per geometry, sized for the most instances its meshes can draw. It stays
  // on the geometry when undone, for the next bind to reuse.
  const owners: ReadonlySet<Object3D> = new Set(meshes);
  const geometries = new Map<BufferGeometry, number>();
  for (const mesh of meshes) {
    const capacity = mesh.instanceMatrix.count;
    geometries.set(
      mesh.geometry,
      Math.max(geometries.get(mesh.geometry) ?? 0, capacity),
    );
  }
  for (const [geometry, capacity] of geometries) {
    objectIndexOf(geometry, binding.objects, capacity);
    geometryOwners.set(geometry, owners);
    restores.push(() => {
      if (geometryOwners.get(geometry) === owners) {
        geometryOwners.delete(geometry);
      }
    });
  }
  for (const mesh of meshes) {
    const materials = [mesh.material].flat() as Material[];
    const skin = options.skin?.(mesh);
    for (const material of materials) {
      patched.add(material);
      skins.set(material, skin);
    }

    const depth = new MeshDepthMaterial({ depthPacking: RGBADepthPacking });
    motionDepths.add(depth);
    patched.add(depth);
    skins.set(depth, skin);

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
        // The key is built only for a material with a displacing program.
        const displacement =
          patch?.active && patch.displacements.size > 0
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
    bindPatch(patch, binding, uniforms, options, skins.get(material));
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
 * counts are not checked, so it runs before the caller sets them. Pass the
 * `skin` the meshes will be bound with.
 */
export function checkInstanceMotion(
  ctx: ViewContext,
  meshes: readonly Object3D[],
  binding: MotionBinding,
  options: Pick<InstanceMotionOptions, "skin"> = {},
): void {
  let problems = [
    ...geometryProblems(meshes, true),
    ...skinProblems(meshes, options.skin),
    ...meshes.flatMap(meshProblems),
  ];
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
