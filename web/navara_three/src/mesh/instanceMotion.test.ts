import {
  BoxGeometry,
  InstancedMesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  ShaderLib,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { describe, expect, it } from "vitest";

import type { MotionBinding } from "../core/MotionDesc";

import { applyInstanceMotion } from "./instanceMotion";

const binding: MotionBinding = {
  motionId: "motion",
  shader: {
    vertex:
      "bool nvr_motion(int o, out vec3 h, out vec3 l, out mat3 a) { h = vec3(0.0); l = vec3(0.0); a = mat3(1.0); return true; }",
    uniforms: {},
    defines: {},
    cacheKey: "test",
  },
  objects: Int32Array.from([0, 1]),
  object: (i) => ({ id: i, properties: {} }),
};

function compile(
  material: MeshBasicMaterial | MeshStandardMaterial,
  lib: "basic" | "standard" = "basic",
) {
  const shader = {
    vertexShader: ShaderLib[lib].vertexShader,
    fragmentShader: ShaderLib[lib].fragmentShader,
    uniforms: {},
    defines: {},
  } as unknown as WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as WebGLRenderer);
  return shader;
}

describe("applyInstanceMotion with modelMatrixIsLocal", () => {
  it("places instances by their matrix times the mesh's, which the caller writes", () => {
    const material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const plain = applyInstanceMotion([mesh], binding, { radius: 1 });
    const plainKey = material.customProgramCacheKey();
    expect(compile(material).defines?.NVR_MOTION_MODEL_LOCAL).toBeUndefined();
    expect(mesh.matrixWorldAutoUpdate).toBe(true);
    plain();

    const undo = applyInstanceMotion([mesh], binding, {
      radius: 1,
      modelMatrixIsLocal: true,
    });
    const shader = compile(material);
    expect(shader.defines?.NVR_MOTION_MODEL_LOCAL).toBe(1);
    expect(shader.vertexShader).toContain("instanceMatrix * modelMatrix");
    expect(material.customProgramCacheKey()).not.toBe(plainKey);
    // three leaves matrixWorld to the caller.
    expect(mesh.matrixAutoUpdate).toBe(false);
    expect(mesh.matrixWorldAutoUpdate).toBe(false);
    mesh.matrixWorld.makeTranslation(3, 0, 0);
    mesh.updateMatrixWorld(true);
    expect(mesh.matrixWorld.elements[12]).toBe(3);

    undo();
    expect(mesh.matrixAutoUpdate).toBe(true);
    expect(mesh.matrixWorldAutoUpdate).toBe(true);
    // The next update derives it from the mesh's own transform again.
    mesh.updateMatrixWorld();
    expect(mesh.matrixWorld.elements[12]).toBe(0);
  });
});

describe("applyInstanceMotion on the meshes of a glTF", () => {
  it("sizes for minimumPixelSize by the instance's scale alone, one factor for every mesh", () => {
    const material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, {
      radius: 1,
      modelMatrixIsLocal: true,
    });
    const vertex = compile(material).vertexShader;
    // A node's own scale (a car body stretched 6×) would give each mesh
    // its own factor and pull the parts of a small model apart.
    expect(vertex).toContain("mat3 local = mat3(instanceMatrix);");
    expect(vertex).not.toContain("mat3 local = mat3(own);");
  });

  it("turns tangents to view space without the mesh's own world matrix", () => {
    const material = new MeshStandardMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const vertex = compile(material, "standard").vertexShader;
    expect(vertex).toContain(
      "transformedTangent = ( viewMatrix * vec4( transformedTangent, 0.0 ) ).xyz;",
    );
    expect(vertex).not.toContain("modelViewMatrix * vec4( transformedTangent");
  });

  it("gives a geometry two meshes share back without the object index", () => {
    const geometry = new BoxGeometry();
    const a = new InstancedMesh(geometry, new MeshBasicMaterial(), 2);
    const b = new InstancedMesh(geometry, new MeshBasicMaterial(), 2);
    const undo = applyInstanceMotion([a, b], binding, { radius: 1 });
    expect(geometry.getAttribute("nvr_motionObject")?.count).toBe(2);

    undo();
    expect(geometry.getAttribute("nvr_motionObject")).toBeUndefined();
  });
});
