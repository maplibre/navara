import type { Globe } from "@navaramap/core";
import type ThreeView from "@navaramap/three";
import {
  Color,
  CustomRenderPass,
  initNavaraApi,
  overrideMaterialsForMRT,
  resolveGBufferOptions,
  type ViewContext,
} from "@navaramap/three";
import {
  createShaderTarget,
  type DepthModeName,
  type ShaderTarget,
} from "@navaramap/three-testing/shaders";
import {
  DepthStencilFormat,
  DepthTexture,
  FloatType,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  UnsignedInt248Type,
  WebGLRenderTarget,
} from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BoxMeshDesc } from "./BoxMeshDesc";
import { gltfFixture } from "./gltf/gltfFixture";
import { GLTFModelDesc } from "./GLTFModelDesc";
import { InstancedBoxMeshDesc } from "./InstancedBoxMeshDesc";

// What the MRT scene blends (a glTF model, a layer's features) in front of
// the plain meshes, drawn by the view's own render pass with the real
// descriptors, from a stub of the view and its context. No effect is
// active, so no optional G-buffer is allocated.

beforeAll(async () => {
  await initNavaraApi();
  // As the view does before it creates a mesh.
  overrideMaterialsForMRT();
});

type Scenes = ViewContext["scenes"];

const SIZE = 16;
const BLUE = [0, 0, 255, 255];
/** Half opaque green over the blue mesh. */
const GREEN_OVER_BLUE = [0, 128, 128, 255];

const MODES: DepthModeName[] = ["reversed", "logarithmic", "standard"];

function createView() {
  const scenes: Scenes = {
    light: new Group(),
    mrt: new Scene(),
    globe: new Scene(),
    draped: new Scene(),
    opaque: new Scene(),
    transparent: new Scene(),
    background: new Scene(),
    skyEnvMap: new Scene(),
  };
  const ctx = {
    scenes,
    selectiveEffectRegistry: { slotCount: 0, computeMask: () => 0 },
    applyShadowMaterial() {},
    removeShadowMaterial() {},
    emit() {},
    on() {},
    off() {},
  } as unknown as ViewContext;
  const view = { buffers: resolveGBufferOptions() } as unknown as ThreeView;
  return { view, ctx, scenes };
}

/** The pixel in the middle of a view that draws `scenes`. */
function drawMiddle(target: ShaderTarget | null, scenes: Scenes): number[] {
  if (!target) throw new Error("no context for this depth mode");
  const { renderer } = target;
  const reversedDepth = renderer.capabilities.reversedDepthBuffer;
  const depthTexture = new DepthTexture(
    SIZE,
    SIZE,
    reversedDepth ? FloatType : UnsignedInt248Type,
  );
  depthTexture.format = DepthStencilFormat;
  const output = new WebGLRenderTarget(SIZE, SIZE, {
    stencilBuffer: true,
    depthTexture,
  });
  const camera = new PerspectiveCamera(60, 1, 1, 100);
  camera.position.z = 10;
  camera.updateMatrixWorld();
  const pass = new CustomRenderPass(
    scenes,
    camera,
    output,
    { hideUnderground: true, transparent: false } as Globe,
    { reversedDepth },
  );
  pass.renderToScreen = false;
  pass.setSize(SIZE, SIZE);
  pass.render(renderer, output, null);

  const pixel = new Uint8Array(4);
  renderer.readRenderTargetPixels(output, SIZE / 2, SIZE / 2, 1, 1, pixel);
  renderer.setRenderTarget(null);
  pass.dispose();
  output.dispose();
  return Array.from(pixel);
}

const BLUE_BOX = {
  width: 40,
  height: 40,
  depth: 2,
  color: new Color("#0000ff"),
};

/** The plain meshes, behind the origin and facing the camera. */
const BEHIND = {
  "a box": (view: ThreeView, ctx: ViewContext) =>
    new BoxMeshDesc(view, ctx, {
      id: "behind",
      lit: false,
      position: { x: 0, y: 0, z: -10 },
      box: BLUE_BOX,
    }),
  "instanced boxes": (view: ThreeView, ctx: ViewContext) =>
    new InstancedBoxMeshDesc(view, ctx, {
      id: "behind",
      lit: false,
      position: { x: 0, y: 0, z: -10 },
      boxes: { children: [BLUE_BOX] },
    }),
};

describe.each(MODES)("with the %s depth", (mode) => {
  const target = createShaderTarget(mode);
  // As the view sets it up: nothing is cleared behind the passes' backs.
  if (target) target.renderer.autoClear = false;
  afterAll(() => target?.dispose());

  describe.skipIf(!target).each(Object.entries(BEHIND))(
    "in front of %s",
    (_, createBehind) => {
      it("blends a glTF model with it", async () => {
        const { view, ctx, scenes } = createView();
        createBehind(view, ctx).onCreate();
        expect(drawMiddle(target, scenes)).toEqual(BLUE);

        const url = URL.createObjectURL(
          new Blob([
            gltfFixture({
              material: {
                alphaMode: "BLEND",
                pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 0.5] },
              },
            }),
          ]),
        );
        const model = new GLTFModelDesc(view, ctx, {
          id: "model",
          lit: false,
          gltfModel: { url },
        });
        const loaded = new Promise<void>((resolve) =>
          model.on("load", () => resolve()),
        );
        model.onCreate();
        await loaded;
        URL.revokeObjectURL(url);

        expect(drawMiddle(target, scenes)).toEqual(GREEN_OVER_BLUE);
      });

      // As the extruded polygons of a layer do.
      it("blends a mesh that writes its depth with it", () => {
        const { view, ctx, scenes } = createView();
        createBehind(view, ctx).onCreate();
        scenes.mrt.add(
          new Mesh(
            new PlaneGeometry(8, 8),
            new MeshBasicMaterial({
              color: 0x00ff00,
              transparent: true,
              opacity: 0.5,
            }),
          ),
        );
        expect(drawMiddle(target, scenes)).toEqual(GREEN_OVER_BLUE);
      });
    },
  );
});
