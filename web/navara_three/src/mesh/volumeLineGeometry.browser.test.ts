import { buildPolylineGeometry, initNavaraApi } from "@navaramap/three-api";
import {
  Color as ThreeColor,
  type InstancedBufferGeometry,
  InstancedBufferAttribute,
  Matrix4,
  Mesh,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  SRGBColorSpace,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { afterAll, beforeAll, expect, it } from "vitest";

import { Color } from "../Color";
import {
  createLineSegmentTextureReleasedOnUpload,
  LineDashAtlas,
} from "../lineDash";
import { createPolylineMaterialEnhancer } from "../material/enhancer/polyline";
import { packLineGradient } from "../material/enhancer/polyline/polylineBaseEnhancer/gradient";
import {
  computeGBufferDefines,
  resolveGBufferOptions,
} from "../material/gbufferLayout";
import { overrideMaterialsForMRT } from "../material/overrideMaterialsForMRT";
import { stampRenderDefines } from "../material/renderDefines";
import { createWebGL2Context } from "../utils/depthBuffer";

import { setupRTECallback } from "./rtcRteHelper";
import { createVolumeLineGeometry } from "./volumeLineGeometry";

// On a WebGL2 driver: polyline.vert.glsl places the one box of
// buildPolylineGeometry's line on each segment. A line of two segments with a
// right turn, seen from straight above, is drawn and read back: the pixels
// closer to the line than half its width are drawn, those farther are not,
// each has the gradient's color at its place along the line, and square caps
// lengthen the line's own two ends, which the shader finds by the segment's
// instance.
// A ground line's wall needs a globe depth and is not drawn here.
//
// Faults planted by hand (2026-12-23) in polyline.vert.glsl, each with the
// same result on SwiftShader and on an Apple M2 Pro (ANGLE Metal):
// - both sides of the box pushed the same way, the segment's end placed at its
//   start, the sides left at twice their reach, or the progress at a segment's
//   start and end swapped: both cases fail;
// - every instance reading the first segment's table entry, or gl_VertexID in
//   place of gl_InstanceID: the square ends fail;
// - the segment's length negated: the square ends fail;
// - the box mirrored (its start and end, or its sides, swapped): not caught,
//   as a mirrored box covers the same pixels.

const SIZE = 256;
/** The line's width in pixels. */
const WIDTH = 16;
const DISTANCE = 1000;
const FOV = 60;
const METERS_PER_PIXEL =
  (2 * DISTANCE * Math.tan((FOV * Math.PI) / 360)) / SIZE;
/** Where the WGS84 ellipsoid meets the x axis: y is east there, z north. */
const GROUND_X = 6378137;

/** The line's positions as pixels right and up from the image's center. */
const LINE = [
  [-80, -60],
  [30, -60],
  [30, 70],
] as const;

type Place = {
  /** Distance to the line's center in pixels, but for what lies beyond its ends. */
  across: number;
  /** Pixels along the line; below 0 or past its length beyond its ends. */
  along: number;
  /** Distance to the turn, where the two segments share a miter. */
  toTurn: number;
};

const LENGTHS = [110, 130];
const LENGTH = LENGTHS[0] + LENGTHS[1];

function placeOf(x: number, y: number): Place {
  const [start, turn] = LINE;
  // How far past the turn the pixel lies counts as distance to a segment.
  const first = {
    across: Math.hypot(y - start[1], Math.max(x - turn[0], 0)),
    along: x - start[0],
  };
  const second = {
    across: Math.hypot(x - turn[0], Math.max(turn[1] - y, 0)),
    along: LENGTHS[0] + y - turn[1],
  };
  return {
    ...(first.across <= second.across ? first : second),
    toTurn: Math.hypot(x - turn[0], y - turn[1]),
  };
}

let renderer: WebGLRenderer;
let atlas: LineDashAtlas;

beforeAll(async () => {
  await initNavaraApi();
  overrideMaterialsForMRT();
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: false,
  });
  if (!context) throw new Error("no WebGL2 context");
  renderer = new WebGLRenderer({ canvas, context });
  renderer.debug.onShaderError = (gl, program) => {
    throw new Error(gl.getProgramInfoLog(program) ?? "shader error");
  };
  atlas = new LineDashAtlas();
});
afterAll(() => {
  atlas.dispose();
  renderer.dispose();
});

function buildLine() {
  const data = buildPolylineGeometry(
    Float64Array.from(
      LINE.flatMap(([east, north]) => [
        GROUND_X,
        east * METERS_PER_PIXEL,
        north * METERS_PER_PIXEL,
      ]),
    ),
    true,
    false,
    { clampToGround: false } as Parameters<typeof buildPolylineGeometry>[3],
  );
  if (!data) throw new Error("no line");
  const geometry = createVolumeLineGeometry(data);
  geometry.setAttribute(
    "nvr_lineProgress",
    new InstancedBufferAttribute(data.lineProgress, 2),
  );
  geometry.setAttribute(
    "attrBatchId",
    new InstancedBufferAttribute(new Float32Array(geometry.instanceCount), 1),
  );
  return { geometry, lineSegments: data.lineSegments };
}

/** Draws the line and returns its RGBA pixels, rows from the bottom. */
function draw(
  geometry: InstancedBufferGeometry,
  lineSegments: Float32Array,
  cap: "butt" | "square",
): Uint8Array {
  const camera = new PerspectiveCamera(FOV, 1, 10, 10 * DISTANCE);
  camera.position.set(GROUND_X + DISTANCE, 0, 0);
  camera.up.set(0, 0, 1);
  camera.lookAt(GROUND_X, 0, 0);
  camera.updateMatrixWorld();
  const top = camera.near * Math.tan((FOV * Math.PI) / 360);

  const material = new ShaderMaterial();
  material.lights = true;
  const enhancer = createPolylineMaterialEnhancer(material);
  enhancer.mount({
    base: {
      useRTE: true,
      isTexturized: false,
      width: WIDTH,
      maxWidth: 1e6,
      gradient: packLineGradient([
        { progress: 0, color: new Color().setStyle("#ff0000") },
        { progress: 1, color: new Color().setStyle("#0000ff") },
      ]),
      dashRow: atlas.register(undefined, cap),
      lineDashAtlas: atlas.uniform,
      lineDashSegments: {
        value: createLineSegmentTextureReleasedOnUpload(lineSegments),
      },
      viewportAndPixelRatio: { value: [SIZE, SIZE, 1] },
      frustumNearFar: { value: [camera.near, camera.far] },
      frustumRatio: { value: [top, -top, top, -top] },
      horizonMinHeight: { value: 0 },
    },
  });
  const mutates = enhancer.mutates();
  mutates.updateUniforms(material.uniforms, enhancer.states());
  stampRenderDefines(material, {
    gbuffer: computeGBufferDefines(resolveGBufferOptions({})),
    sceneLit: false,
  });
  material.customProgramCacheKey = () => enhancer.programCacheKey();
  material.onBeforeCompile = enhancer.transformShader;

  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.onBeforeRender = setupRTECallback(
    mesh,
    (modelViewMatrixRTE, high, low) =>
      mutates.updateRteUniforms(
        modelViewMatrixRTE,
        high,
        low,
        enhancer.states(),
      ),
    new Matrix4(),
    new Matrix4(),
  );

  const target = new WebGLRenderTarget(SIZE, SIZE);
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x00ff00, 1);
  renderer.clear();
  renderer.render(new Scene().add(mesh), camera);
  const pixels = new Uint8Array(SIZE * SIZE * 4);
  renderer.readRenderTargetPixels(target, 0, 0, SIZE, SIZE, pixels);
  target.dispose();
  material.dispose();
  mutates.dispose();
  return pixels;
}

/** What a render target, which holds linear colors, stores of an sRGB channel. */
const linearByte = (srgb: number) =>
  new ThreeColor().setRGB(srgb, 0, 0, SRGBColorSpace).r * 255;

/** Counts the pixels that differ from what the line's place says. */
function compare(pixels: Uint8Array, endReach: number) {
  const counts = { drawn: 0, missing: 0, extra: 0, wrongColor: 0, caps: 0 };
  for (let row = 0; row < SIZE; row++) {
    for (let column = 0; column < SIZE; column++) {
      const { across, along, toTurn } = placeOf(
        column + 0.5 - SIZE / 2,
        row + 0.5 - SIZE / 2,
      );
      // The turn's outer corner is the miter's; the pixels on an edge may
      // fall on either side.
      if (toTurn < WIDTH) continue;
      const beyondEnd = Math.max(-along, along - LENGTH);
      const outside = Math.max(across - WIDTH / 2, beyondEnd - endReach);
      if (Math.abs(outside) < 1) continue;

      const [r, g, b] = pixels.subarray((row * SIZE + column) * 4);
      const drawn = g < 128;
      if (outside > 0) {
        if (drawn) counts.extra++;
        continue;
      }
      if (!drawn) {
        counts.missing++;
        continue;
      }
      counts.drawn++;
      if (beyondEnd > 0) counts.caps++;
      // Between a square end and the miter, the progress runs askew off the
      // center line.
      if (across > 2) continue;
      const blue = Math.min(Math.max(along / LENGTH, 0), 1);
      if (
        Math.abs(b - linearByte(blue)) > 4 ||
        Math.abs(r - linearByte(1 - blue)) > 4
      ) {
        counts.wrongColor++;
      }
    }
  }
  return counts;
}

it.each([
  { cap: "butt", endReach: 0 },
  { cap: "square", endReach: WIDTH / 2 },
] as const)(
  "draws each segment where the line is, with $cap ends",
  ({ cap, endReach }) => {
    const { geometry, lineSegments } = buildLine();
    expect(geometry.instanceCount).toBe(2);

    const { drawn, caps, ...wrong } = compare(
      draw(geometry, lineSegments, cap),
      endReach,
    );
    expect(wrong).toEqual({ missing: 0, extra: 0, wrongColor: 0 });
    expect(drawn).toBeGreaterThan(2000);
    expect(caps > 0).toBe(cap === "square");
    geometry.dispose();
  },
);
