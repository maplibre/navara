// Ref: https://github.com/CesiumGS/cesium/blob/165e0fb4fcc9a448b15de6a2df46db23c71fffda/packages/engine/Source/Shaders/PolylineShadowVolumeVS.glsl

#include chunks/branchFreeTernary;
#include chunks/metersPerPixel;
#include chunks/horizon_culling_pars_vertex;

#ifndef USE_RTE
    #error "A volume polyline needs USE_RTE"
#endif

// `position` is a corner of the box that every segment is drawn with. x: 0 at
// the segment's start and 1 at its end, y: height above the segment in meters
// (1 on the top of a ground line, otherwise 0), z: 1 on the right side of the
// line and -1 on the left. Every other attribute is per instance, a segment.

in float attrBatchId;

#include chunks/show_pars_vertex;

uniform vec3 u_cameraPositionHigh;
uniform vec3 u_cameraPositionLow;
// Always 1.0; see chunks/rte_pars_vertex.glsl.
uniform float u_rteOne;
uniform mat4 modelViewMatrixRTE;

in vec3 start_3d_high;
in vec3 start_3d_low;
in vec3 end_3d_high;
in vec3 end_3d_low;

// xyz: start plane normal, w: high part of the length so far along the line.
in vec4 start_normal_and_length_high;
// xyz: end plane normal, w: segment length.
in vec4 end_normal_and_segment_length;
// xyz: right plane normal, w: low part of the length so far along the line.
in vec4 right_normal_and_line_length;

#include <common>
#include <color_pars_vertex>
#include <shadowmap_pars_vertex>
#include <logdepthbuf_pars_vertex>
#include chunks/batch_texture_pars_vertex;

uniform vec3 minMaxHeightAndWidth;
uniform vec3 viewportAndPixelRatio;
uniform vec2 frustumNearFar;
uniform vec4 frustumRatio;
uniform float maxWidth;
uniform float uAddHeight;

flat out vec4 v_startPlaneNormalEcAndHalfWidth;
flat out vec3 v_endPlaneNormalEc;
flat out vec4 v_rightPlaneEC;
flat out float v_startPlaneOffsetEc;
flat out float v_endPlaneOffsetEc;
out vec3 vViewPosition;
flat out float nvr_vBatchId;
out vec3 vNormal;

#if defined(NVR_LINE_BLUR) || defined(USE_BATCH_LINE_BLUR)
#include chunks/line_blur_antialias;
uniform float uLineBlur;
#endif
#ifdef USE_BATCH_LINE_BLUR
// The line's blur in pixels.
flat out float nvr_vLineBlur;
#endif

#if defined(NVR_LINE_DASH) || defined(USE_BATCH_LINE_DASH)
    #define NVR_USE_LINE_DASH
#endif
#if defined(NVR_USE_LINE_DASH) || defined(NVR_LINE_GRADIENT)
    // A dash pattern or a gradient reads the segment's place along the line.
    #define NVR_USE_LINE_LENGTH
#endif
#ifdef NVR_USE_LINE_LENGTH
// x: segment length, y/z: high/low part of the length so far along the line
// at the segment start (meters), w: atlas row of the dash pattern (the solid
// row 0 without one).
flat out vec4 nvr_vLineDash;
// Converts a distance from the start (x) / end (y) plane into a distance
// along the segment: the planes are miter planes, not perpendicular to it.
flat out vec2 nvr_vLineDashPlaneScale;
#endif

#ifdef NVR_LINE_GRADIENT
// The progress along the whole line at the segment's start (x) and end (y).
in vec2 nvr_lineProgress;
flat out vec2 nvr_vLineProgress;
#endif

#ifdef NVR_USE_LINE_DASH
uniform float uLineDashRow;
// Height range of the terrain under a ground line; minMaxHeightAndWidth also
// covers the volume's allowance for the curvature.
uniform vec2 nvr_uGroundHeightRange;
// This segment's entry in the line's segment table (the geometry's
// line_segments).
flat out float nvr_vLineDashSegment;
// x: height above the line's positions at which the dash pattern measures the
// line's width, y: how far from that height the volume reaches.
flat out vec2 nvr_vLineDashLift;
#endif


void main() {
    // Horizon culling per segment: collapse only when BOTH endpoints are
    // beyond the ellipsoidal horizon. All corners of a segment share
    // start/end, so the test cannot split a primitive. Testing the corner's
    // own position instead would collapse one end of a horizon-crossing
    // segment and distort it. Must run before any flat varying is written,
    // and all corners of the segment return together.
    vec3 segmentStartAbs = start_3d_high + start_3d_low;
    vec3 segmentEndAbs = end_3d_high + end_3d_low;
    if (nvr_horizon_culled(segmentStartAbs, cameraPosition)
        && nvr_horizon_culled(segmentEndAbs, cameraPosition)) {
        vHorizonCulled = 1;
        gl_Position = vec4(0.0);
        return;
    }
    vHorizonCulled = 0;

    bool atStart = position.x < 0.5;

    // The u_rteOne (== 1.0) factors are load-bearing: see chunks/rte_pars_vertex.glsl.
    vec3 startCameraRelative = (start_3d_high - u_cameraPositionHigh) * u_rteOne
        + (start_3d_low - u_cameraPositionLow);
    vec3 endCameraRelative = (end_3d_high - u_cameraPositionHigh) * u_rteOne
        + (end_3d_low - u_cameraPositionLow);

    vec3 up = normalize(nvr_branchFreeTernary(atStart, segmentStartAbs, segmentEndAbs));
    // The corner relative to the camera.
    vec3 transformed = nvr_branchFreeTernary(atStart, startCameraRelative, endCameraRelative)
        + up * position.y;

    #include <color_vertex>

    #include chunks/height_vertex;
    #include chunks/line_width_vertex;
    #ifdef USE_BATCH_LINE_DASH
        float nvr_batchLineDash = 0.0;
    #endif

    #include chunks/batch_texture_vertex;

    #ifdef USE_BATCH_LINE_BLUR
        // Negative batchLineBlur follows the material's blur.
        nvr_vLineBlur = batchLineBlur >= 0.0 ? batchLineBlur : uLineBlur;
    #endif

    #ifdef NVR_USE_LINE_LENGTH
        nvr_vLineDash.x = end_normal_and_segment_length.w;
        nvr_vLineDash.y = start_normal_and_length_high.w;
        nvr_vLineDash.z = right_normal_and_line_length.w;
        #if defined(USE_BATCH_LINE_DASH)
            nvr_vLineDash.w = nvr_batchLineDash;
        #elif defined(NVR_LINE_DASH)
            nvr_vLineDash.w = uLineDashRow;
        #else
            nvr_vLineDash.w = 0.0;
        #endif
    #endif
    #ifdef NVR_LINE_GRADIENT
        nvr_vLineProgress = nvr_lineProgress;
    #endif

    vec3 ecStart = (modelViewMatrixRTE * vec4(startCameraRelative, 1.0)).xyz;
    vec3 ecEnd = (modelViewMatrixRTE * vec4(endCameraRelative, 1.0)).xyz;
    vec3 offset = ecEnd - ecStart;

    nvr_vBatchId = attrBatchId;

    vec3 forwardDirectionEC = normalize(offset);

    // start plane
    vec4 startPlaneEC;
    startPlaneEC.xyz = mat3(modelViewMatrixRTE) * start_normal_and_length_high.xyz;
    startPlaneEC.w = -dot(startPlaneEC.xyz, ecStart);

    // end plane
    vec4 endPlaneEC;
    endPlaneEC.xyz = mat3(modelViewMatrixRTE) * end_normal_and_segment_length.xyz;
    endPlaneEC.w = -dot(endPlaneEC.xyz, ecEnd);

    // Right plane
    v_rightPlaneEC.xyz = mat3(modelViewMatrixRTE) * right_normal_and_line_length.xyz;
    v_rightPlaneEC.w = -dot(v_rightPlaneEC.xyz, ecStart);

    #ifdef NVR_USE_LINE_LENGTH
        nvr_vLineDashPlaneScale = vec2(
            1.0 / dot(startPlaneEC.xyz, forwardDirectionEC),
            -1.0 / dot(endPlaneEC.xyz, forwardDirectionEC)
        );
    #endif
    #ifdef NVR_USE_LINE_DASH
        // An instance is a segment.
        nvr_vLineDashSegment = float(gl_InstanceID);
        #ifdef NVR_GROUND_POLYLINE
            // The positions lie on the ellipsoid; the ground is somewhere in
            // the terrain's height range.
            nvr_vLineDashLift = vec2(
                0.5 * (nvr_uGroundHeightRange.x + nvr_uGroundHeightRange.y),
                0.5 * abs(nvr_uGroundHeightRange.y - nvr_uGroundHeightRange.x)
            );
        #else
            nvr_vLineDashLift = vec2(
                addHeight,
                max(abs(minMaxHeightAndWidth.x), abs(minMaxHeightAndWidth.y))
            );
        #endif
    #endif

    vec4 positionEC = modelViewMatrixRTE * vec4(transformed, 1.0);

    vec3 planeDirection = nvr_branchFreeTernary(atStart, startPlaneEC.xyz, endPlaneEC.xyz);
    vec3 upOrDown = normalize(cross(v_rightPlaneEC.xyz, planeDirection)); // Points "up" for start plane, "down" at end plane.
    vec3 normalEC = normalize(cross(planeDirection, upOrDown));           // In practice, the opposite seems to work too.

    // Extrudes height. The cross products run along the wall's vertical, up or
    // down with the side a broken miter turns the plane to.
    vec3 heightNormal = normalize(nvr_branchFreeTernary(atStart, cross(v_rightPlaneEC.xyz, startPlaneEC.xyz), cross(endPlaneEC.xyz, v_rightPlaneEC.xyz)));
    heightNormal *= sign(dot(heightNormal, mat3(modelViewMatrixRTE) * up));
    bool isTop = position.y > 0.5;
    positionEC.xyz += heightNormal * nvr_branchFreeTernary(isTop, minMaxHeightAndWidth.y, minMaxHeightAndWidth.x);

    // Apply per-feature height offset from batch texture or uniform
    positionEC.xyz += heightNormal * addHeight;

    vec3 transformedNormal = vec3( heightNormal );

	#include <normal_vertex>
 
    // Use batchLineWidth when >= 0.0, otherwise fall back to default width.
    // Negative batchLineWidth indicates "use default width from minMaxHeightAndWidth.z"
    #ifdef USE_BATCH_LINE_WIDTH
        float lineWidth = batchLineWidth >= 0.0 ? batchLineWidth : minMaxHeightAndWidth.z;
    #else
        float lineWidth = minMaxHeightAndWidth.z;
    #endif

    v_startPlaneNormalEcAndHalfWidth.xyz = startPlaneEC.xyz;
    v_startPlaneNormalEcAndHalfWidth.w = lineWidth * 0.5;

    #if defined(NVR_LINE_BLUR) || defined(USE_BATCH_LINE_BLUR)
        // A blurred line reaches half a device pixel past its width on each
        // side; the fragment shader fades it out.
        #ifdef USE_BATCH_LINE_BLUR
            float nvrBlur = nvr_vLineBlur;
        #else
            float nvrBlur = uLineBlur;
        #endif
        lineWidth += nvr_lineBlurAntialias(nvrBlur, lineWidth, 1.0 / viewportAndPixelRatio.z);
    #endif

    v_endPlaneNormalEc.xyz = endPlaneEC.xyz;

    // Pass pre-computed plane offsets to avoid recomputation error in fragment shader
    v_startPlaneOffsetEc = startPlaneEC.w;
    v_endPlaneOffsetEc = endPlaneEC.w;

    lineWidth = lineWidth * max(0.0, nvr_metersPerPixel(positionEC, viewportAndPixelRatio, frustumNearFar, frustumRatio)); // lineWidth = distance to push along R
    // Clamp the width with maxWidth to reduce fragment shader overdraw.
    lineWidth = min(lineWidth, maxWidth);

    // Extend shadow volume past each end to cover the concave-side gap at joints.
    // The fragment shader's miter plane test preserves the clean miter boundary.
    float forwardPush = lineWidth * 0.5;
    float pushDirection = nvr_branchFreeTernary(atStart, -1.0, 1.0);
    positionEC.xyz += pushDirection * forwardPush * forwardDirectionEC;

    lineWidth = lineWidth / dot(normalEC, v_rightPlaneEC.xyz); // lineWidth = distance to push along N
    #ifndef NVR_GROUND_POLYLINE
        // Without the ground test nothing cuts the volume back to the line
        // width, so each side goes out half of it. The ground volume keeps
        // the full push, and its fragment test cuts it back.
        lineWidth *= 0.5;
    #endif

    normalEC *= position.z;

    positionEC.xyz += lineWidth * normalEC;
    gl_Position = projectionMatrix * positionEC;
    #include <logdepthbuf_vertex>
    #ifdef NVR_GROUND_POLYLINE
        // The volume can reach thousands of kilometres below the ground over
        // a wide extent, and the faces it draws are the far ones. Clamped to
        // the far plane they still cover the ground, and the fragment shader
        // writes the ground's depth.
        #ifdef USE_REVERSED_DEPTH_BUFFER
            gl_Position.z = max(gl_Position.z, 0.0);
        #else
            gl_Position.z = min(gl_Position.z, gl_Position.w);
        #endif
    #endif
    vViewPosition = -positionEC.xyz;

    // Alias for three's chunk convention: the CSM view-space shadow patch
    // (applyViewSpaceShadowReceive) requires `mvPosition` in scope at
    // #include <shadowmap_vertex>.
    vec4 mvPosition = positionEC;

    #include <worldpos_vertex>
    #include <shadowmap_vertex>
}
