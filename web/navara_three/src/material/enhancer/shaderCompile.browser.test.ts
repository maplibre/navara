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
  ShaderMaterial,
  WebGLRenderer,
  type WebGLRendererParameters,
} from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type BatchedAttributeName,
  type BatchTextureSupport,
  initBatchedMaterial,
  updateBatchAttribute,
} from "../../batchTexture";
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
import { stampRenderDefines } from "../renderDefines";
import { createShadowDepthMaterial } from "../shadowDepthMaterial";

import { INSTANCED_SPRITE_SHADER_CASES } from "./instancedSprite/shaderCases";
import type { ShaderName } from "./MaterialEnhancer";
import { MODEL_BASE_SHADER_CASES } from "./model/modelBaseEnhancer/shaderCases";
import { MODEL_WATER_SHADER_CASES } from "./model/modelWaterEnhancer/shaderCases";
import { PNTS_SHADER_CASES } from "./model/pntsEnhancer/shaderCases";
import { POLYGON_BASE_SHADER_CASES } from "./polygon/polygonBaseEnhancer/shaderCases";
import { POLYGON_WATER_SHADER_CASES } from "./polygon/polygonWaterEnhancer/shaderCases";
import { POLYLINE_SHADER_CASES } from "./polyline/shaderCases";
import { SDF_TEXT_SHADER_CASES } from "./sdfText/shaderCases";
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
// - an undeclared identifier under USE_BATCH_LINE_WIDTH (polyline.vert.glsl):
//   only batched polyline cases fail, 54; under USE_BATCH_SHOW_OPACITY in the
//   shared batch_texture_vertex chunk: every batched case, 252, and no
//   other. Both on SwiftShader and on an Apple M2 Pro.
// - an undeclared identifier under NVR_GROUND_POLYLINE_NORMALS
//   (polyline.frag.glsl), USE_MSDF (sdfText.frag.glsl) or
//   USE_INSTANCE_BEARING (instancedSprite.vert.glsl): the two cases that set
//   it fail, 18 each, on SwiftShader and on an Apple M2 Pro.

const CASES = [
  POLYGON_BASE_SHADER_CASES,
  POLYGON_WATER_SHADER_CASES,
  MODEL_BASE_SHADER_CASES,
  MODEL_WATER_SHADER_CASES,
  PNTS_SHADER_CASES,
  SHADOW_MAP_DEPTH_SHADER_CASES,
  POLYLINE_SHADER_CASES,
  SDF_TEXT_SHADER_CASES,
  INSTANCED_SPRITE_SHADER_CASES,
] as ShaderCases[];

// The ShaderLib materials, and the plain ShaderMaterial whose whole shader
// an enhancer declaring "shader" supplies (polyline, SDF text, sprites).
const MATERIALS: Record<ShaderName, new () => Material> = {
  basic: MeshBasicMaterial,
  lambert: MeshLambertMaterial,
  phong: MeshPhongMaterial,
  standard: MeshStandardMaterial,
  physical: MeshPhysicalMaterial,
  points: PointsMaterial,
  shader: ShaderMaterial,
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
// model.ts), which turns on USE_SHADOWMAP_DEPTH. The meshes of a
// ShaderMaterial (polyline, SDF text, sprites) build no such clone.
const VARIANTS = {
  drawn: (material: Material) => material,
  "shadow depth": (material: Material) => createShadowDepthMaterial(material),
};

// A value of every attribute a batch texture takes, in the shapes an
// evaluation writes; a mesh's support keeps the ones it styles.
const BATCH_VALUES: [BatchedAttributeName, number | number[] | boolean][] = [
  ["color", [0.5, 0.5, 0.5]],
  ["show", true],
  ["opacity", 0.5],
  ["height", 1],
  ["extrudedHeight", 2],
  ["lineWidth", 3],
  ["lineBlur", 1],
  ["lineDash", 1],
  ["size", 2],
  ["rotation", 0.5],
  ["flatFacing", true],
  ["rotateWithCamera", true],
  ["spreadGlyphs", true],
  ["emissive", [0.2, 0.2, 0.2]],
  ["emissiveIntensity", 2],
  ["anchor", 1],
  ["offset", [1, 1]],
  ["outline", [1, 1, 1, 1, 4, 1]],
];

/**
 * Styles one feature with every attribute `support` takes, as an evaluation
 * does: the batch texture stamps its layout and each USE_BATCH_* define the
 * writes turn on, and wraps the program cache key, as on a mesh.
 */
function batchEveryAttribute(
  material: Material,
  support: BatchTextureSupport,
  omits: readonly BatchedAttributeName[] = [],
): void {
  initBatchedMaterial(material, { ...support, batchLength: 2 });
  for (const [name, value] of BATCH_VALUES) {
    if (!omits.includes(name)) updateBatchAttribute(material, 0, name, value);
  }
  // Otherwise the case would compile the unbatched program again.
  if (!material.userData.defines?.USE_BATCH_TEXTURE) {
    throw new Error("the batch texture stamped no defines");
  }
}

/** The props cases, then each again with a batch texture when the mesh has one. */
const casesOf = ({ propsTests, batchSupport }: ShaderCases) => [
  ...propsTests.map((test) => ({ ...test, batchSupport: undefined })),
  ...(batchSupport
    ? propsTests.map((test) => ({
        ...test,
        name: `${test.name}, batched`,
        batchSupport,
      }))
    : []),
];

const variantsOf = (shaderName: string) =>
  Object.entries(VARIANTS).filter(
    ([name]) => shaderName !== "shader" || name === "drawn",
  );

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

  describe.each(CASES)("$enhancerName compiles", (cases) => {
    const { createEnhancer } = cases;
    describe.each(Object.entries(MATERIALS))(
      "%s",
      (shaderName, MaterialClass) => {
        const declared = createEnhancer(
          new MaterialClass(),
        ).availableShaders.includes(shaderName as ShaderName);
        describe.runIf(declared).each(Object.entries(GBUFFER_LAYOUTS))(
          "%s",
          (_, layout) => {
            describe.each(variantsOf(shaderName))("%s", (_, variant) => {
              it.skipIf(!target).each(casesOf(cases))(
                "$name",
                ({ props, batchSupport, batchOmits }) => {
                  if (!target) return;
                  const material = new MaterialClass();
                  const enhancer = createEnhancer(material);
                  enhancer.mount(props);
                  stampRenderDefines(material, {
                    gbuffer: computeGBufferDefines(
                      resolveGBufferOptions(layout),
                    ),
                    sceneLit: true,
                  });
                  material.customProgramCacheKey = () =>
                    enhancer.programCacheKey();
                  material.onBeforeCompile = enhancer.transformShader;
                  if (batchSupport) {
                    batchEveryAttribute(material, batchSupport, batchOmits);
                  }
                  expect(compile(target, variant(material))).toBe("");
                },
              );
            });
          },
        );
      },
    );
  });
});
