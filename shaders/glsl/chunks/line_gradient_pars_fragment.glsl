// A color gradient along a line, as MapLibre's line-gradient: a ramp of
// straight-alpha sRGB colors over the progress along the line (0 at its first
// position, 1 at its last, by length). The ramp covers the progress range of
// the geometry's lines, texel i holding the color at lo + (hi - lo) *
// i / (width - 1), as MapLibre bakes one for each tile's piece of a line, and
// is sampled where the progress lies in that range, as MapLibre samples it.
// See bakeLineGradientRamp.

// Below half an 8-bit step, a stretch of the line is invisible: it draws
// nothing.
#define NVR_LINE_GRADIENT_HIDDEN_ALPHA (0.5 / 255.0)

uniform sampler2D nvr_tLineGradient;
// x: the ramp's lowest progress, y: 1 / the length of its range.
uniform vec2 nvr_uLineGradientRange;
// The color at progress 0, which the ramp may not cover.
uniform vec4 nvr_uLineGradientStart;

// The straight-alpha sRGB color at `progress`, clamped to the line's ends. A
// negative progress marks a line without one (a polygon outline), which takes
// the color at progress 0, as MapLibre draws it.
vec4 nvr_lineGradientColor(float progress) {
    if (progress < 0.0) {
        return nvr_uLineGradientStart;
    }
    float u = (clamp(progress, 0.0, 1.0) - nvr_uLineGradientRange.x) * nvr_uLineGradientRange.y;
    return texture2D(nvr_tLineGradient, vec2(clamp(u, 0.0, 1.0), 0.5));
}
