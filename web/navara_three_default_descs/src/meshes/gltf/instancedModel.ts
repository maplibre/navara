import type { Color } from "@navaramap/three";
import {
  Color as ThreeColor,
  Euler,
  InstancedMesh,
  Matrix4,
  Mesh,
  Quaternion,
  SkinnedMesh,
  Vector3,
  type Material,
  type Object3D,
} from "three";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";

import {
  modelRTECallback,
  patchMaterialForModelRTE,
  type ModelRTE,
} from "./modelRte";

/**
 * Per-instance configuration for a single model instance.
 * Represents one full model; the transform is applied to every sub-mesh of that instance.
 */
export type ModelChildConfig = {
  position?: { x: number; y: number; z: number };
  rotation?: { x: number; y: number; z: number };
  scale?: { x: number; y: number; z: number };
  matrix?: Matrix4;
  /** Per-instance tint multiplied into the material color. */
  color?: Color;
};

/** One mesh node of a model, drawn for every instance. */
export type SubMesh = {
  inst: InstancedMesh;
  /** The node, which a clip animates; not drawn. */
  sourceMesh: Mesh;
  /** The node's place in the model when it was loaded. */
  sourceLocal: Matrix4;
};

export type ShadowOptions = { castShadow?: boolean; receiveShadow?: boolean };

const _position = new Vector3();
const _quaternion = new Quaternion();
const _scale = new Vector3();
const _euler = new Euler();
const _T = new Matrix4();
const _composed = new Matrix4();
const _color = new ThreeColor();

export function composeInstanceTransform(
  config: ModelChildConfig,
  out: Matrix4,
): Matrix4 {
  if (config.matrix) return out.copy(config.matrix);
  const pos = config.position;
  _position.set(pos?.x ?? 0, pos?.y ?? 0, pos?.z ?? 0);

  const rot = config.rotation;
  if (rot) {
    _euler.set(rot.x, rot.y, rot.z);
    _quaternion.setFromEuler(_euler);
  } else {
    _quaternion.identity();
  }

  const s = config.scale;
  _scale.set(s?.x ?? 1, s?.y ?? 1, s?.z ?? 1);

  return out.compose(_position, _quaternion, _scale);
}

/** Apply a ModelChildConfig to an Object3D via compose/decompose. */
export function applyTransformToObject(
  obj: Object3D,
  config: ModelChildConfig,
): void {
  composeInstanceTransform(config, _T);
  _T.decompose(obj.position, obj.quaternion, obj.scale);
}

/** Whether the model has a skin, which an `InstancedMesh` cannot draw. */
export function hasSkinnedMesh(scene: Object3D): boolean {
  let skinned = false;
  scene.traverse((o) => {
    if (o instanceof SkinnedMesh) skinned = true;
  });
  return skinned;
}

/**
 * The materials that draw a loaded glTF scene's instances: of every node in
 * a clone of a skinned scene, of the mesh nodes alone otherwise.
 */
export function modelMaterials(scene: Object3D): Set<Material> {
  const skinned = hasSkinnedMesh(scene);
  const materials = new Set<Material>();
  scene.traverse((o) => {
    if (!skinned && !(o instanceof Mesh)) return;
    const material = (o as Partial<Mesh>).material;
    if (material) for (const m of [material].flat()) materials.add(m);
  });
  return materials;
}

/** Patches a loaded glTF scene's materials to draw relative to the eye. */
export function patchSceneForModelRTE(scene: Object3D, rte: ModelRTE): void {
  for (const material of modelMaterials(scene)) {
    patchMaterialForModelRTE(material, rte);
  }
}

/**
 * One `InstancedMesh` per mesh node of a loaded glTF scene without skins,
 * with room for `capacity` instances of the model and one written for each of
 * `children`: what an `InstancedGltfModelMeshDesc` draws, so a test draws the
 * same without a view. The scene's materials are patched first
 * ({@link patchSceneForModelRTE}), and its world matrices are up to date.
 */
export function createSubMeshes(
  scene: Object3D,
  children: readonly ModelChildConfig[],
  capacity: number,
  shadows: ShadowOptions,
  rte: ModelRTE,
): SubMesh[] {
  const subMeshes: SubMesh[] = [];
  scene.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    const inst = createInstances(node, capacity, shadows, rte);
    inst.count = children.length;
    subMeshes.push({
      inst,
      sourceMesh: node,
      sourceLocal: node.matrixWorld.clone(),
    });
  });
  children.forEach((config, i) => writeInstanceAt(subMeshes, i, config));
  return subMeshes;
}

/** An `InstancedMesh` drawing `sourceMesh`'s geometry and material. */
export function createInstances(
  sourceMesh: Mesh,
  capacity: number,
  shadows: ShadowOptions,
  rte: ModelRTE,
): InstancedMesh {
  const inst = new InstancedMesh(
    sourceMesh.geometry,
    sourceMesh.material,
    capacity,
  );
  inst.frustumCulled = false;
  inst.castShadow = shadows.castShadow ?? false;
  inst.receiveShadow = shadows.receiveShadow ?? false;
  // The node's own array, which a clip writes to: an `InstancedMesh` makes
  // none, and three cannot draw a geometry with morph targets without it.
  inst.morphTargetInfluences = sourceMesh.morphTargetInfluences;
  inst.morphTargetDictionary = sourceMesh.morphTargetDictionary;
  installRTECallback(inst, rte);
  setupShadowDepth(inst, rte);
  return inst;
}

/** Write instance slot `i` into every sub-mesh as `T_i * sourceLocal_s`. */
export function writeInstanceAt(
  subMeshes: readonly SubMesh[],
  i: number,
  config: ModelChildConfig,
): void {
  composeInstanceTransform(config, _T);
  for (const { inst, sourceLocal } of subMeshes) {
    _composed.multiplyMatrices(_T, sourceLocal);
    inst.setMatrixAt(i, _composed);
    inst.instanceMatrix.needsUpdate = true;
  }
  writeColorAt(subMeshes, i, config);
}

/**
 * Set per-instance tint on every sub-mesh. Three.js's `setColorAt` lazily
 * allocates `instanceColor` (filled white) on first call, so omitting color
 * stays free until at least one instance opts in. Once `instanceColor`
 * exists, an unset color resets the slot to white so stale colors from a
 * prior occupant (after swap-with-last removal or replaceAll) don't leak.
 */
function writeColorAt(
  subMeshes: readonly SubMesh[],
  i: number,
  config: ModelChildConfig,
): void {
  if (config.color) _color.set(config.color.raw);
  else _color.setRGB(1, 1, 1);
  for (const { inst } of subMeshes) {
    if (!config.color && !inst.instanceColor) continue;
    inst.setColorAt(i, _color);
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  }
}

/**
 * One instance of a skinned model: a clone of its scene, whose materials are
 * patched first ({@link patchSceneForModelRTE}) and which the clone shares.
 */
export function createSkinnedInstance(
  source: Object3D,
  config: ModelChildConfig,
  shadows: ShadowOptions,
  rte: ModelRTE,
): Object3D {
  const scene = cloneSkinned(source);
  applyTransformToObject(scene, config);

  scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    o.castShadow = shadows.castShadow ?? false;
    o.receiveShadow = shadows.receiveShadow ?? false;
    // RTE re-projects vertices in the shader, so the CPU-side bounding
    // sphere transformed by matrixWorld doesn't match rendered position.
    // Disable frustum culling to avoid false-positive culls.
    o.frustumCulled = false;
    installRTECallback(o, rte);
    setupShadowDepth(o, rte);
  });
  return scene;
}

/**
 * Install the per-frame RTE callback on a mesh. The callback writes uniforms
 * the model's materials share, so every mesh needs it: one drawn before the
 * mesh that has it would be drawn with the previous frame's camera.
 *
 * The shadow pass is handled separately by {@link setupShadowDepth}, which
 * the caller must install on every shadow-casting mesh: the built-in depth
 * material carries no RTE shader chunks, and `modelViewMatrix` is per-mesh,
 * so the RTE uniforms alone would draw the shadow at the translation-stripped
 * origin.
 */
function installRTECallback(mesh: Mesh, rte: ModelRTE): void {
  const callback = modelRTECallback(mesh, rte);
  if (callback) mesh.onBeforeRender = callback;
}

/**
 * Make the shadow/depth pass draw the mesh at its true ECEF position. That
 * pass uses three.js' built-in depth material, which has no RTE shader
 * chunks, so we restore the full translation on the CPU: rebuild the world
 * matrix with the model's position added back and write
 * `shadowCamera.matrixWorldInverse × fullMatrix` straight into
 * `modelViewMatrix`. The product is formed in JS f64 and only the small,
 * view-relative result is uploaded as f32, so no precision is lost. For an
 * `InstancedMesh` the GPU applies each `instanceMatrix` on top of this shared
 * base.
 */
function setupShadowDepth(mesh: Mesh, rte: ModelRTE): void {
  const stripped = new Vector3();
  const fullMatrix = new Matrix4();
  mesh.onBeforeShadow = (
    _renderer: unknown,
    _scene: unknown,
    _camera: unknown,
    shadowCamera: { matrixWorldInverse: Matrix4 },
  ) => {
    if (!mesh.castShadow) return;
    stripped.setFromMatrixPosition(mesh.matrixWorld);
    fullMatrix.copy(mesh.matrixWorld);
    fullMatrix.setPosition(stripped.add(rte.position));
    mesh.modelViewMatrix.multiplyMatrices(
      shadowCamera.matrixWorldInverse,
      fullMatrix,
    );
  };
}
