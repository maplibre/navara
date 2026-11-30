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

import { RenderedCamera } from "../passes/renderedCamera";

import { type DepthEncoding, TerrainPicker } from "./pickTerrain";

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

/** The pose a frame was drawn with, as the render pass records it. */
const renderedFrom = (camera: PerspectiveCamera) => {
  const rendered = new RenderedCamera();
  rendered.capture(camera);
  return rendered;
};

// x/y are client coordinates
// (MouseEvent.clientX/clientY), so the picked texel is the one under the
// pointer wherever the canvas sits on the page.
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
    const rendered = renderedFrom(camera);

    for (const [x, y] of points) {
      const expected = picker.pick(x, y, atOrigin.renderer, depth, rendered);
      const actual = picker.pick(
        offset.left + x,
        offset.top + y,
        offsetCanvas.renderer,
        depth,
        rendered,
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
    const rendered = renderedFrom(camera);

    for (const [x, y] of points) {
      const expected = await picker.pickAsync(
        x,
        y,
        atOrigin.renderer,
        depth,
        rendered,
      );
      const actual = await picker.pickAsync(
        offset.left + x,
        offset.top + y,
        offsetCanvas.renderer,
        depth,
        rendered,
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
    const rendered = renderedFrom(camera);

    for (const [x, y] of points) {
      expect(picker.pick(x, y, offscreen.renderer, depth, rendered)).toEqual(
        picker.pick(x, y, atOrigin.renderer, depth, rendered),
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

/** The point at view depth `w` on the ray through the texel under x/y. */
const pointOnTexelRay = (
  camera: PerspectiveCamera,
  x: number,
  y: number,
  w: number,
) => {
  const ndc = new Vector3(
    ((Math.floor(x * PIXEL_RATIO) + 0.5) / (CSS_WIDTH * PIXEL_RATIO)) * 2 - 1,
    1 - ((Math.floor(y * PIXEL_RATIO) + 0.5) / (CSS_HEIGHT * PIXEL_RATIO)) * 2,
    0.5,
  );
  const dir = ndc.unproject(camera).sub(camera.position).normalize();
  const forward = camera.getWorldDirection(new Vector3());
  return camera.position.clone().addScaledVector(dir, w / dir.dot(forward));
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
        const rendered = renderedFrom(camera);

        for (const w of viewDepths) {
          const { renderer } = createRendererStub(
            { left: 0, top: 0 },
            (pixels) => packDepthToRGBABytes(encodeLogDepth(w, far), pixels),
          );
          for (const [x, y] of points) {
            const expected = pointOnTexelRay(camera, x, y, w);
            const actual = await picker[method](
              x,
              y,
              renderer,
              new Texture(),
              rendered,
            );
            expect(actual).not.toBeNull();
            // The RGBA copy rounds the log depth to ~1e-10, ~1e-8 of w.
            expect(
              actual?.position.distanceTo(expected),
              `near ${near}, w ${w}`,
            ).toBeLessThan(1e-6 * w);
          }
        }
      }
    },
  );
});

/**
 * A camera at `position` looking at the origin, with the projection the
 * renderer draws `encoding` with: WebGLRenderer reverses the projection on
 * the first render under a reversed depth buffer.
 */
const createPosedCamera = (
  encoding: DepthEncoding,
  position: Vector3,
  near: number,
  far: number,
) => {
  const camera = new PerspectiveCamera(60, CSS_WIDTH / CSS_HEIGHT, near, far);
  if (encoding === "reversed") {
    Object.assign(camera, { _reversedDepth: true });
  }
  camera.position.copy(position);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  return camera;
};

/** The depth copy's texel for `point` as the camera drew it. */
const encodeDepth = (
  encoding: DepthEncoding,
  camera: PerspectiveCamera,
  point: Vector3,
  pixels: Pixels,
) => {
  const w = -point.clone().applyMatrix4(camera.matrixWorldInverse).z;
  const ndcZ = point.clone().project(camera).z;
  if (encoding === "reversed") {
    // R32F: the depth rounded to float32.
    pixels[0] = Math.fround(ndcZ);
  } else if (encoding === "logarithmic") {
    // 24-bit fixed point, then packed losslessly.
    packDepthToRGBABytes(
      Math.round(encodeLogDepth(w, camera.far) * 2 ** 24) / 2 ** 24,
      pixels,
    );
  } else {
    packDepthToRGBABytes(
      Math.round((ndcZ * 0.5 + 0.5) * 2 ** 24) / 2 ** 24,
      pixels,
    );
  }
};

// user: pick-returns-drawn-surface
describe("TerrainPicker rendered camera", () => {
  const near = 1;
  const far = 1e6;
  const w = 20_000;
  const [x, y] = [123.4, 456.7];
  // What each depth copy represents at view depth w with near 1 and far 1e6:
  // float32 rounds the reversed depth to 2^-24 of itself, 2^-24 * far /
  // (far - w) of w; 24-bit fixed point rounds the log depth to 2^-25, ln 2 *
  // log2(far + 1) * 2^-25 of w, and the standard depth to 2^-25, about
  // 2^-25 * w / near of w.
  const bound: Record<DepthEncoding, number> = {
    reversed: 2 ** -24 * (far / (far - w)) * w,
    logarithmic: Math.LN2 * Math.log2(far + 1) * 2 ** -25 * w,
    standard: 2 ** -25 * (w / near) * w,
  };
  const encodings: DepthEncoding[] = ["reversed", "logarithmic", "standard"];

  const setup = (encoding: DepthEncoding) => {
    const pose = createPosedCamera(
      encoding,
      new Vector3(3000, 4000, 12000),
      near,
      far,
    );
    const drawn = pointOnTexelRay(pose, x, y, w);
    const { renderer } = createRendererStub({ left: 0, top: 0 }, (pixels) =>
      encodeDepth(encoding, pose, drawn, pixels),
    );
    const picker = new TerrainPicker(encoding);
    const rendered = renderedFrom(pose);
    const drawnDistance = drawn.distanceTo(pose.position);
    return { drawn, drawnDistance, renderer, picker, rendered };
  };

  // The frame after: the engine has moved the camera and switched near/far.
  const moved = (encoding: DepthEncoding) =>
    createPosedCamera(encoding, new Vector3(-5000, 9000, 70000), 100, 1e8);

  it.each(encodings)(
    "pick returns the drawn point within what %s depth represents",
    (encoding) => {
      const { drawn, drawnDistance, renderer, picker, rendered } =
        setup(encoding);
      const actual = picker.pick(x, y, renderer, new Texture(), rendered);
      expect(actual).not.toBeNull();
      expect(actual?.position.distanceTo(drawn)).toBeLessThan(bound[encoding]);
      // From the camera the depth was drawn with, not the live one.
      expect(Math.abs((actual?.distance ?? 0) - drawnDistance)).toBeLessThan(
        bound[encoding],
      );
    },
  );

  it.each(encodings)(
    "pickAsync reconstructs %s depth with the camera of the frame at call time",
    async (encoding) => {
      const { drawn, drawnDistance, renderer, picker, rendered } =
        setup(encoding);
      const pending = picker.pickAsync(x, y, renderer, new Texture(), rendered);
      // The next frame renders while the readback is in flight.
      rendered.capture(moved(encoding));
      const actual = await pending;
      expect(actual).not.toBeNull();
      expect(actual?.position.distanceTo(drawn)).toBeLessThan(bound[encoding]);
      expect(Math.abs((actual?.distance ?? 0) - drawnDistance)).toBeLessThan(
        bound[encoding],
      );
    },
  );

  it.each(["pick", "pickAsync"] as const)(
    "%s picks nothing while the depth copies hold no frame",
    async (method) => {
      const { renderer, picker, rendered } = setup("reversed");
      // Before the first render.
      expect(
        await picker[method](
          x,
          y,
          renderer,
          new Texture(),
          new RenderedCamera(),
        ),
      ).toBeNull();
      // After a resize reallocated the depth copies.
      rendered.invalidate();
      expect(
        await picker[method](x, y, renderer, new Texture(), rendered),
      ).toBeNull();
    },
  );
});
