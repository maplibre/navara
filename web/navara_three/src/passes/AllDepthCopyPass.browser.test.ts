import DepthConventionChunk from "@shaders/glsl/chunks/depth_convention.glsl?raw";
import {
  AlwaysDepth,
  BasicDepthPacking,
  DataTexture,
  DepthStencilFormat,
  DepthTexture,
  FloatType,
  Mesh,
  NearestFilter,
  OrthographicCamera,
  PlaneGeometry,
  RedFormat,
  Scene,
  ShaderMaterial,
  UnsignedInt248Type,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { afterEach, describe, expect, it } from "vitest";

import {
  createWebGL2Context,
  supportsReversedDepthBuffer,
} from "../utils/depthBuffer";

import { AllDepthCopyPass } from "./AllDepthCopyPass";

// On a real GPU: a surface drawn into the G-buffer depth, copied by
// AllDepthCopyPass, read back with nvr_readDepthCopy and written again with
// nvr_depthTowardCamera (what polyline.frag.glsl and the flood mesh do to
// draw at the ground) passes the depth test against that same surface, and
// the cleared far plane reads as far while no surface does, except, without
// a reversed depth, one within the margin of 2^-23 below 1 that
// nvr_isFarDepth documents. As a control, the copy pushed away from the
// camera instead is hidden everywhere, so the depth test did run.
//
// Faults planted by hand (2026-12-15) in the chunk text and the copy target;
// caught on SwiftShader / on an Apple M2 Pro (ANGLE Metal):
// - no nudge in nvr_depthTowardCamera: standard caught on both (1009 / 2
//   surfaces hidden); reversed passes, as its float copy is exact;
// - nudge 100 times smaller: standard caught on SwiftShader only;
// - far margin of 2^-20 (standard), or 1e-7 (reversed): caught on both;
// - copy target in half float: caught on both for reversed, on SwiftShader
//   only for standard;
// - no far margin (standard): not caught: both read a cleared 1.0 back as
//   1.0, so no desktop driver here shows why the margin is needed.
// - the probe drawn without a depth test: caught by the control on both.

const WIDTH = 256;
const HEIGHT = 16;
const CLEARED = -1;

/** Depths to draw, one per pixel; CLEARED leaves the pixel cleared. */
function sampleDepths(reversed: boolean): Float32Array {
  const depths = new Float32Array(WIDTH * HEIGHT);
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  for (let i = 0; i < depths.length; i++) {
    const kind = i % 8;
    if (kind === 0) {
      depths[i] = CLEARED;
    } else if (kind === 1) {
      depths[i] = random();
    } else if (kind === 2) {
      // Next to the far plane: 1 - k·2^-22 (standard), k·2^-40 (reversed,
      // where depth falls like near / distance).
      const k = 1 + (i % 97);
      depths[i] = reversed ? k * 2 ** -40 : 1 - k * 2 ** -22;
    } else if (kind === 3) {
      // Next to the near plane.
      depths[i] = reversed
        ? 1 - (1 + (i % 97)) * 2 ** -22
        : (1 + (i % 97)) * 2 ** -22;
    } else {
      // Spread over many octaves, as distant surfaces are.
      const d = 10 ** (-random() * 7);
      depths[i] = reversed ? d : 1 - d;
    }
  }
  return depths;
}

const fullscreenVertex = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

function fullscreen(material: ShaderMaterial): Scene {
  const scene = new Scene();
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  scene.add(mesh);
  return scene;
}

/** The driver drawing the test, for failure messages. */
function gpuName(renderer: WebGLRenderer): string {
  const gl = renderer.getContext();
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  return String(
    gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
  );
}

const renderers: WebGLRenderer[] = [];
afterEach(() => {
  for (const r of renderers.splice(0)) r.dispose();
});

function createRenderer(reversed: boolean): WebGLRenderer | null {
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: true,
  });
  if (!context) return null;
  if (reversed && !supportsReversedDepthBuffer(context)) return null;
  const renderer = new WebGLRenderer({
    canvas,
    context,
    reversedDepthBuffer: reversed,
    stencil: true,
  });
  renderer.autoClear = false;
  renderers.push(renderer);
  return renderer;
}

describe.each([
  { name: "reversed depth (R32F copy)", reversed: true },
  { name: "standard depth (RGBA8 packed copy)", reversed: false },
])("AllDepthCopyPass round trip, $name", ({ reversed }) => {
  // Decided while collecting, so a mode the context cannot draw skips.
  const renderable = !!createRenderer(reversed);
  it.skipIf(!renderable)(
    "draws a surface at its copied depth and tells the far plane apart",
    () => {
      const renderer = createRenderer(reversed);
      if (!renderer) throw new Error("WebGL2 or EXT_clip_control unavailable");
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

      const depths = sampleDepths(reversed);
      const depthData = new DataTexture(
        depths,
        WIDTH,
        HEIGHT,
        RedFormat,
        FloatType,
      );
      depthData.minFilter = depthData.magFilter = NearestFilter;
      depthData.needsUpdate = true;

      // The G-buffer's target, as CustomRenderPass makes it.
      const gbuffer = new WebGLRenderTarget(WIDTH, HEIGHT, {
        stencilBuffer: true,
      });
      gbuffer.depthTexture = new DepthTexture(
        WIDTH,
        HEIGHT,
        reversed ? FloatType : UnsignedInt248Type,
      );
      gbuffer.depthTexture.format = DepthStencilFormat;

      // 1. Draw each sampled depth.
      const writeDepth = new ShaderMaterial({
        uniforms: { uDepths: { value: depthData } },
        vertexShader: fullscreenVertex,
        fragmentShader: /* glsl */ `
        uniform highp sampler2D uDepths;
        void main() {
          float d = texelFetch(uDepths, ivec2(gl_FragCoord.xy), 0).r;
          if (d < 0.0) discard;
          gl_FragDepth = d;
          gl_FragColor = vec4(0.0);
        }
      `,
        depthFunc: AlwaysDepth,
      });
      renderer.setRenderTarget(gbuffer);
      renderer.clear(true, true, true);
      renderer.render(fullscreen(writeDepth), camera);

      // 2. Copy it, as the MRT pass does.
      const copyPass = new AllDepthCopyPass(undefined, reversed);
      copyPass.setSize(WIDTH, HEIGHT);
      copyPass.setDepthTexture(gbuffer.depthTexture, BasicDepthPacking);
      copyPass.copyDepth(false);
      copyPass.render(renderer, null, null);

      // 3. Read the copy, nudge it toward the camera and depth-test it against
      // the surface it came from. R = drawn, G = read as far.
      const probe = (towardCamera: boolean): Uint8Array => {
        const material = new ShaderMaterial({
          uniforms: { uCopy: { value: copyPass.texture } },
          defines: towardCamera ? {} : { PUSH_AWAY: 1 },
          vertexShader: fullscreenVertex,
          fragmentShader: /* glsl */ `
          #include <packing>
          ${DepthConventionChunk}
          uniform highp sampler2D uCopy;
          void main() {
            vec2 uv = gl_FragCoord.xy / vec2(textureSize(uCopy, 0));
            float copied = nvr_readDepthCopy(uCopy, uv);
          #ifdef PUSH_AWAY
            #ifdef USE_REVERSED_DEPTH_BUFFER
            gl_FragDepth = copied * (1.0 - 1e-3);
            #else
            gl_FragDepth = min(copied + 1e-3, 1.0);
            #endif
          #else
            gl_FragDepth = nvr_depthTowardCamera(copied);
          #endif
            gl_FragColor = vec4(1.0, nvr_isFarDepth(copied) ? 1.0 : 0.0, 0.0, 1.0);
          }
        `,
          depthWrite: false,
        });
        renderer.setRenderTarget(gbuffer);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, false, false);
        renderer.render(fullscreen(material), camera);
        material.dispose();
        const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
        renderer.readRenderTargetPixels(gbuffer, 0, 0, WIDTH, HEIGHT, pixels);
        return pixels;
      };
      const pixels = probe(true);
      const control = probe(false);

      const hidden: number[] = [];
      const farSurfaces: number[] = [];
      const clearedNotFar: number[] = [];
      let surfaces = 0;
      let controlDrawn = 0;
      for (let i = 0; i < depths.length; i++) {
        const drawn = pixels[i * 4] === 255;
        if (depths[i] !== CLEARED) {
          surfaces++;
          if (control[i * 4] === 255) controlDrawn++;
        }
        const far = pixels[i * 4 + 1] === 255;
        if (depths[i] === CLEARED) {
          if (!far) clearedNotFar.push(i);
        } else {
          if (!drawn) hidden.push(depths[i]);
          const inFarMargin = !reversed && depths[i] >= 1 - 2 ** -23;
          if (far && !inFarMargin) farSurfaces.push(depths[i]);
        }
      }
      const on = ` (${gpuName(renderer)})`;
      expect(surfaces).toBe((depths.length * 7) / 8);
      expect(controlDrawn, `surfaces drawn behind their copy${on}`).toBe(0);
      expect(clearedNotFar, `cleared pixels not read as far${on}`).toEqual([]);
      expect(farSurfaces, `surfaces read as far${on}`).toEqual([]);
      expect(
        hidden.slice(0, 10),
        `${hidden.length} surfaces hidden by their own copy${on}`,
      ).toEqual([]);

      copyPass.dispose();
      gbuffer.dispose();
      depthData.dispose();
      writeDepth.dispose();
    },
  );
});
