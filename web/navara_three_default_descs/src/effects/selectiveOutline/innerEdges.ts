import DepthConventionChunk from "@shaders/glsl/chunks/depth_convention.glsl?raw";
import {
  type IUniform,
  type PerspectiveCamera,
  type ShaderMaterial,
  type Texture,
  Vector2,
} from "three";

/**
 * Edges inside the outlined region (where outlined objects meet or overlap,
 * creases, steps), found from the depth copy. Compiled into the edge
 * detection shader only under {@link INNER_EDGES_DEFINE}.
 */
export type InnerEdgeSettings = {
  enabled: boolean;
  threshold: number;
  fadeDistance: readonly [number, number];
};

export const INNER_EDGES_DEFINE = "NVR_INNER_EDGES" as const;

export const DEFAULT_INNER_EDGE_THRESHOLD = 0.5;
export const DEFAULT_INNER_EDGE_FADE_DISTANCE: readonly [number, number] = [
  700, 1200,
];

export function createInnerEdgeUniforms(): Record<string, IUniform> {
  return {
    tDepth: { value: null },
    cameraNear: { value: 1 },
    cameraFar: { value: 1 },
    pixelAngle: { value: 1 },
    innerEdgeThreshold: { value: DEFAULT_INNER_EDGE_THRESHOLD },
    innerEdgeFade: { value: new Vector2() },
  };
}

/**
 * `nvr_innerEdges()` and the uniforms it reads, for the edge detection
 * fragment shader. The caller limits it to pixels inside the mask.
 */
export const INNER_EDGES_PARS_FRAGMENT = /* glsl */ `
#ifdef ${INNER_EDGES_DEFINE}
#include <packing>
${DepthConventionChunk}

uniform sampler2D tDepth;
uniform float cameraNear;
uniform float cameraFar;
uniform float pixelAngle;
uniform float innerEdgeThreshold;
uniform vec2 innerEdgeFade;

// 1 / view distance, which is affine in screen space across a plane, so its
// second difference is zero on any flat face at any view angle.
float nvr_inverseDistance(vec2 uv) {
  float depth = nvr_readDepthCopy(tDepth, uv);
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
  float dist = exp2(depth * log2(cameraFar + 1.0)) - 1.0;
#else
  float dist = -perspectiveDepthToViewZ(depth, cameraNear, cameraFar);
#endif
  return 1.0 / max(dist, 1e-6);
}

// The second difference of 1 / distance across \`delta\`, relative to the
// center and to the view angle of \`span\` pixels: about |tan a - tan b| at a
// crease between faces seen at angles a and b from the view direction, and
// large at a step in depth.
float nvr_innerEdge(vec2 uv, vec2 delta, float wc, float span) {
  float wa = nvr_inverseDistance(uv - delta);
  float wb = nvr_inverseDistance(uv + delta);
  return abs(wa + wb - 2.0 * wc) / (wc * pixelAngle * span);
}

// 1 on an inner edge of the region around \`uv\`, faded out with distance.
float nvr_innerEdges(vec2 uv, vec2 offset, float span) {
  float wc = nvr_inverseDistance(uv);
  float edge = max(
    nvr_innerEdge(uv, vec2(offset.x, 0.0), wc, span),
    nvr_innerEdge(uv, vec2(0.0, offset.y), wc, span));
  float inner = step(innerEdgeThreshold, edge);
  if (innerEdgeFade.y > 0.0) {
    // smoothstep() is undefined for a start at or past the end.
    float t = clamp(
      (1.0 / wc - innerEdgeFade.x) / max(innerEdgeFade.y - innerEdgeFade.x, 1e-3),
      0.0, 1.0);
    inner *= 1.0 - t * t * (3.0 - 2.0 * t);
  }
  return inner;
}
#endif
`;

/**
 * Applies the settings to the edge detection material for this frame. The
 * define changes, and the program recompiles, only when inner edges are
 * turned on or off.
 */
export function updateInnerEdges(
  material: ShaderMaterial,
  settings: InnerEdgeSettings,
  frame: {
    depth: Texture | undefined;
    camera: PerspectiveCamera;
    /** Height in pixels of the target the edges are detected on. */
    height: number;
  },
): void {
  const enabled = settings.enabled && frame.depth !== undefined;
  const defines = material.defines as { [INNER_EDGES_DEFINE]?: string };
  if ((defines.NVR_INNER_EDGES !== undefined) !== enabled) {
    if (enabled) defines.NVR_INNER_EDGES = "";
    else delete defines.NVR_INNER_EDGES;
    material.needsUpdate = true;
  }
  if (!enabled) return;

  const u = material.uniforms;
  const { camera } = frame;
  u.tDepth.value = frame.depth;
  u.cameraNear.value = camera.near;
  u.cameraFar.value = camera.far;
  u.pixelAngle.value =
    (2 * Math.tan((camera.fov * Math.PI) / 360)) / frame.height;
  u.innerEdgeThreshold.value = settings.threshold;
  const [start, end] = settings.fadeDistance;
  // A fade that never ends is no fade; the shader skips it when the end is 0.
  if (Number.isFinite(end)) {
    (u.innerEdgeFade.value as Vector2).set(start, end);
  } else {
    (u.innerEdgeFade.value as Vector2).set(0, 0);
  }
}
