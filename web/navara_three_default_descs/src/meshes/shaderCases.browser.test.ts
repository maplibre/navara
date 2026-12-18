import { MeshDesc } from "@navaramap/three";
import {
  DEPTH_MODES,
  createShaderTarget,
  drawMeshShaderCase,
  meshShaderDraws,
  type DepthModeName,
} from "@navaramap/three-testing/shaders";
import { afterAll, describe, expect, it } from "vitest";

import { MESH_SHADER_CASES } from "./shaderCases";

import * as meshes from ".";

// Each mesh descriptor's shader cases draw cleanly on a WebGL2 driver: built
// without a view by the function its `createMesh()` calls, given what the
// view gives its materials in each scene it draws in, and drawn once in each
// depth mode, under each G-buffer layout in a G-buffer scene and with the
// view's `lit` on and off where the view stamps it. What the helper gives a
// case is tested in drawMeshShaderCase.browser.test.ts.
//
// Faults planted by hand (2026-12-17), each on SwiftShader:
// - an undeclared identifier under USE_GBUFFER_SELECTIVE_EFFECT in
//   arcLine.frag.glsl: the 18 arc line draws under "every buffer" fail, and
//   no other (it failed none until the helper used every program once:
//   three checks a log only when a draw uses the program);
// - an undeclared identifier in the sky's reversed-depth vertex rewrite
//   (skyMesh.ts): the 9 sky draws in the reversed depth fail;
// - an `onBeforeRender` that throws on the rain mesh: its 12 draws fail;
// - the axes helper's cases removed, or a reason kept for a descriptor
//   that has cases: the coverage test fails;
// - an undeclared identifier at global scope in the snow's fragment shader
//   (snow.ts), or in the smooth line's vertex shader (smoothLine.ts): the
//   12 snow draws, or the 54 smooth line draws, fail;
// - the stars built from an empty catalogue: their 18 draws fail as drawing
//   nothing;
// - an undeclared identifier in the unlit branch three's built-in shaders
//   get from overrideMaterialsForMRT.ts: the 6 axes and arrow helper draws
//   in an unlit scene fail, with the 2 helper tests that draw a built-in
//   material unlit, and no other;
// - an undeclared identifier in the picking code PickableMeshWrapper adds
//   to a ShaderMaterial: the 36 pickable arc line and smooth line draws
//   fail, and no other.

/**
 * The mesh descriptors without shader cases yet, each with the reason: the
 * coverage test below fails on a descriptor in neither list.
 */
const NOT_COVERED: Record<string, string> = {
  BoxMeshDesc: "builds its material inside createMesh: moves in a later PR",
  SphereMeshDesc: "builds its material inside createMesh: moves in a later PR",
  CylinderMeshDesc:
    "builds its material inside createMesh: moves in a later PR",
  TubeMeshDesc: "builds its material inside createMesh: moves in a later PR",
  PlaneMeshDesc: "builds its material inside createMesh: moves in a later PR",
  Text3DMeshDesc: "builds its material inside createMesh: moves in a later PR",
  GlowGlobeMeshDesc:
    "builds its material inside createMesh: moves in a later PR",
  SkyBoxMeshDesc: "builds its material inside createMesh: moves in a later PR",
  GLTFModelDesc: "builds its materials after a load: moves in a later PR",
  InstancedBoxMeshDesc:
    "builds its material inside createMesh: moves in a later PR",
  InstancedSphereMeshDesc:
    "builds its material inside createMesh: moves in a later PR",
  InstancedCylinderMeshDesc:
    "builds its material inside createMesh: moves in a later PR",
  InstancedPlaneMeshDesc:
    "builds its material inside createMesh: moves in a later PR",
  InstancedGltfModelMeshDesc:
    "builds its materials after a load: moves in a later PR",
  InstancedPointMeshDesc:
    "an enhancer's shader: material/enhancer/shaderCompile.browser.test.ts in @navaramap/three; its descriptor moves in a later PR",
  PolygonMeshDesc:
    "an enhancer's shader: material/enhancer/shaderCompile.browser.test.ts in @navaramap/three; its geometry comes from the engine",
  PolylineMeshDesc:
    "an enhancer's shader: material/enhancer/shaderCompile.browser.test.ts in @navaramap/three; its geometry comes from the engine",
  SplatMeshDesc:
    "Spark's SparkRenderer compiles its own shaders and draws the splats; the view stamps nothing on them",
};

it("every mesh descriptor the package exports has shader cases, or a reason it has none", () => {
  const descs = Object.entries(meshes).filter(
    ([, value]) =>
      typeof value === "function" && value.prototype instanceof MeshDesc,
  );
  const covered = new Set<unknown>(MESH_SHADER_CASES.map(({ desc }) => desc));
  expect(descs.length).toBeGreaterThan(0);
  expect(
    descs
      .filter(([name, desc]) => !covered.has(desc) && !(name in NOT_COVERED))
      .map(([name]) => name),
  ).toEqual([]);
  // An entry of a descriptor that has cases, or that is gone, is stale.
  expect(
    Object.keys(NOT_COVERED).filter(
      (name) =>
        !descs.some(([exported]) => exported === name) ||
        covered.has(meshes[name as keyof typeof meshes]),
    ),
  ).toEqual([]);
});

describe.each(Object.keys(DEPTH_MODES) as DepthModeName[])(
  "%s depth",
  (mode) => {
    // Created while collecting, so a mode the context cannot draw skips.
    const target = createShaderTarget(mode);
    afterAll(() => target?.dispose());

    describe.each(MESH_SHADER_CASES.map((cases) => [cases.desc.name, cases]))(
      "%s draws",
      (_, cases) => {
        it.skipIf(!target).each(meshShaderDraws(cases))(
          "$name",
          async (draw) => {
            if (!target) return;
            expect(await drawMeshShaderCase(target, cases, draw)).toEqual([]);
          },
        );
      },
    );
  },
);
