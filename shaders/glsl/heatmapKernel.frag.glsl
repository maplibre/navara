// standard: maplibre-gl-js heatmap.fragment.glsl, ref:
// https://github.com/maplibre/maplibre-gl-js/blob/main/src/shaders/glsl/heatmap.fragment.glsl
#include "chunks/heatmap_kernel.glsl"

uniform float uIntensity;

in vec2 vExtrude;
in float vWeight;
flat in int vHorizonCulled;

void main() {
    if (vHorizonCulled == 1) discard;
    // Gaussian kernel whose radius is HEATMAP_KERNEL_SIGMAS deviations.
    float d = -0.5 * HEATMAP_KERNEL_SIGMAS * HEATMAP_KERNEL_SIGMAS * dot(vExtrude, vExtrude);
    float val = vWeight * uIntensity * GAUSS_COEF * exp(d);
    gl_FragColor = vec4(val, 1.0, 1.0, 1.0);
}
