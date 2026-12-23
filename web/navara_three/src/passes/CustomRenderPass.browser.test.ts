import type { Globe } from "@navaramap/core";
import {
  BoxGeometry,
  Color,
  FloatType,
  GLSL3,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshStandardMaterial,
  NearestFilter,
  PerspectiveCamera,
  PlaneGeometry,
  RawShaderMaterial,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  type Material,
  type Texture,
  type WebGLRendererParameters,
} from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  GBUFFER_PARS_FRAGMENT,
  resolveGBufferOptions,
  type GBufferOptions,
} from "../material/gbufferLayout";
import { overrideMaterialsForMRT } from "../material/overrideMaterialsForMRT";
import { setupSelectiveEffectUniforms } from "../material/selectiveEffectMaterialSetup";
import { DrapedMesh } from "../mesh/DrapedMesh";
import { RenderPassOrchestrator } from "../orchestrators/RenderPassOrchestrator";
import type { Scenes } from "../scene";
import {
  createWebGL2Context,
  supportsReversedDepthBuffer,
} from "../utils/depthBuffer";

import { CustomRenderPass } from "./CustomRenderPass";

// On a WebGL2 driver, CustomRenderPass routes each scene into the G-buffer
// as guide/RENDERING_PIPELINE.md §2 and §4 state: a mesh in the globe, mrt
// or draped scene writes every enabled attachment (packed at the index
// `textureIndex` names, for each of the 16 optional-buffer layouts and each
// depth mode); one in the opaque scene writes none of them, only the
// composer's input color and the combined depth; a pixel nothing covers
// keeps the cleared value. Over a mesh already drawn, a blended one
// replaces or keeps each attachment by that attachment's own alpha (the
// alpha-channel blending invariant).
//
// The normal is decoded here with the octahedral mapping of Cigolle et al.,
// "A Survey of Efficient Representations for Independent Unit Vectors"
// (JCGT 2014), not with the engine's packing chunk.
//
// Faults planted by hand (2026-12-15), each caught on SwiftShader and on an
// Apple M2 Pro (ANGLE Metal) by the same cases:
// - effect id location pointed at the emissive one: the 24 layouts with
//   both buffers, and the blended case;
// - a selective effect id written with A = 0: every layout with the
//   buffer (A reads 0), and the blended case;
// - NVR_BLENDED never stamped: the blended case (the low-roughness normal
//   blends with the one behind);
// - the draped scene skipped: every layout unlit (its color), and lit,
//   each with effect ids or emissive (the drape's normal and shadow are
//   those of the globe under it);
// - the opaque scene drawn into the G-buffer: the color-only layouts only;
//   with an optional buffer its materials declare no G-buffer output, and
//   the draw leaves the G-buffer as it was;
// - the opaque scene stamped and drawn as a G-buffer scene: 96 of 99;
// - GBUFFER_WRITE_NORMAL_KEEP written with A = 1: the blended case, in
//   each depth mode. It first passed under the logarithmic depth, where the
//   faint mesh wrote no log depth and was hidden; the color probe of that
//   case now fails when a blended mesh is not drawn;
// - the globe normal never copied: the 8 layouts with normals, lit and
//   unlit (the draped normal);
// - the shadow amount written as 0: the 8 layouts with the buffer, lit and
//   unlit, and the blended case;
// - a blended builtin writing its shadow with A = 0: the blended case.

const SIZE = 64;

/** A pixel, in the GL convention (origin at the bottom left). */
type Pixel = readonly [number, number];

// fov 90 and aspect 1: at distance d the view spans [-d, d] in x and y.
const TOP_LEFT: Pixel = [16, 48];
const TOP_RIGHT: Pixel = [40, 48];
const BOTTOM_LEFT: Pixel = [16, 16];
const BOTTOM_RIGHT: Pixel = [48, 16];
// Right of the globe plane, which ends at x = 0.75 d.
const UNCOVERED: Pixel = [62, 32];

const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { logarithmicDepthBuffer: true },
  standard: {},
} satisfies Record<string, WebGLRendererParameters>;

type DepthMode = keyof typeof DEPTH_MODES;

const OPTIONAL_BUFFERS = [
  "normal",
  "selectiveEffect",
  "emissive",
  "shadow",
] as const;

/** Every subset of the optional buffers, named by what it enables. */
const LAYOUTS: [string, GBufferOptions][] = Array.from(
  { length: 1 << OPTIONAL_BUFFERS.length },
  (_, bits) => {
    const options: GBufferOptions = {};
    for (const [i, name] of OPTIONAL_BUFFERS.entries()) {
      if (bits & (1 << i)) options[name] = true;
    }
    const enabled = OPTIONAL_BUFFERS.filter((name) => options[name]);
    return [enabled.join("+") || "color only", options];
  },
);

/** The view-space unit normal an octahedral-encoded pair stands for. */
function decodeOctahedral(x: number, y: number): Vector3 {
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const sign = (v: number) => (v >= 0 ? 1 : -1);
    const ox = (1 - Math.abs(y)) * sign(x);
    const oy = (1 - Math.abs(x)) * sign(y);
    return new Vector3(ox, oy, z).normalize();
  }
  return new Vector3(x, y, z).normalize();
}

/** A renderer in `mode`, or null when the context cannot draw it. */
function createRenderer(mode: WebGLRendererParameters): WebGLRenderer | null {
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: true,
  });
  if (!context) return null;
  if (mode.reversedDepthBuffer && !supportsReversedDepthBuffer(context)) {
    return null;
  }
  // As ThreeView sets it up: nothing is cleared behind the passes' backs.
  const renderer = new WebGLRenderer({
    ...mode,
    canvas,
    context,
    stencil: true,
  });
  renderer.autoClearColor = false;
  renderer.autoClearDepth = false;
  renderer.autoClearStencil = false;
  renderer.setSize(SIZE, SIZE, false);
  renderer.setClearColor(new Color(0, 0, 0), 0);
  return renderer;
}

/**
 * Reads a texture back as floats: texels are fetched one to one into an
 * RGBA32F target, so half-float, 8-bit and depth textures read alike.
 * `unpackRGBADepth` turns an RGBA-packed depth copy into its depth in R.
 */
class TextureReader {
  private readonly target = new WebGLRenderTarget(SIZE, SIZE, {
    type: FloatType,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: false,
  });
  private readonly material = new RawShaderMaterial({
    glslVersion: GLSL3,
    uniforms: { source: { value: null } },
    defines: {},
    vertexShader: /* glsl */ `
      in vec3 position;
      void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform highp sampler2D source;
      out vec4 result;
      #ifdef UNPACK_RGBA_DEPTH
        // three's unpackRGBAToDepth (packing.glsl.js, r187).
        const float UnpackDownscale = 255.0 / 256.0;
        const vec4 PackFactors = vec4(1.0, 256.0, 256.0 * 256.0, 256.0 * 256.0 * 256.0);
        const vec4 UnpackFactors4 = vec4(UnpackDownscale / PackFactors.rgb, 1.0 / PackFactors.a);
      #endif
      void main() {
        vec4 texel = texelFetch(source, ivec2(gl_FragCoord.xy), 0);
        #ifdef UNPACK_RGBA_DEPTH
          result = vec4(dot(texel, UnpackFactors4), 0.0, 0.0, 1.0);
        #else
          result = texel;
        #endif
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  private readonly scene = new Scene().add(
    new Mesh(new PlaneGeometry(2, 2), this.material),
  );
  private readonly camera = new PerspectiveCamera();

  constructor(private readonly renderer: WebGLRenderer) {
    // Built-in frustum culling would test the quad against this camera.
    this.scene.children[0].frustumCulled = false;
  }

  read(texture: Texture, unpackRGBADepth = false): Float32Array {
    this.material.uniforms.source.value = texture;
    const unpack = this.material.defines.UNPACK_RGBA_DEPTH !== undefined;
    if (unpack !== unpackRGBADepth) {
      if (unpackRGBADepth) this.material.defines.UNPACK_RGBA_DEPTH = 1;
      else delete this.material.defines.UNPACK_RGBA_DEPTH;
      this.material.needsUpdate = true;
    }
    const previous = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(this.scene, this.camera);
    const pixels = new Float32Array(SIZE * SIZE * 4);
    this.renderer.readRenderTargetPixels(this.target, 0, 0, SIZE, SIZE, pixels);
    this.renderer.setRenderTarget(previous);
    return pixels;
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
  }
}

function at(pixels: Float32Array, [x, y]: Pixel): number[] {
  const i = (y * SIZE + x) * 4;
  return Array.from(pixels.subarray(i, i + 4));
}

/** A plane of `size` centred at `center`, turned by `rx`, `ry` (radians). */
function plane(
  material: Material,
  center: [number, number, number],
  size: number,
  rx = 0,
  ry = 0,
): Mesh {
  const mesh = new Mesh(new PlaneGeometry(size, size), material);
  mesh.position.set(...center);
  mesh.rotation.set(rx, ry, 0);
  return mesh;
}

/** The view-space normal of a plane built by {@link plane} (camera at the origin, looking down -z). */
function planeNormal(mesh: Mesh): Vector3 {
  mesh.updateMatrixWorld();
  return new Vector3(0, 0, 1).transformDirection(mesh.matrixWorld);
}

type Selective = { mask: number; emissive: Color; emissiveIntensity: number };

/** A lambert material, selective when `selective` is given. */
function lambert(
  color: Color,
  selective?: Selective,
  transparent = false,
): MeshLambertMaterial {
  const material = new MeshLambertMaterial({
    color,
    transparent,
    opacity: transparent ? 0.5 : 1,
  });
  if (selective) {
    material.emissive = selective.emissive;
    material.emissiveIntensity = selective.emissiveIntensity;
    setupSelectiveEffectUniforms(material);
    material.userData.uEffectIdsMask.value = selective.mask;
  }
  return material;
}

/**
 * Multiplies `factor` into the shadow mask after the lights, as the
 * navara_three_csm light chunks do for each shadow they sample, so the
 * shadow buffer's R (1 - mask) reads a value without a shadow map.
 */
function shadowed<M extends Material>(material: M, factor: number): M {
  const previous = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <lights_fragment_end>",
      `#include <lights_fragment_end>
      #ifdef USE_GBUFFER_SHADOW
        nvr_shadowMask *= ${factor.toFixed(3)};
      #endif`,
    );
  };
  material.customProgramCacheKey = () => `shadowed ${factor}`;
  return material;
}

/**
 * What a builtin selective write stores as emissive: the diffuse color
 * times the intensity, plus three's `emissive` uniform, which three has
 * already multiplied by the intensity (GBUFFER_EFFECT_WRITE_BUILTIN).
 */
function builtinEmissive(color: Color, selective: Selective): number[] {
  const { emissive, emissiveIntensity: k } = selective;
  return [
    (color.r + emissive.r) * k,
    (color.g + emissive.g) * k,
    (color.b + emissive.b) * k,
  ];
}

function createScenes(): Scenes {
  return {
    light: new Group(),
    mrt: new Scene(),
    globe: new Scene(),
    draped: new Scene(),
    opaque: new Scene(),
    transparent: new Scene(),
    background: new Scene(),
    skyEnvMap: new Scene(),
  };
}

// The globe's defaults: the underground hidden, the globe opaque. The pass
// keeps the globe's depth for the draped and mrt scenes and blends nothing
// with the globe.
const GLOBE = { hideUnderground: true, transparent: false } as Globe;

/** A CustomRenderPass in a composer built as the view builds it. */
function createPass(
  renderer: WebGLRenderer,
  scenes: Scenes,
  layout: GBufferOptions,
  lit: boolean,
  globe: Globe = GLOBE,
  allowTransparent?: boolean,
) {
  // A draped mesh requires the globe normal by default, a copy of the normal
  // attachment (RENDERING_PIPELINE.md §3), so the view asks for it whenever
  // the layout has normals. Without them, the drape reads the 1x1 copy, as a
  // draped mesh whose descriptor requires nothing does.
  const orchestrator = new RenderPassOrchestrator(renderer, {});
  const camera = new PerspectiveCamera(90, 1, 1, 1000);
  const composer = orchestrator.effectComposer;
  const pass = new CustomRenderPass(
    scenes,
    camera,
    composer.inputBuffer,
    globe,
    {
      allowTransparent,
      buffers: resolveGBufferOptions({
        ...layout,
        globeNormal: layout.normal ?? false,
      }),
      lit,
      reversedDepth: renderer.capabilities.reversedDepthBuffer,
    },
  );
  orchestrator.addPass("mrt", pass);
  pass.renderToScreen = false;
  orchestrator.setSize(SIZE, SIZE);
  return {
    pass,
    render: () => pass.render(renderer, composer.inputBuffer, null),
    inputBuffer: () => composer.inputBuffer,
    dispose: () => orchestrator.dispose(),
  };
}

const TOLERANCE = 2e-3;

/**
 * What a case read differently from its expectation, collected so a failing
 * case reports every mismatch at once.
 */
class Mismatches {
  readonly list: string[] = [];

  close(actual: number[], expected: number[], what: string): void {
    if (actual.length !== expected.length) {
      this.list.push(
        `${what}: ${actual.length} values, expected ${expected.length}`,
      );
      return;
    }
    for (const [i, value] of expected.entries()) {
      if (!(Math.abs(actual[i] - value) < TOLERANCE)) {
        this.list.push(`${what}[${i}] = ${actual[i]}, expected ${value}`);
      }
    }
  }

  /** The octahedral pair in `texel` decodes to `expected`, within 0.01 rad. */
  normal(texel: number[], expected: Vector3, what: string): void {
    const decoded = decodeOctahedral(texel[0], texel[1]);
    if (!(decoded.angleTo(expected) < 0.01)) {
      this.list.push(
        `${what}: decoded ${decoded.toArray().join(", ")}, expected ${expected.toArray().join(", ")}`,
      );
    }
  }

  check(holds: boolean, what: string): void {
    if (!holds) this.list.push(what);
  }
}

/** The attachment at `index`, which the layout must have allocated. */
function attachment(
  target: WebGLRenderTarget,
  index: number | undefined,
): Texture {
  if (index === undefined) throw new Error("attachment not allocated");
  return target.textures[index];
}

/** Nearer to the camera in `mode`: a larger depth when reversed. */
function nearer(a: number, b: number, mode: DepthMode): boolean {
  return mode === "reversed" ? a > b : a < b;
}

beforeAll(() => overrideMaterialsForMRT());

describe.each(Object.entries(DEPTH_MODES))("%s depth", (modeName, mode) => {
  const depthMode = modeName as DepthMode;
  // Created while collecting, so a mode the context cannot draw skips.
  const renderer = createRenderer(mode);
  const reader = renderer && new TextureReader(renderer);
  afterAll(() => {
    reader?.dispose();
    renderer?.dispose();
  });

  describe.each([true, false])("lit %s", (lit) => {
    it.skipIf(!renderer).each(LAYOUTS)(
      "routes each scene into the G-buffer with %s",
      (_, layout) => {
        if (!renderer || !reader) return;
        const mismatches = new Mismatches();
        const scenes = createScenes();

        const globeColor = new Color(0.2, 0.4, 0.6);
        const globeSelective: Selective = {
          mask: 1,
          emissive: new Color(0.1, 0, 0),
          emissiveIntensity: 0.5,
        };
        const globe = plane(
          lambert(globeColor, globeSelective),
          [-2.5, 0, -20],
          35,
          0.3,
        );
        // Wide enough in y that its tilted edges stay off screen.
        globe.scale.y = 2;
        scenes.globe.add(globe);

        const mrtColor = new Color(0.7, 0.1, 0.3);
        const mrtSelective: Selective = {
          mask: 2,
          emissive: new Color(0, 0.25, 0),
          emissiveIntensity: 0.25,
        };
        // Half in shadow: the only mesh whose shadow amount is not 0.
        const mrtMaterial = shadowed(
          new MeshStandardMaterial({
            color: mrtColor,
            metalness: 0.3,
            roughness: 0.6,
            emissive: mrtSelective.emissive,
            emissiveIntensity: mrtSelective.emissiveIntensity,
          }),
          0.5,
        );
        setupSelectiveEffectUniforms(mrtMaterial);
        mrtMaterial.userData.uEffectIdsMask.value = mrtSelective.mask;
        const mrt = plane(mrtMaterial, [-5, 5, -10], 10, -0.2, 0.4);
        scenes.mrt.add(mrt);

        const opaqueColor = new Color(0.9, 0.8, 0.1);
        const opaque = plane(
          lambert(opaqueColor, {
            mask: 4,
            emissive: new Color(0, 0, 0.5),
            emissiveIntensity: 1,
          }),
          [-5, -5, -10],
          10,
          0.1,
          -0.3,
        );
        scenes.opaque.add(opaque);

        const drapedColor = new Color(0.3, 0.9, 0.5);
        const drapedSelective: Selective = {
          mask: 8,
          emissive: new Color(0.05, 0.05, 0.3),
          emissiveIntensity: 0.75,
        };
        const draped = new DrapedMesh(
          new BoxGeometry(8, 8, 20),
          lambert(drapedColor, drapedSelective),
        );
        draped.position.set(10, -10, -20);
        scenes.draped.add(draped);

        const { pass, render, inputBuffer, dispose } = createPass(
          renderer,
          scenes,
          layout,
          lit,
        );
        render();

        const target = pass.gbufferRenderTarget;
        const index = pass.textureIndex;
        const unlitFlag = lit ? 0 : 1;

        // Color: unlit, a mesh outputs its diffuse color as is.
        const color = reader.read(target.textures[0]);
        if (!lit) {
          mismatches.close(
            at(color, TOP_LEFT).slice(0, 3),
            mrtColor.toArray(),
            "color, mrt",
          );
          mismatches.close(
            at(color, TOP_RIGHT).slice(0, 3),
            globeColor.toArray(),
            "color, globe",
          );
          // The opaque scene is drawn into the composer's input, not here.
          mismatches.close(
            at(color, BOTTOM_LEFT).slice(0, 3),
            globeColor.toArray(),
            "color, behind opaque",
          );
          mismatches.close(
            at(color, BOTTOM_RIGHT).slice(0, 3),
            drapedColor.toArray(),
            "color, draped",
          );
        }
        mismatches.close(
          at(color, UNCOVERED),
          [0, 0, 0, 0],
          "color, uncovered",
        );

        if (layout.normal) {
          const normal = reader.read(attachment(target, index.normal));
          // B = F0 (metalness as is), A = roughness; lambert writes 0 and 1.
          mismatches.close(
            at(normal, TOP_LEFT).slice(2),
            [0.3, 0.6],
            "normal BA, mrt",
          );
          mismatches.normal(
            at(normal, TOP_LEFT),
            planeNormal(mrt),
            "normal, mrt",
          );
          mismatches.close(
            at(normal, TOP_RIGHT).slice(2),
            [0, 1],
            "normal BA, globe",
          );
          mismatches.normal(
            at(normal, TOP_RIGHT),
            planeNormal(globe),
            "normal, globe",
          );
          mismatches.normal(
            at(normal, BOTTOM_LEFT),
            planeNormal(globe),
            "normal, behind opaque",
          );
          // A draped mesh is shaded with the globe's normal under it.
          mismatches.normal(
            at(normal, BOTTOM_RIGHT),
            planeNormal(globe),
            "normal, draped",
          );
          mismatches.close(
            at(normal, BOTTOM_RIGHT).slice(2),
            [0, 1],
            "normal BA, draped",
          );
          mismatches.close(
            at(normal, UNCOVERED),
            [0, 0, 0, 0],
            "normal, uncovered",
          );
        } else {
          mismatches.check(index.normal === undefined, "normal allocated");
        }

        if (layout.selectiveEffect) {
          const ids = reader.read(attachment(target, index.effectIds));
          mismatches.close(at(ids, TOP_LEFT), [2, 0, 0, 1], "effect ids, mrt");
          mismatches.close(
            at(ids, TOP_RIGHT),
            [1, 0, 0, 1],
            "effect ids, globe",
          );
          mismatches.close(
            at(ids, BOTTOM_LEFT),
            [1, 0, 0, 1],
            "effect ids, behind opaque",
          );
          mismatches.close(
            at(ids, BOTTOM_RIGHT),
            [8, 0, 0, 1],
            "effect ids, draped",
          );
          mismatches.close(
            at(ids, UNCOVERED),
            [0, 0, 0, 0],
            "effect ids, uncovered",
          );
        } else {
          mismatches.check(
            index.effectIds === undefined,
            "effectIds allocated",
          );
        }

        if (layout.emissive) {
          const emissive = reader.read(attachment(target, index.emissive));
          mismatches.close(
            at(emissive, TOP_LEFT),
            [...builtinEmissive(mrtColor, mrtSelective), 1],
            "emissive, mrt",
          );
          mismatches.close(
            at(emissive, TOP_RIGHT),
            [...builtinEmissive(globeColor, globeSelective), 1],
            "emissive, globe",
          );
          mismatches.close(
            at(emissive, BOTTOM_LEFT),
            [...builtinEmissive(globeColor, globeSelective), 1],
            "emissive, behind opaque",
          );
          mismatches.close(
            at(emissive, BOTTOM_RIGHT),
            [...builtinEmissive(drapedColor, drapedSelective), 1],
            "emissive, draped",
          );
          mismatches.close(
            at(emissive, UNCOVERED),
            [0, 0, 0, 0],
            "emissive, uncovered",
          );
        } else {
          mismatches.check(index.emissive === undefined, "emissive allocated");
        }

        if (layout.shadow) {
          const shadow = reader.read(attachment(target, index.shadow));
          // R is the shadow amount, G the albedo-output flag.
          mismatches.close(
            at(shadow, TOP_LEFT),
            [0.5, unlitFlag, 0, 1],
            "shadow, mrt",
          );
          for (const [pixel, what] of [
            [TOP_RIGHT, "globe"],
            [BOTTOM_LEFT, "behind opaque"],
            [BOTTOM_RIGHT, "draped"],
          ] as const) {
            mismatches.close(
              at(shadow, pixel),
              [0, unlitFlag, 0, 1],
              `shadow, ${what}`,
            );
          }
          mismatches.close(
            at(shadow, UNCOVERED),
            [0, 0, 0, 0],
            "shadow, uncovered",
          );
        } else {
          mismatches.check(index.shadow === undefined, "shadow allocated");
        }

        // The composer's input: the G-buffer color, then the opaque scene over it.
        const input = reader.read(inputBuffer().texture);
        if (!lit) {
          mismatches.close(
            at(input, TOP_LEFT).slice(0, 3),
            mrtColor.toArray(),
            "input color, mrt",
          );
          mismatches.close(
            at(input, BOTTOM_LEFT).slice(0, 3),
            opaqueColor.toArray(),
            "input color, opaque",
          );
        }

        // Depth: the G-buffer's holds the globe behind the opaque mesh, the
        // combined copy the opaque mesh in front of it.
        if (!target.depthTexture) throw new Error("no G-buffer depth");
        const gbufferDepth = reader.read(target.depthTexture);
        const allDepth = reader.read(
          pass.allDepthCopyPass.texture,
          depthMode !== "reversed",
        );
        const globeDepth = at(gbufferDepth, BOTTOM_LEFT)[0];
        const combinedDepth = at(allDepth, BOTTOM_LEFT)[0];
        mismatches.check(
          nearer(combinedDepth, globeDepth, depthMode),
          `combined depth ${combinedDepth} not nearer than the G-buffer's ${globeDepth}`,
        );
        // At the mrt mesh both hold it.
        mismatches.close(
          [at(allDepth, TOP_LEFT)[0]],
          [at(gbufferDepth, TOP_LEFT)[0]],
          "combined depth at the mrt mesh",
        );

        dispose();
        expect(mismatches.list.join("\n")).toBe("");
      },
    );
  });

  it.skipIf(!renderer)(
    "replaces or keeps each attachment of a blended mesh by that attachment's alpha",
    () => {
      if (!renderer || !reader) return;
      const mismatches = new Mismatches();
      const scenes = createScenes();

      // Behind everything: an opaque selective surface with a known value
      // in every attachment, its roughness below 1.
      const backColor = new Color(0.5, 0.5, 0.5);
      const backSelective: Selective = {
        mask: 1,
        emissive: new Color(0.2, 0, 0),
        emissiveIntensity: 0.5,
      };
      const backMaterial = shadowed(
        new MeshStandardMaterial({
          color: backColor,
          metalness: 0.5,
          roughness: 0.4,
          emissive: backSelective.emissive,
          emissiveIntensity: backSelective.emissiveIntensity,
        }),
        0.25,
      );
      setupSelectiveEffectUniforms(backMaterial);
      backMaterial.userData.uEffectIdsMask.value = backSelective.mask;
      const back = plane(backMaterial, [0, 0, -20], 60, 0.3);
      scenes.mrt.add(back);
      const backTexel = {
        normal: [0.5, 0.4],
        ids: [1, 0, 0, 1],
        shadow: [0.75, 1, 0, 1],
      };
      // What a builtin in front writes to the shadow buffer, blended or
      // not: nothing in shadow, albedo output (A = 1, so it replaces).
      const frontShadow = [0, 1, 0, 1];

      // In front, one blended mesh per quadrant.
      const frontSelective: Selective = {
        mask: 2,
        emissive: new Color(0, 0.3, 0),
        emissiveIntensity: 1,
      };
      const frontColor = new Color(0.1, 0.2, 0.9);
      const selectiveFront = plane(
        lambert(frontColor, frontSelective, true),
        [-5, 5, -10],
        10,
        -0.3,
        0.3,
      );
      const plainFront = plane(
        lambert(frontColor, undefined, true),
        [5, 5, -10],
        10,
        -0.3,
        0.3,
      );
      const smoothFront = plane(
        new MeshStandardMaterial({
          color: frontColor,
          roughness: 0.1,
          transparent: true,
          opacity: 0.5,
        }),
        [-5, -5, -10],
        10,
        -0.3,
        0.3,
      );
      // A fragment too faint to stand for a surface: keeps the normal,
      // effect ids and shadow behind it.
      const faintFront = plane(
        new ShaderMaterial({
          transparent: true,
          // The log depth chunks, as every other mesh writes that depth
          // when the view uses it.
          vertexShader: /* glsl */ `
            #include <common>
            #include <logdepthbuf_pars_vertex>
            void main() {
              gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
              #include <logdepthbuf_vertex>
            }
          `,
          fragmentShader: /* glsl */ `
            ${GBUFFER_PARS_FRAGMENT}
            #include <logdepthbuf_pars_fragment>
            void main() {
              #include <logdepthbuf_fragment>
              gl_FragColor = vec4(1.0, 0.0, 0.0, 0.25);
              #ifndef USE_SHADOWMAP_DEPTH
                GBUFFER_WRITE_NORMAL_KEEP
                GBUFFER_WRITE_EFFECT_ZERO
                GBUFFER_WRITE_SHADOW_ZERO
              #endif
            }
          `,
        }),
        [5, -5, -10],
        10,
        -0.3,
        0.3,
      );
      scenes.mrt.add(selectiveFront, plainFront, smoothFront, faintFront);

      const { pass, render, dispose } = createPass(
        renderer,
        scenes,
        { normal: true, selectiveEffect: true, emissive: true, shadow: true },
        false,
      );
      render();
      const target = pass.gbufferRenderTarget;
      const index = pass.textureIndex;
      // Each blended mesh was drawn: its color is mixed in (unlit, so the
      // back reads its diffuse gray).
      const color = reader.read(target.textures[0]);
      for (const pixel of [TOP_LEFT, TOP_RIGHT, BOTTOM_LEFT, BOTTOM_RIGHT]) {
        mismatches.check(
          Math.abs(at(color, pixel)[0] - backColor.r) > 0.05,
          `no blended mesh drawn at ${pixel.join(", ")}`,
        );
      }
      const normal = reader.read(attachment(target, index.normal));
      const ids = reader.read(attachment(target, index.effectIds));
      const emissive = reader.read(attachment(target, index.emissive));
      const shadow = reader.read(attachment(target, index.shadow));
      const backEmissive = [...builtinEmissive(backColor, backSelective), 1];
      const frontNormal = planeNormal(selectiveFront);

      // Selective: every attachment replaced; the normal's A is forced to 1.
      mismatches.normal(at(normal, TOP_LEFT), frontNormal, "normal, selective");
      mismatches.close(
        at(normal, TOP_LEFT).slice(2),
        [0, 1],
        "normal BA, selective",
      );
      mismatches.close(
        at(ids, TOP_LEFT),
        [2, 0, 0, 1],
        "effect ids, selective",
      );
      mismatches.close(
        at(emissive, TOP_LEFT),
        [...builtinEmissive(frontColor, frontSelective), 1],
        "emissive, selective",
      );
      mismatches.close(at(shadow, TOP_LEFT), frontShadow, "shadow, selective");

      // Not selective: effect ids and emissive kept, the normal and shadow replaced.
      mismatches.normal(
        at(normal, TOP_RIGHT),
        frontNormal,
        "normal, not selective",
      );
      mismatches.close(
        at(ids, TOP_RIGHT),
        backTexel.ids,
        "effect ids, not selective",
      );
      mismatches.close(
        at(emissive, TOP_RIGHT),
        backEmissive,
        "emissive, not selective",
      );
      // A builtin writes its shadow amount whether selective or not.
      mismatches.close(
        at(shadow, TOP_RIGHT),
        frontShadow,
        "shadow, not selective",
      );

      // Roughness 0.1, blended: NVR_BLENDED writes A = 1, so nothing of the
      // normal behind leaks through.
      mismatches.normal(
        at(normal, BOTTOM_LEFT),
        frontNormal,
        "normal, low roughness",
      );
      mismatches.close(
        at(normal, BOTTOM_LEFT).slice(2),
        [0, 1],
        "normal BA, low roughness",
      );

      // Too faint: everything behind kept.
      mismatches.normal(
        at(normal, BOTTOM_RIGHT),
        planeNormal(back),
        "normal, kept",
      );
      mismatches.close(
        at(normal, BOTTOM_RIGHT).slice(2),
        backTexel.normal,
        "normal BA, kept",
      );
      mismatches.close(
        at(ids, BOTTOM_RIGHT),
        backTexel.ids,
        "effect ids, kept",
      );
      mismatches.close(
        at(emissive, BOTTOM_RIGHT),
        backEmissive,
        "emissive, kept",
      );
      mismatches.close(
        at(shadow, BOTTOM_RIGHT),
        backTexel.shadow,
        "shadow, kept",
      );

      dispose();
      expect(mismatches.list.join("\n")).toBe("");
    },
  );
});

// The globe's settings choose how the pass draws the MRT scene over it
// (CustomRenderPass.ts, `clearDepth` and `shouldBlend`): a mesh under the
// surface stays hidden by default, shows over the globe once the underground
// is shown or when picking a transparent globe, and shows through a
// transparent globe blended with it. Faults planted by hand (2026-12-16),
// each failing only its own case in every depth mode, on SwiftShader and on
// an Apple M2 Pro: `hideUnderground` ignored, never blending, and picking
// that keeps the underground hidden.
describe.each(Object.entries(DEPTH_MODES))(
  "%s depth, globe settings",
  (_, mode) => {
    const renderer = createRenderer(mode);
    const reader = renderer && new TextureReader(renderer);
    afterAll(() => {
      reader?.dispose();
      renderer?.dispose();
    });

    const globeColor = new Color(0.2, 0.4, 0.6);
    const undergroundColor = new Color(0.8, 0.2, 0.1);
    const blend = globeColor
      .clone()
      .multiplyScalar(0.5)
      .add(undergroundColor.clone().multiplyScalar(0.5));

    it.skipIf(!renderer).each([
      ["the defaults", GLOBE, undefined, globeColor],
      [
        "the underground shown",
        { hideUnderground: false, transparent: false } as Globe,
        undefined,
        undergroundColor,
      ],
      [
        "a transparent globe",
        { hideUnderground: true, transparent: true } as Globe,
        undefined,
        blend,
      ],
      [
        "a transparent globe while picking",
        { hideUnderground: true, transparent: true } as Globe,
        false,
        undergroundColor,
      ],
    ] as const)(
      "draws a mesh under the surface as %s say",
      (_, globe, allowTransparent, expected) => {
        if (!renderer || !reader) return;
        const scenes = createScenes();
        // The globe's surface across the frame, and a mesh 10 units under it.
        scenes.globe.add(
          plane(
            lambert(globeColor, undefined, globe.transparent),
            [0, 0, -10],
            40,
          ),
        );
        scenes.mrt.add(plane(lambert(undergroundColor), [0, 0, -20], 60));
        const { pass, render, dispose } = createPass(
          renderer,
          scenes,
          {},
          false,
          globe,
          allowTransparent,
        );
        render();
        const color = reader.read(pass.gbufferRenderTarget.textures[0]);
        const mismatches = new Mismatches();
        mismatches.close(
          at(color, [SIZE / 2, SIZE / 2]).slice(0, 3),
          expected.toArray(),
          "color at the center",
        );
        dispose();
        expect(mismatches.list).toEqual([]);
      },
    );
  },
);

// The background (a sky) lies behind the globe and what the mrt scene
// blends, and writes the color alone. A shader without G-buffer outputs
// that is drawn with their attachments enabled is a WebGL error. Faults
// planted by hand (2026-12-23) that fail cases here: all attachments left
// enabled, only the color one enabled afterwards, and the background drawn
// before the color is cleared for blending, after the depth is cleared for
// the underground, or after the mrt scene.
describe.each(Object.entries(DEPTH_MODES))(
  "%s depth, background",
  (_, mode) => {
    const renderer = createRenderer(mode);
    const reader = renderer && new TextureReader(renderer);
    afterAll(() => {
      reader?.dispose();
      renderer?.dispose();
    });

    const skyColor = new Color(0.1, 0.3, 0.9);
    const globeColor = new Color(0.2, 0.4, 0.6);
    const meshColor = new Color(0.8, 0.2, 0.1);
    const over = (back: Color) =>
      meshColor
        .clone()
        .multiplyScalar(0.5)
        .add(back.clone().multiplyScalar(0.5))
        .toArray();

    const GLOBES: [string, Globe][] = [
      ["the globe's defaults", GLOBE],
      [
        "the underground shown",
        { hideUnderground: false, transparent: false } as Globe,
      ],
      [
        "a transparent globe",
        { hideUnderground: true, transparent: true } as Globe,
      ],
    ];

    it
      .skipIf(!renderer)
      .each(
        GLOBES.flatMap(([globeName, globe]) =>
          LAYOUTS.map(
            ([layoutName, layout]) =>
              [globeName, layoutName, globe, layout] as const,
          ),
        ),
      )("draws it behind the rest with %s and %s", (_, __, globe, layout) => {
      if (!renderer || !reader) return;
      const scenes = createScenes();
      const sky = new MeshBasicMaterial({ color: skyColor, depthWrite: false });
      scenes.background.add(plane(sky, [0, 0, -500], 2000));
      // The globe covers the right half, the blended mesh the upper one.
      scenes.globe.add(plane(lambert(globeColor), [50, 0, -50], 100));
      const mesh = plane(lambert(meshColor, undefined, true), [0, 10, -10], 20);
      mesh.scale.x = 2;
      scenes.mrt.add(mesh);
      const { pass, render, dispose } = createPass(
        renderer,
        scenes,
        layout,
        false,
        globe,
      );
      render();

      const mismatches = new Mismatches();
      const { textures } = pass.gbufferRenderTarget;
      const color = reader.read(textures[0]);
      const rgb = (pixel: Pixel) => at(color, pixel).slice(0, 3);
      mismatches.close(rgb(BOTTOM_LEFT), skyColor.toArray(), "the sky");
      mismatches.close(rgb(BOTTOM_RIGHT), globeColor.toArray(), "the globe");
      mismatches.close(rgb(TOP_LEFT), over(skyColor), "the mesh over the sky");
      mismatches.close(
        rgb(TOP_RIGHT),
        over(globeColor),
        "the mesh over the globe",
      );
      for (const [i, texture] of textures.entries()) {
        if (i === 0) continue;
        const pixels = reader.read(texture);
        mismatches.close(
          at(pixels, BOTTOM_LEFT),
          [0, 0, 0, 0],
          `attachment ${i} under the sky`,
        );
      }
      // Drawn after the background, so its outputs must be enabled again.
      if (layout.normal) {
        const normal = reader.read(
          attachment(pass.gbufferRenderTarget, pass.textureIndex.normal),
        );
        mismatches.close(
          at(normal, TOP_LEFT).slice(2),
          [0, 1],
          "normal BA, the mesh",
        );
      }
      const error = renderer.getContext().getError();
      mismatches.check(error === 0, `WebGL error 0x${error.toString(16)}`);
      dispose();
      expect(mismatches.list).toEqual([]);
    });
  },
);
