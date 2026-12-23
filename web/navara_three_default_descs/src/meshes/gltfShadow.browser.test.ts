import {
  initNavaraApi,
  shaderEnvOf,
  stampRenderDefines,
  type MeshShaderCases,
} from "@navaramap/three";
import {
  DEPTH_MODES,
  createShaderTarget,
  type DepthModeName,
  type ShaderTarget,
} from "@navaramap/three-testing/shaders";
import {
  DirectionalLight,
  DoubleSide,
  Group,
  Mesh,
  MeshLambertMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGLRenderTarget,
  type Material,
  type Object3D,
} from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  gltfModel,
  instancedGltfModels,
  type GltfCase,
} from "./gltf/gltfShaderCases";

// The glTF descriptors' models in a scene whose sun casts shadows, which
// compiles the programs that draw them in a shadow map and the ones that
// receive a shadow (USE_SHADOWMAP): the shader cases are drawn without
// shadows. The view's cascades (@navaramap/three-csm) are not drawn here.
//
// Faults planted by hand (2026-12-22), each on SwiftShader, fail in every
// depth mode the cases they reach and no other: an undeclared identifier in
// GLTFModelDesc's depth material, its transmission kept (the transmissive
// case), its `onBeforeShadow` taken out, and the same for the instanced
// meshes and the skinned clones, or the model's position left out of theirs;
// the world position modelRte.ts looks a received shadow up at, moved (the
// "is dark in a shadow" tests).

beforeAll(() => initNavaraApi());

/**
 * Off the origin, where the matrices of a model drawn relative to the eye
 * leave it.
 */
const MODEL_POSITION = new Vector3(1000, 0, 0);

/**
 * Draws `model`, then from the same place the white wall it faces, and
 * returns how bright the middle of the wall is. The sun shines on the wall
 * from behind the model: three draws a one-sided mesh's back faces in a
 * shadow map.
 */
function wallFacing(target: ShaderTarget, model: Object3D): number {
  const wall = new Mesh(new PlaneGeometry(40, 40), new MeshLambertMaterial());
  wall.receiveShadow = true;
  wall.position.z = 10;
  wall.rotation.y = Math.PI;
  return drawInSun(target, model, MODEL_POSITION, -10, [wall], [-1, 1]);
}

/**
 * Draws `model`, in the sun from in front of it, and returns how bright its
 * middle, at `center`, is, with a screen between them or not.
 */
function modelBehind(
  target: ShaderTarget,
  model: Object3D,
  center: Vector3,
  screened: boolean,
): number {
  const screen = new Mesh(
    new PlaneGeometry(9, 9),
    new MeshLambertMaterial({ side: DoubleSide }),
  );
  screen.castShadow = true;
  // Behind the camera.
  screen.position.z = 10;
  return drawInSun(target, model, center, 15, screened ? [screen] : [], [-1]);
}

/**
 * Draws `model` and `others`, placed from `center`, in the light of a sun at
 * `sunZ` that casts shadows, from 5 m before `center`, once in each of the
 * directions along Z, and returns the green of the middle of the last draw.
 */
function drawInSun(
  target: ShaderTarget,
  model: Object3D,
  center: Vector3,
  sunZ: number,
  others: Object3D[],
  directions: number[],
): number {
  const { renderer } = target;
  const scene = new Scene();
  const surroundings = new Group();
  surroundings.position.copy(center);
  const sun = new DirectionalLight();
  sun.position.set(0, 0, sunZ);
  sun.castShadow = true;
  surroundings.add(sun, sun.target, ...others);
  scene.add(surroundings, model);
  scene.traverse((object) => {
    const material = (object as Partial<Mesh>).material as Material | undefined;
    if (material) {
      stampRenderDefines(material, { gbuffer: null, sceneLit: true });
    }
  });
  const camera = new PerspectiveCamera(60, 1, 0.1, 100);
  const output = new WebGLRenderTarget(4, 4);
  const pixel = new Uint8Array(4);
  renderer.shadowMap.enabled = true;
  camera.position.copy(center).z += 5;
  for (const direction of directions) {
    camera.lookAt(center.x, center.y, camera.position.z + direction);
    renderer.setRenderTarget(output);
    renderer.render(scene, camera);
  }
  renderer.readRenderTargetPixels(output, 2, 2, 1, 1, pixel);
  renderer.setRenderTarget(null);
  // three checks a program's log on its first use.
  for (const program of renderer.info.programs ?? []) program.getUniforms();
  output.dispose();
  sun.shadow.dispose();
  // Frees the programs too: a case that found one already compiled would
  // not report its errors.
  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    object.geometry.dispose();
    (object.material as Material).dispose();
    object.customDepthMaterial?.dispose();
  });
  return pixel[1];
}

/** Expects `build`'s model to shade the wall, and only when it casts. */
function expectShadow(
  target: ShaderTarget | null,
  { build }: MeshShaderCases<GltfCase>,
  config: GltfCase,
): void {
  if (!target) throw new Error("Skipped without a target");
  const env = shaderEnvOf(target.renderer);
  const wall = (castShadow: boolean) =>
    wallFacing(
      target,
      build(
        {
          ...config,
          position: MODEL_POSITION,
          castShadow,
          receiveShadow: true,
        },
        env,
      ),
    );
  target.shaderErrors.length = 0;
  expect(wall(false)).toBeGreaterThan(0);
  const shaded = wall(true);
  expect(target.shaderErrors).toEqual([]);
  expect(shaded).toBe(0);
}

/** Expects `build`'s model to be dark behind a screen, and only there. */
function expectShaded(
  target: ShaderTarget | null,
  { build }: MeshShaderCases<GltfCase>,
  model: GltfCase["model"],
  child = new Vector3(),
): void {
  if (!target) throw new Error("Skipped without a target");
  const env = shaderEnvOf(target.renderer);
  const middle = (screened: boolean) =>
    modelBehind(
      target,
      build(
        {
          model,
          position: MODEL_POSITION,
          children: [{ position: child }],
          receiveShadow: true,
        },
        env,
      ),
      MODEL_POSITION.clone().add(child),
      screened,
    );
  target.shaderErrors.length = 0;
  expect(middle(false)).toBeGreaterThan(0);
  const shaded = middle(true);
  expect(target.shaderErrors).toEqual([]);
  expect(shaded).toBe(0);
}

/** Farther than the sun's shadow reaches. */
const AWAY = new Vector3(0, 20, 0);

/** One for each way a vertex gets its place before the shadow is looked up. */
const RECEIVERS = ["lit", "skinned", "with a morph target"] as const;

describe.each(Object.keys(DEPTH_MODES) as DepthModeName[])(
  "%s depth",
  (mode) => {
    const target = createShaderTarget(mode);
    afterAll(() => target?.dispose());

    describe.skipIf(!target)("GLTFModelDesc", () => {
      it.each(gltfModel.cases.filter(({ pickable }) => !pickable))(
        "casts a shadow, receiving them too: $name",
        ({ config }) => expectShadow(target, gltfModel, config),
      );
      it.each(RECEIVERS)("is dark in a shadow: %s", (model) =>
        expectShaded(target, gltfModel, model),
      );
    });

    describe.skipIf(!target)("InstancedGltfModelMeshDesc", () => {
      it.each([...instancedGltfModels.cases])(
        "casts a shadow, receiving them too: $name",
        ({ config }) => expectShadow(target, instancedGltfModels, config),
      );
      it.each(RECEIVERS)("is dark in a shadow: %s", (model) =>
        expectShaded(target, instancedGltfModels, model),
      );
      it.each(RECEIVERS)(
        "is dark in a shadow away from the descriptor's origin: %s",
        (model) => expectShaded(target, instancedGltfModels, model, AWAY),
      );
    });
  },
);
