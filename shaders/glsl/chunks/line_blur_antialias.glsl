// MapLibre's antialiasing for a blurred line: the line reaches half of it past
// its width on each side and fades over its blur plus it. `pixel` is one pixel
// in the unit of `width` and `blur`; a line without blur or width gets none.
// ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/shaders/glsl/line.vertex.glsl#L46-L68
// ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/shaders/glsl/line.fragment.glsl#L25-L26
float nvr_lineBlurAntialias(float blur, float width, float pixel) {
    return blur > 0.0 && width > 0.0 ? pixel : 0.0;
}
