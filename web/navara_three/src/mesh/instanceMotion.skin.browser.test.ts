import {
  Bone,
  CylinderGeometry,
  Group,
  DirectionalLight,
  Float32BufferAttribute,
  InstancedMesh,
  type Material,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  RGBADepthPacking,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { expect, it, vi } from "vitest";

import type { MotionBinding } from "../core/MotionDesc";
import { createWebGL2Context } from "../utils/depthBuffer";

import { applyInstanceMotion } from "./instanceMotion";

// On a WebGL2 driver, a mesh moved with `skin` is bent as three bends the
// SkinnedMesh it names: an InstancedMesh with that SkinnedMesh's geometry,
// placed by a motion at the origin, covers the pixels the SkinnedMesh
// covers, in its material's pass and in its shadow's depth material, and the
// unskinned mesh (the control) covers others.
//
// Faults planted by hand (2026-12-17, SwiftShader; the first three before
// the armature case was added):
// - USE_SKINNING left out of the patch's defines: both cases fail (165
//   pixels differ in each, as many as the control);
// - the skin set on the materials but not on the depth material: the depth
//   case fails (165), the material's passes (0);
// - boneTexture read as null: both cases fail (191 each);
// - bindMatrix and bindMatrixInverse read as the identity: the armature
//   case fails (166), the others pass, their bind matrices being the
//   identity.

// The camera's RTE halves come from a WASM these tests do not load. The
// objects sit at the origin and the camera within meters of it, so the high
// halves are 0.
vi.mock("@navaramap/three-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@navaramap/three-api")>()),
  encodePositionRTE: (
    original: { x: number; y: number; z: number },
    high: { set(x: number, y: number, z: number): unknown },
    low: { set(x: number, y: number, z: number): unknown },
  ) => {
    high.set(0, 0, 0);
    low.set(original.x, original.y, original.z);
    return { high, low };
  },
}));

const SIZE = 48;

function createRenderer(): { renderer: WebGLRenderer; errors: string[] } {
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: true,
  });
  if (!context) throw new Error("WebGL2 is unavailable");
  const renderer = new WebGLRenderer({ canvas, context });
  renderer.setSize(SIZE, SIZE, false);
  const errors: string[] = [];
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, program, vs, fs) => {
    errors.push(
      [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vs),
        gl.getShaderInfoLog(fs),
      ]
        .filter(Boolean)
        .join("\n")
        .trim(),
    );
  };
  return { renderer, errors };
}

/** A 2 m column whose upper half is bound to a bone bent 80 degrees at its middle. */
function bentColumn(material: Material): SkinnedMesh {
  const geometry = new CylinderGeometry(0.2, 0.2, 2, 8, 16);
  const position = geometry.getAttribute("position");
  const indices: number[] = [];
  const weights: number[] = [];
  for (let i = 0; i < position.count; i++) {
    const w = Math.min(Math.max((position.getY(i) + 0.2) / 0.4, 0), 1);
    indices.push(0, 1, 0, 0);
    weights.push(1 - w, w, 0, 0);
  }
  geometry.setAttribute("skinIndex", new Uint16BufferAttribute(indices, 4));
  geometry.setAttribute("skinWeight", new Float32BufferAttribute(weights, 4));
  const root = new Bone();
  root.position.y = -1;
  const middle = new Bone();
  middle.position.y = 1;
  root.add(middle);
  const mesh = new SkinnedMesh(geometry, material);
  mesh.add(root);
  mesh.bind(new Skeleton([root, middle]));
  middle.rotation.z = (80 * Math.PI) / 180;
  mesh.updateMatrixWorld(true);
  mesh.skeleton.update();
  return mesh;
}

/**
 * The column laid out as glTF exporters lay out a skin: in centimeters along
 * +Z under an armature turned -90 degrees about X and scaled by 0.01, with
 * the bones beside the SkinnedMesh rather than under it.
 */
function armatureColumn(material: Material): SkinnedMesh {
  const geometry = new CylinderGeometry(20, 20, 200, 8, 16).rotateX(
    Math.PI / 2,
  );
  const position = geometry.getAttribute("position");
  const indices: number[] = [];
  const weights: number[] = [];
  for (let i = 0; i < position.count; i++) {
    const w = Math.min(Math.max((position.getZ(i) + 20) / 40, 0), 1);
    indices.push(0, 1, 0, 0);
    weights.push(1 - w, w, 0, 0);
  }
  geometry.setAttribute("skinIndex", new Uint16BufferAttribute(indices, 4));
  geometry.setAttribute("skinWeight", new Float32BufferAttribute(weights, 4));
  const armature = new Group();
  armature.rotation.x = -Math.PI / 2;
  armature.scale.setScalar(0.01);
  const root = new Bone();
  root.position.z = -100;
  const middle = new Bone();
  middle.position.z = 100;
  root.add(middle);
  const mesh = new SkinnedMesh(geometry, material);
  armature.add(mesh, root);
  armature.updateMatrixWorld(true);
  mesh.bind(new Skeleton([root, middle]));
  middle.rotation.y = (80 * Math.PI) / 180;
  armature.updateMatrixWorld(true);
  mesh.skeleton.update();
  return mesh;
}

/** A motion that places its one object at the origin, facing +Z. */
const AT_ORIGIN: MotionBinding = {
  motionId: "motion",
  shader: {
    vertex: /* glsl */ `
bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    positionHigh = vec3(0.0);
    positionLow = vec3(0.0);
    axes = mat3(1.0);
    return true;
}`,
    uniforms: {},
    defines: {},
    cacheKey: "origin",
  },
  objects: Int32Array.from([0]),
  object: (index) => ({ id: index, properties: {} }),
};

/** Whether each pixel of `object` drawn from the front is covered. */
function coverage(renderer: WebGLRenderer, object: Object3D): boolean[] {
  const target = new WebGLRenderTarget(SIZE, SIZE);
  const camera = new OrthographicCamera(-1.5, 1.5, 1.5, -1.5, 0.1, 10);
  camera.position.set(0, 0, 5);
  camera.lookAt(new Vector3());
  camera.updateMatrixWorld();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.render(new Scene().add(object), camera);
  const pixels = new Uint8Array(SIZE * SIZE * 4);
  renderer.readRenderTargetPixels(target, 0, 0, SIZE, SIZE, pixels);
  renderer.setRenderTarget(null);
  target.dispose();
  // Any channel: a packed depth can have a zero alpha.
  return Array.from({ length: SIZE * SIZE }, (_, i) =>
    pixels.subarray(i * 4, i * 4 + 4).some((v) => v > 0),
  );
}

const differing = (a: boolean[], b: boolean[]) =>
  a.filter((covered, i) => covered !== b[i]).length;

/**
 * An InstancedMesh with `source`'s geometry and `material`, moved to the
 * origin with `source` as its skin (or none), its model matrix the source's.
 */
function moved(
  source: SkinnedMesh,
  material: Material,
  skinned: boolean,
): { mesh: InstancedMesh; undo: () => void } {
  const mesh = new InstancedMesh(source.geometry, material, 1);
  mesh.castShadow = true;
  const undo = applyInstanceMotion([mesh], AT_ORIGIN, {
    radius: 1,
    modelMatrixIsLocal: true,
    skin: skinned ? () => source : undefined,
  });
  mesh.matrixWorld.copy(source.matrixWorld);
  return { mesh, undo };
}

it.each([
  ["at the origin", bentColumn],
  ["under a turned and scaled armature, its bones beside it", armatureColumn],
])(
  "bends a moved mesh with its skin as three bends the SkinnedMesh %s, in its material's pass",
  (_, column) => {
    const { renderer, errors } = createRenderer();
    const shown = column(new MeshStandardMaterial());
    const expected = coverage(renderer, shown.parent ?? shown);

    const source = column(new MeshBasicMaterial());
    // One bind at a time: they share the source's geometry.
    const [actual, control] = [true, false].map((skin) => {
      const { mesh, undo } = moved(source, new MeshStandardMaterial(), skin);
      const drawn = coverage(renderer, mesh);
      undo();
      return drawn;
    });
    renderer.dispose();

    expect(errors.join("\n")).toBe("");
    console.info(
      `pixels differing from the SkinnedMesh: skinned ${differing(actual, expected)}, unskinned ${differing(control, expected)}`,
    );
    expect(differing(actual, expected)).toBeLessThanOrEqual(2);
    expect(differing(control, expected)).toBeGreaterThan(30);
  },
);

it("bends a moved mesh with its skin in the depth material that draws its shadow", () => {
  const { renderer, errors } = createRenderer();
  renderer.shadowMap.enabled = true;
  const depth = () => new MeshDepthMaterial({ depthPacking: RGBADepthPacking });
  const expected = coverage(renderer, bentColumn(depth()));

  const source = bentColumn(new MeshBasicMaterial());
  const draws = [true, false].map((skin) => {
    const { mesh, undo } = moved(source, new MeshBasicMaterial(), skin);
    // A shadow pass compiles the depth material as three draws the shadow.
    const light = new DirectionalLight();
    light.castShadow = true;
    light.shadow.mapSize.set(16, 16);
    light.position.set(0, 0, 10);
    renderer.render(
      new Scene().add(mesh, light, light.target),
      new PerspectiveCamera(),
    );
    const shadow = mesh.customDepthMaterial;
    if (!shadow) throw new Error("the motion gave the mesh no depth material");
    mesh.material = shadow;
    const drawn = coverage(renderer, mesh);
    undo();
    return drawn;
  });
  renderer.dispose();

  expect(errors.join("\n")).toBe("");
  const [actual, control] = draws;
  console.info(
    `depth pixels differing from the SkinnedMesh: skinned ${differing(actual, expected)}, unskinned ${differing(control, expected)}`,
  );
  expect(differing(actual, expected)).toBeLessThanOrEqual(2);
  expect(differing(control, expected)).toBeGreaterThan(30);
});
