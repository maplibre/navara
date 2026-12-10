// Evaluates a moving object at the time (nvr_moTimeHigh + nvr_moTimeLow)
// from its samples; the CPU side is `PackedObjects::evaluate` in
// crates/navara_wasm_api/src/moving_object.rs and both follow the same rules.
// Times are seconds since the epoch, each split into an f32 high half and the
// f32 rest, so they keep sub-ms steps over decades.
//
// nvr_moSamples: three texels per sample, (RTE high xyz, time high),
//   (RTE low xyz, time low) and (heading of the segment it starts, 0, 0, 0).
// nvr_moRecords: two texels per object, (first sample, sample count, start
//   high, end high) and (start low, end low, 0, 0); the object is shown for
//   start <= time <= end.
// NVR_MO_SEARCH_STEPS: at least ceil(log2(largest sample count)) + 1.

uniform highp sampler2D nvr_moSamples;
uniform highp sampler2D nvr_moRecords;
uniform highp float nvr_moTimeHigh;
uniform highp float nvr_moTimeLow;
// Always 1.0: keeps the compiler from reassociating the high and low
// differences below into a sum at the magnitude of ECEF or of the time
// (see rte_pars_vertex.glsl).
uniform float nvr_moOne;

vec4 nvr_moTexel(highp sampler2D tex, int index) {
    int width = textureSize(tex, 0).x;
    return texelFetch(tex, ivec2(index % width, index / width), 0);
}

// Seconds from the time shown to a time given as its two halves.
float nvr_moSince(float high, float low) {
    return (high - nvr_moTimeHigh) * nvr_moOne + (low - nvr_moTimeLow);
}

// state0 = (RTE high xyz, 1 when shown, else 0)
// state1 = (RTE low xyz, heading in radians clockwise from north)
void nvr_moEvaluate(int index, out vec4 state0, out vec4 state1) {
    vec4 record0 = nvr_moTexel(nvr_moRecords, index * 2);
    vec4 record1 = nvr_moTexel(nvr_moRecords, index * 2 + 1);
    int first = int(record0.x);
    int count = int(record0.y);
    if (count == 0
        || !(nvr_moSince(record0.z, record1.x) <= 0.0 && nvr_moSince(record0.w, record1.y) >= 0.0)) {
        state0 = vec4(0.0);
        state1 = vec4(0.0);
        return;
    }
    // The last sample at or before the time; sample 0 qualifies since the
    // time is at or after the start.
    int lo = 0;
    int hi = count - 1;
    for (int k = 0; k < NVR_MO_SEARCH_STEPS; k++) {
        if (lo >= hi) break;
        int mid = (lo + hi + 1) / 2;
        int s = (first + mid) * 3;
        if (nvr_moSince(nvr_moTexel(nvr_moSamples, s).w, nvr_moTexel(nvr_moSamples, s + 1).w) <= 0.0) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    int a = (first + lo) * 3;
    vec4 a0 = nvr_moTexel(nvr_moSamples, a);
    vec4 a1 = nvr_moTexel(nvr_moSamples, a + 1);
    float heading = nvr_moTexel(nvr_moSamples, a + 2).x;
    state0 = vec4(a0.xyz, 1.0);
    state1 = vec4(a1.xyz, heading);
    if (lo + 1 >= count) return;
    vec4 b0 = nvr_moTexel(nvr_moSamples, a + 3);
    vec4 b1 = nvr_moTexel(nvr_moSamples, a + 4);
    // Both are within the segment's length of the time shown, so their
    // difference keeps its precision.
    float sinceA = nvr_moSince(a0.w, a1.w);
    float sinceB = nvr_moSince(b0.w, b1.w);
    float u = clamp(-sinceA / (sinceB - sinceA), 0.0, 1.0);
    // The step is formed from small differences and added to the low half,
    // so the high half never takes a rounding of its ~6e6 magnitude.
    vec3 step = (b0.xyz - a0.xyz) * nvr_moOne + (b1.xyz - a1.xyz);
    state1.xyz = a1.xyz + u * step;
}
