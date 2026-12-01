import DepthConventionChunk from "@shaders/glsl/chunks/depth_convention.glsl?raw";
import {
  type IUniform,
  type PerspectiveCamera,
  type ShaderMaterial,
  type Texture,
  Vector2,
  Vector3,
} from "three";

/**
 * Edges inside the outlined region (where outlined objects meet or overlap,
 * creases, steps), found from the scene's depth copy. Compiled into the edge
 * detection shader only under {@link INNER_EDGES_DEFINE}.
 */
export const INNER_EDGES_DEFINE = "NVR_INNER_EDGES" as const;

export const DEFAULT_INNER_EDGE_THRESHOLD = 0.5;

/** Throws unless `fade` is `[start, end]` with `0 <= start < end < Infinity`. */
export function assertInnerEdgeFadeDistance(
  fade: readonly [number, number],
): void {
  const [start, end] = fade;
  if (!(start >= 0 && end > start && Number.isFinite(end))) {
    throw new RangeError(
      `innerEdgeFadeDistance must be [start, end] with 0 <= start < end < Infinity, got [${start}, ${end}]`,
    );
  }
}

export function createInnerEdgeUniforms(): Record<string, IUniform> {
  return {
    tDepth: { value: null },
    cameraNear: { value: 1 },
    cameraFar: { value: 1 },
    tanHalfFov: { value: new Vector2(1, 1) },
    innerEdgeThreshold: { value: DEFAULT_INNER_EDGE_THRESHOLD },
    // start, end, 1 = fade on
    innerEdgeFade: { value: new Vector3() },
  };
}

/**
 * `nvr_innerEdges()` and the uniforms it reads, for the edge detection
 * fragment shader. Include it after the shader's `sampleMask()`.
 */
export const INNER_EDGES_PARS_FRAGMENT = /* glsl */ `
#ifdef ${INNER_EDGES_DEFINE}
#include <packing>
${DepthConventionChunk}

uniform sampler2D tDepth;
uniform float cameraNear;
uniform float cameraFar;
uniform vec2 tanHalfFov;
uniform float innerEdgeThreshold;
uniform vec3 innerEdgeFade;

// Depth at a texel center of the depth copy. Samples between texel centers
// snap unevenly and would put false edges on flat faces.
float nvr_fetchDepth(ivec2 p) {
  p = clamp(p, ivec2(0), textureSize(tDepth, 0) - 1);
#ifdef USE_REVERSED_DEPTH_BUFFER
  return texelFetch(tDepth, p, 0).r;
#else
  return unpackRGBAToDepth(texelFetch(tDepth, p, 0));
#endif
}

// 1 / distance along the view axis, which is affine in screen space across a
// plane, so its second difference is zero on any flat face at any angle.
float nvr_inverseViewZ(ivec2 p) {
  float depth = nvr_fetchDepth(p);
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
  float viewZ = exp2(depth * log2(cameraFar + 1.0)) - 1.0;
#else
  float viewZ = -perspectiveDepthToViewZ(depth, cameraNear, cameraFar);
#endif
  return 1.0 / max(viewZ, 1e-6);
}

// The second difference of 1 / view z across \`delta\` texels, relative to the
// center and to the view angle of \`delta\`: about |tan a - tan b| at a crease
// between faces seen at angles a and b from the view direction, and large at
// a step in depth.
float nvr_innerEdge(ivec2 p, ivec2 delta, float wc, float angle) {
  float wa = nvr_inverseViewZ(p - delta);
  float wb = nvr_inverseViewZ(p + delta);
  return abs(wa + wb - 2.0 * wc) / (wc * angle);
}

// 1 on an inner edge at \`uv\`, faded out with the distance from the camera.
// \`span\` is the outline thickness in pixels of a target \`targetHeight\` tall.
float nvr_innerEdges(vec2 uv, float span, float targetHeight) {
  vec2 size = vec2(textureSize(tDepth, 0));
  ivec2 p = ivec2(uv * size);
  // The span in whole depth texels, so the samples sit symmetrically on
  // texel centers. Rounded up: an edge is found within s texels of a
  // crease, and that band must cover a target pixel when the target is
  // smaller than the depth copy (resolutionScale < 1).
  int s = int(max(1.0, ceil(span * size.y / targetHeight - 1e-3)));
  ivec2 dx = ivec2(s, 0);
  ivec2 dy = ivec2(0, s);

  // Inside the mask at every sample; the Sobel filter draws the contour.
  vec2 texel = 1.0 / size;
  vec2 center = (vec2(p) + 0.5) * texel;
  vec2 ox = vec2(dx) * texel;
  vec2 oy = vec2(dy) * texel;
  if (sampleMask(center) * sampleMask(center - ox) * sampleMask(center + ox)
      * sampleMask(center - oy) * sampleMask(center + oy) < 0.5) {
    return 0.0;
  }

  float wc = nvr_inverseViewZ(p);
  float angle = 2.0 * tanHalfFov.y * float(s) / size.y;
  float edge = max(nvr_innerEdge(p, dx, wc, angle), nvr_innerEdge(p, dy, wc, angle));
  float inner = step(innerEdgeThreshold, edge);

  if (innerEdgeFade.z > 0.5) {
    vec2 ndc = center * 2.0 - 1.0;
    float dist = length(vec3(ndc * tanHalfFov, 1.0)) / wc;
    float t = clamp((dist - innerEdgeFade.x) / (innerEdgeFade.y - innerEdgeFade.x), 0.0, 1.0);
    inner *= 1.0 - t * t * (3.0 - 2.0 * t);
  }
  return inner;
}
#endif
`;

/**
 * Applies the options to the edge detection material for this frame. The
 * define changes, and the program recompiles, only when inner edges are
 * turned on or off. `fade` is checked by {@link assertInnerEdgeFadeDistance}
 * when it is set.
 */
export function updateInnerEdges(
  material: ShaderMaterial,
  innerEdges: boolean,
  threshold: number,
  fade: readonly [number, number] | undefined,
  depth: Texture | undefined,
  camera: PerspectiveCamera,
): void {
  const enabled = innerEdges && depth !== undefined;
  const defines = material.defines as { [INNER_EDGES_DEFINE]?: string };
  if ((defines.NVR_INNER_EDGES !== undefined) !== enabled) {
    if (enabled) defines.NVR_INNER_EDGES = "";
    else delete defines.NVR_INNER_EDGES;
    material.needsUpdate = true;
  }
  if (!enabled) return;

  const u = material.uniforms;
  u.tDepth.value = depth;
  u.cameraNear.value = camera.near;
  u.cameraFar.value = camera.far;
  const tan = Math.tan((camera.fov * Math.PI) / 360);
  (u.tanHalfFov.value as Vector2).set(tan * camera.aspect, tan);
  u.innerEdgeThreshold.value = threshold;
  if (fade) {
    (u.innerEdgeFade.value as Vector3).set(fade[0], fade[1], 1);
  } else {
    (u.innerEdgeFade.value as Vector3).set(0, 0, 0);
  }
}
