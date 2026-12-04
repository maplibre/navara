import {
  type Mesh,
  PerspectiveCamera,
  type Scene,
  type ShaderMaterial,
  Texture,
  Vector2,
  Vector3,
  type WebGLRenderer,
} from "three";
import { describe, expect, it } from "vitest";

import { TerrainPicker } from "./pickTerrain";

const CSS_WIDTH = 800;
const CSS_HEIGHT = 600;
const PIXEL_RATIO = 2;

type Pixels = Uint8Array | Float32Array;

const reversedHalf = (pixels: Pixels) => {
  pixels[0] = 0.5;
};

/**
 * Renderer stub for a canvas whose top-left corner sits at `rect` in client
 * coordinates (`rect: undefined` stands for an OffscreenCanvas). Records the
 * sample position of each depth pick render; every readback is filled by
 * `fill`, a reversed depth of 0.5 by default.
 */
const createRendererStub = (
  rect?: { left: number; top: number },
  fill: (pixels: Pixels) => void = reversedHalf,
) => {
  const samples: Vector2[] = [];
  const fillDepth = (pixels: Pixels) => {
    fill(pixels);
    return pixels;
  };
  const renderer = {
    domElement: rect
      ? {
          getBoundingClientRect: () => ({
            ...rect,
            width: CSS_WIDTH,
            height: CSS_HEIGHT,
          }),
        }
      : {},
    getContext: () => ({
      drawingBufferWidth: CSS_WIDTH * PIXEL_RATIO,
      drawingBufferHeight: CSS_HEIGHT * PIXEL_RATIO,
    }),
    getPixelRatio: () => PIXEL_RATIO,
    setRenderTarget: () => {},
    render: (scene: Scene) => {
      const material = (scene.children[0] as Mesh).material as ShaderMaterial;
      samples.push(material.uniforms.samplePos.value.clone());
    },
    readRenderTargetPixels: (
      _target: unknown,
      _x: number,
      _y: number,
      _w: number,
      _h: number,
      pixels: Pixels,
    ) => fillDepth(pixels),
    readRenderTargetPixelsAsync: async (
      _target: unknown,
      _x: number,
      _y: number,
      _w: number,
      _h: number,
      pixels: Pixels,
    ) => fillDepth(pixels),
  };
  return { renderer: renderer as unknown as WebGLRenderer, samples };
};

const createCamera = () => {
  const camera = new PerspectiveCamera(60, CSS_WIDTH / CSS_HEIGHT, 1, 1e7);
  camera.position.set(1, 2, 3);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  return camera;
};

// A position pick at client coordinates (MouseEvent.clientX/clientY) returns
// the point of the surface drawn under them, wherever the canvas sits on the
// page, within the precision of the active depth mode at that distance (the
// logarithmic depth suite below).
describe("TerrainPicker client coordinates", () => {
  const offset = { left: 300, top: 50 };
  const points = [
    [0, 0],
    [123.4, 456.7],
    [CSS_WIDTH - 1, CSS_HEIGHT - 1],
  ];

  it("picks the same texel and position on an offset canvas", () => {
    const camera = createCamera();
    const depth = new Texture();
    const atOrigin = createRendererStub({ left: 0, top: 0 });
    const offsetCanvas = createRendererStub(offset);
    const picker = new TerrainPicker("reversed");

    for (const [x, y] of points) {
      const expected = picker.pick(x, y, atOrigin.renderer, depth, camera);
      const actual = picker.pick(
        offset.left + x,
        offset.top + y,
        offsetCanvas.renderer,
        depth,
        camera,
      );
      expect(actual).not.toBeNull();
      expect(actual).toEqual(expected);
    }
    expect(offsetCanvas.samples).toEqual(atOrigin.samples);
  });

  it("picks the same texel and position on an offset canvas (async)", async () => {
    const camera = createCamera();
    const depth = new Texture();
    const atOrigin = createRendererStub({ left: 0, top: 0 });
    const offsetCanvas = createRendererStub(offset);
    const picker = new TerrainPicker("reversed");

    for (const [x, y] of points) {
      const expected = await picker.pickAsync(
        x,
        y,
        atOrigin.renderer,
        depth,
        camera,
      );
      const actual = await picker.pickAsync(
        offset.left + x,
        offset.top + y,
        offsetCanvas.renderer,
        depth,
        camera,
      );
      expect(actual).not.toBeNull();
      expect(actual).toEqual(expected);
    }
    expect(offsetCanvas.samples).toEqual(atOrigin.samples);
  });

  it("takes coordinates as canvas-relative on a canvas without a client rect", () => {
    const camera = createCamera();
    const depth = new Texture();
    const atOrigin = createRendererStub({ left: 0, top: 0 });
    const offscreen = createRendererStub();
    const picker = new TerrainPicker("reversed");

    for (const [x, y] of points) {
      expect(picker.pick(x, y, offscreen.renderer, depth, camera)).toEqual(
        picker.pick(x, y, atOrigin.renderer, depth, camera),
      );
    }
    expect(offscreen.samples).toEqual(atOrigin.samples);
  });
});

// standard: three.js logdepthbuf (ShaderChunk logdepthbuf_vertex/fragment)
// writes gl_FragDepth = log2(1 + w) * logDepthBufFC * 0.5 with
// logDepthBufFC = 2 / log2(far + 1), where w is the view depth (-z in eye
// space). The depth copy stores it with packDepthToRGBA (ShaderChunk packing).
const encodeLogDepth = (w: number, far: number) =>
  (Math.log2(1 + w) * (2 / Math.log2(far + 1))) / 2;

const packDepthToRGBABytes = (v: number, pixels: Pixels) => {
  let vuf = Math.floor(v * 256 ** 3);
  const a = v * 256 ** 3 - vuf;
  const b = vuf / 256 - Math.floor(vuf / 256);
  vuf = Math.floor(vuf / 256);
  const g = vuf / 256 - Math.floor(vuf / 256);
  vuf = Math.floor(vuf / 256);
  // readRenderTargetPixels returns each channel as round(channel * 255).
  pixels.set([
    vuf,
    Math.round(g * 256),
    Math.round(b * 256),
    Math.round(a * 255),
  ]);
};

// user: pick-returns-drawn-surface
describe("TerrainPicker logarithmic depth", () => {
  const far = 1e7;
  const viewDepths = [10, 100, 5000];
  const points = [
    [400, 300],
    [123.4, 456.7],
  ];

  it.each(["pick", "pickAsync"] as const)(
    "%s returns the point at the encoded view depth for any near plane",
    async (method) => {
      const picker = new TerrainPicker("logarithmic");
      for (const near of [1, 5]) {
        const camera = createCamera();
        camera.near = near;
        camera.far = far;
        camera.updateProjectionMatrix();
        const forward = camera.getWorldDirection(new Vector3());

        for (const w of viewDepths) {
          const { renderer } = createRendererStub(
            { left: 0, top: 0 },
            (pixels) => packDepthToRGBABytes(encodeLogDepth(w, far), pixels),
          );
          for (const [x, y] of points) {
            // The ray through the sampled texel's center.
            const ndc = new Vector3(
              ((Math.floor(x * PIXEL_RATIO) + 0.5) /
                (CSS_WIDTH * PIXEL_RATIO)) *
                2 -
                1,
              1 -
                ((Math.floor(y * PIXEL_RATIO) + 0.5) /
                  (CSS_HEIGHT * PIXEL_RATIO)) *
                  2,
              0.5,
            );
            const dir = ndc.unproject(camera).sub(camera.position).normalize();
            const expected = camera.position
              .clone()
              .addScaledVector(dir, w / dir.dot(forward));

            const actual = await picker[method](
              x,
              y,
              renderer,
              new Texture(),
              camera,
            );
            expect(actual).not.toBeNull();
            // The RGBA copy rounds the log depth to ~1e-10, ~1e-8 of w.
            expect(
              actual?.distanceTo(expected),
              `near ${near}, w ${w}`,
            ).toBeLessThan(1e-6 * w);
          }
        }
      }
    },
  );
});
