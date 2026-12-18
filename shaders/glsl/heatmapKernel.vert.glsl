// One heatmap kernel per instance, added into the layer's density target.
// standard: maplibre-gl-js heatmap.vertex.glsl, ref:
// https://github.com/maplibre/maplibre-gl-js/blob/main/src/shaders/glsl/heatmap.vertex.glsl
#include <packing>
#include "chunks/depth_convention.glsl"
#include "chunks/horizon_culling_pars_vertex.glsl"
#include "chunks/batch_texture_pars_vertex.glsl"
#include "chunks/heatmap_kernel.glsl"

#ifdef USE_RTE
    attribute vec3 instancePositionLOW;
    attribute vec3 instancePositionHIGH;
    uniform vec3 uEyeRTEHigh;
    uniform vec3 uEyeRTELow;
    // Always 1.0; see chunks/rte_pars_vertex.glsl.
    uniform float u_rteOne;
#else
    attribute vec3 instancePosition;
    uniform vec3 uRTCCenter;
    uniform vec3 uRTCCenterView;
#endif

// Layer-level values; per-feature `radius` and `weight` come from the batch
// texture (`size` and `weight` slots), negative meaning the layer's.
uniform float uRadius;
uniform float uWeight;
uniform float uIntensity;
// Height of the view in CSS pixels, which `radius` counts.
uniform float uViewportHeight;
// Distance from the camera to the point it looks at: the ground resolution
// there sizes every kernel, as MapLibre's zoom does.
uniform float uCenterDepth;

// The view's globe depth copy, to hide kernels whose center is behind the
// terrain.
uniform sampler2D tGlobeDepth;
uniform float uLogDepthBufFC;
// three declares `logDepthBufFC` in fragment shaders only.
#define logDepthBufFC uLogDepthBufFC
#include "chunks/depth_view_distance.glsl"

out vec2 vExtrude;
out float vWeight;

// Effective "0" of the density the kernel is sized to (MapLibre's ZERO).
const float ZERO = 1.0 / 255.0 / 16.0;

// Most a kernel nearer than the center of the view grows on screen, relative
// to a kernel there. On flat ground the bottom of the screen grows by
// cos(pitch - fov / 2) / (cos(pitch) * cos(fov / 2)): 1.58 at MapLibre's
// default maximum pitch of 60° with its 36.87° vertical field of view, 1.92
// at 70°. The cap also bounds how much a center distance measured too far
// enlarges the kernels around the center.
const float NEAR_GROWTH = 2.0;

void cull() {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}

void main() {
    float nvr_vShow = 1.0;
    float radius = uRadius;
    float weight = uWeight;

#ifdef USE_BATCH_TEXTURE
    float batchId = _batchid;
    #ifdef USE_BATCH_SHOW_OPACITY
        nvr_vShow = nvr_batchShowOpacity(batchId).x;
    #endif
    #ifdef USE_BATCH_SIZE
        float batchRadius = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SIZE)[BATCHED_TEXTURE_COMP_SIZE];
        radius = batchRadius >= 0.0 ? batchRadius : radius;
    #endif
    #ifdef USE_BATCH_WEIGHT
        float batchWeight = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_WEIGHT)[BATCHED_TEXTURE_COMP_WEIGHT];
        weight = batchWeight >= 0.0 ? batchWeight : weight;
    #endif
#endif

    vWeight = weight;
    vExtrude = vec2(0.0);

    // A kernel that adds nothing (hidden, zero weight or radius) is skipped;
    // the log below needs a positive weight.
    if (nvr_vShow < 0.5 || weight <= 0.0 || radius <= 0.0 || uIntensity <= 0.0) {
        cull();
        return;
    }

#ifdef USE_RTE
    vec3 absTransformed = instancePositionHIGH + instancePositionLOW;
    vec3 center = (instancePositionHIGH - uEyeRTEHigh) * u_rteOne
        + (instancePositionLOW - uEyeRTELow);
    mat4 view = viewMatrix;
    view[3] = vec4(0.0, 0.0, 0.0, 1.0);
#else
    vec3 absTransformed = instancePosition + uRTCCenter;
    vec3 center = instancePosition;
    mat4 view = viewMatrix;
    view[3] = vec4(uRTCCenterView, 1.0);
#endif
    #include "chunks/horizon_culling_vertex.glsl"

    vec4 centerView = view * vec4(center, 1.0);
    float depth = -centerView.z;
    if (depth <= 0.0) {
        cull();
        return;
    }
    vec4 centerClip = projectionMatrix * centerView;
    if (centerClip.w > 0.0) {
        vec2 uv = centerClip.xy / centerClip.w * 0.5 + 0.5;
        if (all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0)))) {
            float groundDepth = nvr_readDepthCopy(tGlobeDepth, uv);
            if (!nvr_isFarDepth(groundDepth)) {
                float groundDistance = nvr_viewDistanceAtDepth(groundDepth);
                // The kernel center lies on the terrain under its point; a
                // center farther than the terrain drawn at its pixel, by more
                // than the terrain's level of detail can account for, is
                // behind a ridge.
                if (depth > groundDistance * 1.01 + 10.0) {
                    cull();
                    return;
                }
            }
        }
    }

    // Size the quad so the kernel falls to ZERO at its edge:
    // weight * intensity * GAUSS_COEF * exp(-0.5 * SIGMAS^2 * S^2) == ZERO.
    // A kernel whose peak is below ZERO gets an empty quad.
    float S = sqrt(max(-2.0 * log(ZERO / weight / uIntensity / GAUSS_COEF), 0.0)) / HEATMAP_KERNEL_SIGMAS;
    vExtrude = S * (position.xy * 2.0);

    // The kernel lies on the ground, in the tangent plane at its center, as
    // MapLibre draws it: `radius` pixels across at the ground resolution of
    // the point the camera looks at, so a tilted view shrinks kernels beyond
    // that point with the perspective. A pixel spans
    // 2 * distance / (projection y scale * viewport height) meters there.
    // Nearer kernels grow with the perspective only up to
    // NEAR_GROWTH * `radius` pixels: a camera looking almost level sees the
    // center of the view tens of kilometers away, where MapLibre's pitch limit
    // never lets it look, and every kernel would swell with that distance.
    // The kernel's own depth also stands in until the distance is known.
    vec3 up = normalize(absTransformed);
    vec3 east = normalize(vec3(-absTransformed.y, absTransformed.x, 0.0) + vec3(1e-9, 0.0, 0.0));
    vec3 north = cross(up, east);
    float scaleDepth = uCenterDepth > 0.0 ? min(uCenterDepth, NEAR_GROWTH * depth) : depth;
    float metersPerPixel = 2.0 * scaleDepth / (projectionMatrix[1][1] * uViewportHeight);
    vec3 offset = (vExtrude.x * east + vExtrude.y * north) * radius * metersPerPixel;

    gl_Position = projectionMatrix * (view * vec4(center + offset, 1.0));
}
