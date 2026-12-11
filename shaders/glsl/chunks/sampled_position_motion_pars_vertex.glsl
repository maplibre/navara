// MotionShader.vertex of sampledPositions: an object's pose read from the
// evaluation pass's targets, or evaluated here under NVR_MO_DIRECT, where
// float render targets are missing.

#ifdef NVR_MO_DIRECT
    #include "moving_object_pars.glsl"
#else
    uniform highp sampler2D nvr_moState0;
    uniform highp sampler2D nvr_moState1;
#endif
// 1: face the heading of the segment; 0: face nvr_moFixedHeading.
uniform float nvr_moHeadingMode;
// Radians clockwise from north.
uniform float nvr_moFixedHeading;

bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    vec4 state0;
    vec4 state1;
#ifdef NVR_MO_DIRECT
    nvr_moEvaluate(object, state0, state1);
#else
    int width = textureSize(nvr_moState0, 0).x;
    ivec2 coord = ivec2(object % width, object / width);
    state0 = texelFetch(nvr_moState0, coord, 0);
    state1 = texelFetch(nvr_moState1, coord, 0);
#endif
    positionHigh = state0.xyz;
    positionLow = state1.xyz;
    // Up is the WGS84 ellipsoid normal (a^2 and b^2 below).
    vec3 p = positionHigh + positionLow;
    vec3 up = normalize(vec3(p.xy / 40680631590769.0, p.z / 40408299984661.445));
    // At a pole the position has no longitude; east is that of longitude 0.
    vec3 east = length(up.xy) > 0.0 ? normalize(vec3(-up.y, up.x, 0.0)) : vec3(0.0, 1.0, 0.0);
    vec3 north = cross(up, east);
    float heading = nvr_moHeadingMode > 0.5 ? state1.w : nvr_moFixedHeading;
    vec3 ahead = north * cos(heading) + east * sin(heading);
    axes = mat3(cross(up, ahead), up, ahead);
    return state0.w > 0.5;
}
