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
//   get from overrideMaterialsForMRT.ts (2026-12-18): the 375 draws of a
//   built-in material in an unlit scene (the axes and arrow helpers, the
//   shapes, the text, the instanced descriptors and the docs' instanced
//   example) fail, with the 3 helper tests that draw a built-in material
//   unlit, and no other;
// - an undeclared identifier in the picking code PickableMeshWrapper adds
//   to a ShaderMaterial: the 36 pickable arc line and smooth line draws
//   fail, and no other;
// - an undeclared identifier in glowGlobe.frag.glsl, or in skyBox.frag.glsl
//   (2026-12-18): the 6 glow globe draws, or the 6 sky box draws, fail;
// - an undeclared identifier in the picking code PickableInstancedMeshWrapper
//   adds (2026-12-18): the 96 pickable instanced box, sphere, cylinder and
//   plane draws fail, and no other;
// - an undeclared identifier in project_vertex_rte_model.glsl (2026-12-22),
//   in its USE_INSTANCING branch: the 180 instanced glTF draws without a skin
//   fail; in its other branch: the 180 GLTFModelDesc draws and the 18
//   skinned instanced ones fail; in the world position modelRte.ts writes:
//   the 36 transmissive glTF draws fail; and no other;
// - the guard against patching a material twice taken out of modelRte.ts:
//   the 18 GLTFModelDesc draws of two meshes sharing a material fail;
// - the morph influences not handed to the instances (instancedModel.ts):
//   the 18 instanced draws with a morph target fail;
// - an undeclared identifier under USE_INSTANCING_COLOR in the shader
//   modelRte.ts writes: the 18 instanced glTF draws with instance colors
//   fail, and no other.

/**
 * The mesh descriptors without shader cases yet, each with the reason: the
 * coverage test below fails on a descriptor in neither list.
 */
const NOT_COVERED: Record<string, string> = {
  InstancedPointMeshDesc:
    "an enhancer's shader: material/enhancer/shaderCompile.browser.test.ts in @navaramap/three; its descriptor, whose shaders differ mostly by the motion it binds, moves with the motion descriptors",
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
