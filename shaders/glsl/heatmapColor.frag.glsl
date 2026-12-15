// Colors a heatmap layer's density through its color ramp.
// standard: maplibre-gl-js heatmap_texture.fragment.glsl, ref:
// https://github.com/maplibre/maplibre-gl-js/blob/main/src/shaders/glsl/heatmap_texture.fragment.glsl
#include <packing>
#include "chunks/depth_convention.glsl"

uniform sampler2D tDensity;
// Premultiplied linear RGBA over density 0..1, sampled linearly.
uniform sampler2D tColorRamp;
uniform float uOpacity;
// The view's globe depth copy, and whether it is bound. A kernel is a flat
// disc, so near the globe's limb it reaches past the surface; MapLibre draws
// the heatmap on the surface, so nothing shows where the globe drew nothing.
uniform sampler2D tGlobeDepth;
uniform bool uClipToGlobe;

in vec2 vUv;

void main() {
    if (uClipToGlobe && nvr_isFarDepth(nvr_readDepthCopy(tGlobeDepth, vUv))) {
        discard;
    }
    float t = texture2D(tDensity, vUv).r;
    gl_FragColor = texture2D(tColorRamp, vec2(clamp(t, 0.0, 1.0), 0.5)) * uOpacity;
}
