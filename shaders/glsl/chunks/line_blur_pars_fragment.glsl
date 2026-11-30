#include line_blur_antialias;

// Distance of a fragment inside the line's edge: from its side edge, and
// within a round cap at the line's own end, from the cap's arc. `beyond` is
// how far the fragment lies past that end along the line (0 or less within
// the line) and `across` its signed distance from the center line, in the
// unit of `halfWidth`. A square cap and a dash end keep their edge.
float nvr_lineEdgeDistance(float beyond, float across, float halfWidth, bool roundCap) {
    return roundCap && beyond > 0.0
        ? halfWidth - length(vec2(beyond, across))
        : halfWidth - abs(across);
}

// Opacity of a fragment `edgeDistance` inside the line's outer edge, fading
// over `blur` in the same unit: MapLibre's line-blur, with its antialiasing
// (line_blur_antialias) already in the edge and in `blur`.
// ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/shaders/glsl/line.fragment.glsl#L25-L26
float nvr_lineBlurAlpha(float edgeDistance, float blur) {
    return blur > 0.0 ? clamp(edgeDistance / blur, 0.0, 1.0) : 1.0;
}
