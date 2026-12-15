import {
  BufferGeometry,
  Float32BufferAttribute,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Scene,
  WebGLRenderer,
  type WebGLRendererParameters,
} from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createWebGL2Context,
  supportsReversedDepthBuffer,
} from "../../utils/depthBuffer";
import {
  computeGBufferDefines,
  resolveGBufferOptions,
  type GBufferOptions,
} from "../gbufferLayout";
import { overrideMaterialsForMRT } from "../overrideMaterialsForMRT";
import { createShadowDepthMaterial } from "../shadowDepthMaterial";

import type { ShaderName } from "./MaterialEnhancer";
import { MODEL_BASE_SHADER_CASES } from "./model/modelBaseEnhancer/shaderCases";
import { MODEL_WATER_SHADER_CASES } from "./model/modelWaterEnhancer/shaderCases";
import { PNTS_SHADER_CASES } from "./model/pntsEnhancer/shaderCases";
import { POLYGON_BASE_SHADER_CASES } from "./polygon/polygonBaseEnhancer/shaderCases";
import { POLYGON_WATER_SHADER_CASES } from "./polygon/polygonWaterEnhancer/shaderCases";
import { SHADOW_MAP_DEPTH_SHADER_CASES } from "./shadowMap/shadowMapDepthEnhancer/shaderCases";
import type { ShaderCases } from "./test-utils/shaderCases";

// Every ShaderLib shader an enhancer declares compiles and links on a WebGL2
// driver, with each props case of its unit test (testShaderCompatibility,
// which only transforms the shader as a string), under each G-buffer layout
// CustomRenderPass stamps and each depth mode, both as drawn and as a shadow
// caster's depth material.
//
// Faults planted by hand (2026-12-15), each failing on SwiftShader:
// - `void main() {` followed by an undeclared variable under
//   `#ifdef USE_GBUFFER_SHADOW`: the "every buffer" cases fail, the others
//   pass.
// - `GBUFFER_WRITE_EFFECT(` renamed in the transformed fragment shader:
//   every case of the materials that write it fails (pnts writes
//   GBUFFER_WRITE_EFFECT_ID_ONLY and passes).
// - an undeclared identifier in the standard-depth branch of
//   shadowmap_depth_fragment.glsl: 96 "shadow depth" cases fail under the
//   logarithmic and standard depth; in its reversed branch, 48 under the
//   reversed depth. Neither fails without the "shadow depth" variant.

const CASES = [
  POLYGON_BASE_SHADER_CASES,
  POLYGON_WATER_SHADER_CASES,
  MODEL_BASE_SHADER_CASES,
  MODEL_WATER_SHADER_CASES,
  PNTS_SHADER_CASES,
  SHADOW_MAP_DEPTH_SHADER_CASES,
] as ShaderCases[];

// ShaderLib materials; a plain ShaderMaterial has no shader of its own to
// transform, so an enhancer declaring "shader" is not covered here.
const MATERIALS: Partial<Record<ShaderName, new () => Material>> = {
  basic: MeshBasicMaterial,
  lambert: MeshLambertMaterial,
  phong: MeshPhongMaterial,
  standard: MeshStandardMaterial,
  physical: MeshPhysicalMaterial,
  points: PointsMaterial,
};

const GBUFFER_LAYOUTS: Record<string, GBufferOptions> = {
  "no G-buffer": {},
  normal: { normal: true },
  "every buffer": {
    normal: true,
    selectiveEffect: true,
    emissive: true,
    shadow: true,
  },
};

// The depth modes a view can draw with: reversed by default, logarithmic
// where EXT_clip_control is missing, standard when both are turned off.
const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { logarithmicDepthBuffer: true },
  standard: {},
} satisfies Record<string, WebGLRendererParameters>;

// What a scene compiles of an enhanced material: the material, and its
// clone that a shadow caster draws into the shadow map (polygon.ts,
// model.ts), which turns on USE_SHADOWMAP_DEPTH.
const VARIANTS = {
  drawn: (material: Material) => material,
  "shadow depth": (material: Material) => createShadowDepthMaterial(material),
};

/** A renderer in `mode`, or null when the context cannot draw it. */
function createRenderer(
  mode: WebGLRendererParameters,
): { renderer: WebGLRenderer; errors: string[] } | null {
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: true,
  });
  if (!context) return null;
  if (mode.reversedDepthBuffer && !supportsReversedDepthBuffer(context)) {
    return null;
  }
  const renderer = new WebGLRenderer({ ...mode, canvas, context });
  renderer.setSize(4, 4, false);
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

/** The shader logs of drawing `material` once, empty when it links. */
function compile(
  { renderer, errors }: { renderer: WebGLRenderer; errors: string[] },
  material: Material,
): string {
  errors.length = 0;
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute([0, 0, -1, 1, 0, -1, 0, 1, -1], 3),
  );
  geometry.setAttribute(
    "normal",
    new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
  );
  const object =
    material instanceof PointsMaterial
      ? new Points(geometry, material)
      : new Mesh(geometry, material);
  // A draw makes three link the program and check its log.
  renderer.render(new Scene().add(object), new PerspectiveCamera());
  geometry.dispose();
  material.dispose();
  return errors.join("\n");
}

beforeAll(() => overrideMaterialsForMRT());

describe.each(Object.entries(DEPTH_MODES))("%s depth", (_, mode) => {
  // Created while collecting, so a mode the context cannot draw skips.
  const target = createRenderer(mode);
  afterAll(() => target?.renderer.dispose());

  describe.each(CASES)(
    "$enhancerName compiles",
    ({ createEnhancer, propsTests }) => {
      describe.each(Object.entries(MATERIALS))(
        "%s",
        (shaderName, MaterialClass) => {
          const declared = createEnhancer(
            new MaterialClass(),
          ).availableShaders.includes(shaderName as ShaderName);
          describe.runIf(declared).each(Object.entries(GBUFFER_LAYOUTS))(
            "%s",
            (_, layout) => {
              describe.each(Object.entries(VARIANTS))("%s", (_, variant) => {
                it.skipIf(!target).each(propsTests)("$name", ({ props }) => {
                  if (!target) return;
                  const material = new MaterialClass();
                  const enhancer = createEnhancer(material);
                  enhancer.mount(props);
                  material.defines = {
                    ...material.defines,
                    ...computeGBufferDefines(resolveGBufferOptions(layout)),
                  };
                  material.customProgramCacheKey = () =>
                    enhancer.programCacheKey();
                  material.onBeforeCompile = enhancer.transformShader;
                  expect(compile(target, variant(material))).toBe("");
                });
              });
            },
          );
        },
      );
    },
  );
});
