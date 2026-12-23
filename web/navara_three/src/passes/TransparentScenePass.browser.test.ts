import { CopyMaterial, Pass, ShaderPass } from "postprocessing";
import {
  Color,
  FloatType,
  GLSL3,
  Group,
  Mesh,
  MeshBasicMaterial,
  NearestFilter,
  PerspectiveCamera,
  PlaneGeometry,
  RawShaderMaterial,
  Scene,
  WebGLRenderer,
  WebGLRenderTarget,
  type Texture,
  type WebGLRendererParameters,
} from "three";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveGBufferOptions } from "../material/gbufferLayout";
import { overrideMaterialsForMRT } from "../material/overrideMaterialsForMRT";
import { RenderPassOrchestrator } from "../orchestrators/RenderPassOrchestrator";
import type { Scenes } from "../scene";
import {
  createWebGL2Context,
  supportsReversedDepthBuffer,
} from "../utils/depthBuffer";

import { CustomRenderPass } from "./CustomRenderPass";
import { TransparentScenePass } from "./TransparentScenePass";

// The transparent scene is depth-tested against the depth the `mrt` pass
// left (globe, MRT and opaque scenes), also when an effect between the two
// swapped the composer's buffers, so the pass draws into the buffer that
// did not receive that depth.

const SIZE = 32;

const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { logarithmicDepthBuffer: true },
  standard: {},
} satisfies Record<string, WebGLRendererParameters>;

// fov 90 and aspect 1: at distance d the view spans [-d, d] in x and y.
const LEFT: readonly [number, number] = [8, 16];
const RIGHT: readonly [number, number] = [24, 16];

const WALL = new Color(0, 0, 1);
const NEAR_QUAD = new Color(1, 0, 0);
const FAR_QUAD = new Color(0, 1, 0);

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

/** Reads a color texture back as floats, texel for texel. */
function readTexture(renderer: WebGLRenderer, texture: Texture): Float32Array {
  const target = new WebGLRenderTarget(SIZE, SIZE, {
    type: FloatType,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: false,
  });
  const material = new RawShaderMaterial({
    glslVersion: GLSL3,
    uniforms: { source: { value: texture } },
    vertexShader: /* glsl */ `
      in vec3 position;
      void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform highp sampler2D source;
      out vec4 result;
      void main() { result = texelFetch(source, ivec2(gl_FragCoord.xy), 0); }
    `,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  renderer.setRenderTarget(target);
  renderer.render(new Scene().add(quad), new PerspectiveCamera());
  const pixels = new Float32Array(SIZE * SIZE * 4);
  renderer.readRenderTargetPixels(target, 0, 0, SIZE, SIZE, pixels);
  renderer.setRenderTarget(null);
  target.dispose();
  material.dispose();
  return pixels;
}

function rgbAt(pixels: Float32Array, [x, y]: readonly [number, number]) {
  const i = (y * SIZE + x) * 4;
  return Array.from(pixels.subarray(i, i + 3)).map((v) => Math.round(v));
}

function quad(color: Color, x: number, z: number, size: number): Mesh {
  const mesh = new Mesh(
    new PlaneGeometry(size, size),
    new MeshBasicMaterial({
      color,
      transparent: true,
      depthWrite: false,
    }),
  );
  mesh.position.set(x, 0, z);
  return mesh;
}

/** Records the buffer the composer hands it: the frame so far. */
class FrameProbe extends Pass {
  frame: WebGLRenderTarget | null = null;

  constructor() {
    super("FrameProbe");
    this.needsSwap = false;
  }

  render(_renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    this.frame = inputBuffer;
  }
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

/**
 * The view's pipeline cut down to `mrt`, one pass that swaps the buffers
 * (as every EffectPass does), the transparent pass and a probe.
 */
function createPipeline(
  renderer: WebGLRenderer,
  swap: boolean,
  multisampling = 0,
) {
  const scenes = createScenes();
  const camera = new PerspectiveCamera(90, 1, 1, 1000);
  const orchestrator = new RenderPassOrchestrator(renderer, { multisampling });
  const composer = orchestrator.effectComposer;
  const mrt = new CustomRenderPass(
    scenes,
    camera,
    composer.inputBuffer,
    { hideUnderground: true, transparent: false } as never,
    {
      buffers: resolveGBufferOptions({}),
      reversedDepth: renderer.capabilities.reversedDepthBuffer,
    },
  );
  mrt.renderToScreen = false;
  orchestrator.addPass("mrt", mrt);
  if (swap) orchestrator.addPass("swap", new ShaderPass(new CopyMaterial()));
  const transparent = new TransparentScenePass(
    scenes.transparent,
    camera,
    scenes.transparent,
    () => mrt.sceneDepthTarget,
  );
  orchestrator.addPass("transparent", transparent);
  const probe = new FrameProbe();
  orchestrator.addPass("probe", probe);
  orchestrator.setSize(SIZE, SIZE);
  return { scenes, orchestrator, transparent, probe };
}

beforeAll(() => overrideMaterialsForMRT());

describe.each(Object.entries(DEPTH_MODES))("%s depth", (_, mode) => {
  const renderer = createRenderer(mode);
  afterAll(() => renderer?.dispose());

  it.skipIf(!renderer).each([
    ["after a pass that swaps the buffers", true, 0],
    ["after a pass that swaps multisampled buffers", true, 4],
    ["with no pass between", false, 0],
  ])(
    "depth-tests the transparent scene against the scene depth %s",
    (_, swap, multisampling) => {
      if (!renderer) return;
      const { scenes, orchestrator, probe } = createPipeline(
        renderer,
        swap,
        multisampling,
      );
      // A wall at distance 10 covering the view; in front of it a quad on
      // the left, behind it one on the right.
      scenes.opaque.add(
        new Mesh(
          new PlaneGeometry(40, 40),
          new MeshBasicMaterial({ color: WALL }),
        ),
      );
      scenes.opaque.children[0].position.z = -10;
      scenes.transparent.add(quad(NEAR_QUAD, -2.5, -5, 4));
      scenes.transparent.add(quad(FAR_QUAD, 10, -20, 18));

      // Two frames: the second starts from what the first left in the
      // buffers, as every frame of a running view does.
      orchestrator.render();
      orchestrator.render();
      if (!probe.frame) throw new Error("the probe was not reached");
      const pixels = readTexture(renderer, probe.frame.texture);
      orchestrator.dispose();

      expect({
        left: rgbAt(pixels, LEFT),
        right: rgbAt(pixels, RIGHT),
      }).toEqual({
        left: NEAR_QUAD.toArray(),
        right: WALL.toArray(),
      });
    },
  );

  it.skipIf(!renderer).each([
    ["the buffers were swapped and a mesh is visible", true, true, 2],
    ["no pass swapped the buffers", false, true, 0],
    ["no mesh in the scene is visible", true, false, 0],
  ])(
    "copies the scene depth once a frame only when %s",
    (_, swap, visible, copies) => {
      if (!renderer) return;
      const { scenes, orchestrator, transparent } = createPipeline(
        renderer,
        swap,
      );
      const mesh = quad(NEAR_QUAD, 0, -5, 4);
      mesh.visible = visible;
      scenes.transparent.add(mesh);
      const copy = vi.spyOn(transparent.depthCopy, "copy");

      orchestrator.render();
      orchestrator.render();
      orchestrator.dispose();

      expect(copy).toHaveBeenCalledTimes(copies);
      copy.mockRestore();
    },
  );
});
