// A color gradient along a volume line, as MapLibre's line-gradient: stops of
// a progress (0 at the line's first position, 1 at its last, by length) and a
// straight-alpha sRGB color, interpolated linearly between two stops and
// clamped before the first and after the last. See packLineGradient.

#define NVR_LINE_GRADIENT_MAX_STOPS 16

// Stop i's progress is component i % 4 of entry i / 4; they ascend.
uniform vec4 nvr_uLineGradientProgress[NVR_LINE_GRADIENT_MAX_STOPS / 4];
uniform vec4 nvr_uLineGradientColors[NVR_LINE_GRADIENT_MAX_STOPS];
// At least 1.
uniform int nvr_uLineGradientStopCount;
// The line's length, in the meters of its lengths so far.
uniform float nvr_uLineLength;

float nvr_lineGradientStopProgress(int stop) {
    vec4 group = nvr_uLineGradientProgress[stop / 4];
    int component = stop - (stop / 4) * 4;
    return component == 0 ? group.x : component == 1 ? group.y : component == 2 ? group.z : group.w;
}

// The straight-alpha sRGB color at `progress`. Where two stops share a
// progress, the later one's color starts there.
vec4 nvr_lineGradientColor(float progress) {
    vec4 color = nvr_uLineGradientColors[0];
    float from = nvr_lineGradientStopProgress(0);
    for (int i = 1; i < NVR_LINE_GRADIENT_MAX_STOPS; i++) {
        if (i >= nvr_uLineGradientStopCount || progress < from) {
            break;
        }
        float to = nvr_lineGradientStopProgress(i);
        color = to > from
            ? mix(nvr_uLineGradientColors[i - 1], nvr_uLineGradientColors[i], clamp((progress - from) / (to - from), 0.0, 1.0))
            : nvr_uLineGradientColors[i];
        from = to;
    }
    return color;
}
