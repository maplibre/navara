#include chunks/pick;
#include chunks/planeDistance;
#include chunks/metersPerPixel;

#include <common>
#include <packing>
#include <color_pars_fragment>

#include <lights_pars_begin>
#include <lights_lambert_pars_fragment>
#include <shadowmap_pars_fragment>
#include <logdepthbuf_pars_fragment>

uniform vec3 color;
uniform float uOpacity;
uniform float nvr_uPickable;

flat in float nvr_vBatchId;
flat in vec4 v_startPlaneNormalEcAndHalfWidth;
flat in vec3 v_endPlaneNormalEc;
flat in float v_startPlaneOffsetEc;
flat in float v_endPlaneOffsetEc;
in vec3 vNormal;

#if defined(NVR_LINE_DASH) || defined(USE_BATCH_LINE_DASH)
    #define NVR_USE_LINE_DASH
#endif
#if defined(NVR_USE_LINE_DASH) || defined(NVR_LINE_GRADIENT)
    // A dash pattern or a gradient reads the fragment's place along the line.
    #define NVR_USE_LINE_LENGTH
    flat in vec4 nvr_vLineDash;
    flat in vec2 nvr_vLineDashPlaneScale;
#endif

#if defined(NVR_LINE_BLUR) || defined(USE_BATCH_LINE_BLUR)
    #define NVR_USE_LINE_BLUR
    #include chunks/line_blur_pars_fragment;
    #ifdef USE_BATCH_LINE_BLUR
        flat in float nvr_vLineBlur;
    #else
        uniform float uLineBlur;
    #endif
#endif

#ifdef NVR_LINE_GRADIENT
    #include chunks/line_gradient_pars_fragment;
    // The progress along the whole line at the segment's start (x) and end (y).
    flat in vec2 nvr_vLineProgress;
#endif

#if defined(NVR_USE_LINE_BLUR) || defined(NVR_LINE_GRADIENT)
    // The line's opacity fades: toward a blurred edge, or along a gradient.
    #define NVR_USE_LINE_FADE
#endif

#if defined(NVR_GROUND_POLYLINE) || defined(NVR_USE_LINE_DASH) || defined(NVR_USE_LINE_BLUR)
    flat in vec4 v_rightPlaneEC;
    uniform float maxWidth;
    uniform vec3 viewportAndPixelRatio;
    uniform vec2 frustumNearFar;
    uniform vec4 frustumRatio;

    // At `depth` meters in front of the eye: x, meters per pixel; y, half the
    // line's width in meters, widened by half of `antialiasPixels` and
    // clamped to maxWidth like the volume the vertex shader builds.
    vec2 nvr_lineScaleAtDepth(float depth, float antialiasPixels) {
        float metersPerPixel = nvr_metersPerPixel(vec4(0.0, 0.0, -depth, 1.0), viewportAndPixelRatio, frustumNearFar, frustumRatio);
        return vec2(metersPerPixel, min((v_startPlaneNormalEcAndHalfWidth.w + 0.5 * antialiasPixels) * metersPerPixel, 0.5 * maxWidth));
    }

    // The same at an eye-space point.
    vec2 nvr_lineScaleAt(vec3 pointEc, float antialiasPixels) {
        return nvr_lineScaleAtDepth(-pointEc.z, antialiasPixels);
    }

    // The line's width in meters at `depth` meters in front of the eye.
    float nvr_lineWidthAtDepth(float depth) {
        return 2.0 * nvr_lineScaleAtDepth(depth, 0.0).y;
    }

    // The line's width in meters at an eye-space point.
    float nvr_lineWidthAt(vec3 pointEc) {
        return nvr_lineWidthAtDepth(-pointEc.z);
    }
#endif

#ifdef NVR_USE_LINE_DASH
    #include chunks/line_dash_pars_fragment;
    flat in float nvr_vLineDashSegment;
    flat in vec2 nvr_vLineDashLift;
    uniform sampler2D tLineDashSegments;
    // Volume polylines are always built for RTE, which the segment table
    // relies on.
    #ifndef USE_RTE
        #error "A dashed volume polyline needs USE_RTE"
    #endif
    uniform mat4 modelViewMatrixRTE;
    uniform vec3 u_cameraPositionHigh;
    uniform vec3 u_cameraPositionLow;
    // Always 1.0; see chunks/rte_pars_vertex.glsl.
    uniform float u_rteOne;

    vec4 nvr_lineDashSegmentTexel(int index) {
        int width = textureSize(tLineDashSegments, 0).x;
        return texelFetch(tLineDashSegments, ivec2(index % width, index / width), 0);
    }

    // Number of segments before a segment in its line, from its position in
    // the line; see append_line_segment.
    int nvr_lineDashSegmentsBefore(float positionInLine) {
        return int(positionInLine < 0.0 ? -positionInLine - 0.5 : positionInLine + 0.5);
    }

    // How far the length `lengthHigh + lengthLow` lies past the start of
    // `segment`.
    float nvr_lineDashPastSegmentStart(int segment, float lengthHigh, float lengthLow) {
        return (lengthHigh - nvr_lineDashSegmentTexel(segment * 3).w)
            + (lengthLow - nvr_lineDashSegmentTexel(segment * 3 + 1).w);
    }

    // Eye-space point of the line where its length is `lengthHigh +
    // lengthLow`, at most this segment's end, lifted by nvr_vLineDashLift.x.
    // It is read from the segment table, never from this fragment's own
    // varyings, so that every fragment asking about one length gets one point,
    // whichever segment it lies in.
    vec3 nvr_lineDashPointAt(float lengthHigh, float lengthLow) {
        int segment = int(nvr_vLineDashSegment + 0.5);
        // Search the line's segments up to this one for the last starting at
        // or before the length; their lengths so far increase. Before the
        // line's first segment, extrapolate it.
        if ((lengthHigh - nvr_vLineDash.y) + (lengthLow - nvr_vLineDash.z) < 0.0) {
            int high = segment - 1;
            int low = segment - nvr_lineDashSegmentsBefore(nvr_lineDashSegmentTexel(segment * 3 + 2).w);
            // A float holds segment indices exactly up to 2^24.
            for (int i = 0; i < 24; i++) {
                if (low >= high) {
                    break;
                }
                int middle = (low + high + 1) / 2;
                if (nvr_lineDashPastSegmentStart(middle, lengthHigh, lengthLow) >= 0.0) {
                    low = middle;
                } else {
                    high = middle - 1;
                }
            }
            segment = low;
        }
        vec4 start = nvr_lineDashSegmentTexel(segment * 3);
        vec4 startLow = nvr_lineDashSegmentTexel(segment * 3 + 1);
        // Volume polylines have no zero-length segments: the geometry builder
        // drops a position within a millimeter of the previous one.
        vec3 offset = nvr_lineDashSegmentTexel(segment * 3 + 2).xyz;
        float t = ((lengthHigh - start.w) + (lengthLow - startLow.w)) / length(offset);
        vec3 up = normalize(start.xyz + startLow.xyz);
        vec3 relative = (start.xyz - u_cameraPositionHigh) * u_rteOne
            + (startLow.xyz - u_cameraPositionLow)
            + offset * t + up * nvr_vLineDashLift.x;
        return (modelViewMatrixRTE * vec4(relative, 1.0)).xyz;
    }

    // Whether this segment starts (x) / ends (y) an open line. A closed ring
    // has no ends.
    bvec2 nvr_lineDashSegmentEnds() {
        int segment = int(nvr_vLineDashSegment + 0.5);
        float positionInLine = nvr_lineDashSegmentTexel(segment * 3 + 2).w;
        if (positionInLine < 0.0) {
            return bvec2(false);
        }
        // The line ends where the next entry starts another line, or where the
        // table does.
        int next = (segment + 1) * 3 + 2;
        ivec2 size = textureSize(tLineDashSegments, 0);
        return bvec2(
            positionInLine == 0.0,
            next >= size.x * size.y || nvr_lineDashSegmentTexel(next).w <= 0.0
        );
    }

    // Whether a fragment `fromStart` / `toEnd` meters from the segment's start
    // / end plane along it (negative past the plane) and `across` from the
    // center line lies in the line, counting the round or square cap at the
    // line's own ends.
    bool nvr_lineDashKeepsEnds(float fromStart, float toEnd, float across, float halfWidth) {
        float beyond = max(-fromStart, -toEnd);
        if (beyond <= 0.0) {
            return true;
        }
        int row = int(nvr_vLineDash.w + 0.5);
        int cap = row > 0 ? int(texelFetch(tLineDashAtlas, ivec2(0, row), 0).z + 0.5) : NVR_LINE_CAP_BUTT;
        if (cap == NVR_LINE_CAP_BUTT || beyond > halfWidth) {
            return false;
        }
        bvec2 ends = nvr_lineDashSegmentEnds();
        bool lineEnds = fromStart < 0.0 ? ends.x : ends.y;
        return lineEnds && (cap == NVR_LINE_CAP_SQUARE || length(vec2(beyond, across)) <= halfWidth);
    }
#endif

#ifdef NVR_GROUND_POLYLINE
    #include chunks/globe_depth_pars_fragment;
    #include chunks/ground_shadow_coord_pars_fragment;

    uniform mat4 inverseProjectionMatrix;
    #ifdef NVR_GROUND_POLYLINE_NORMALS
        uniform sampler2D tGlobeNormal;
    #endif

    // Eye-space globe position on the view ray through `ndcXy`.
    vec3 nvr_groundPositionEc(vec2 ndcXy, float depth) {
        vec4 nearPoint = inverseProjectionMatrix * vec4(ndcXy, -1.0, 1.0);
        vec3 nearPointEc = nearPoint.xyz / nearPoint.w;
        return nearPointEc * (nvr_viewDistanceAtDepth(depth) / -nearPointEc.z);
    }
#endif

#include chunks/show_pars_fragment;

#include chunks/gbuffer_pars_fragment;

#ifdef USE_SELECTIVE_EFFECT
    uniform float uEffectIdsMask;
    uniform vec3 uEmissiveColor;
    uniform float uEmissiveIntensity;
#endif

void main() {
    #include chunks/show_fragment;

#ifdef NVR_USE_LINE_BLUR
    #ifdef USE_BATCH_LINE_BLUR
        float nvrBlurPixels = nvr_vLineBlur;
    #else
        float nvrBlurPixels = uLineBlur;
    #endif
    // One device pixel, as the vertex shader widens the volume by.
    float nvrAntialiasPixels = nvr_lineBlurAntialias(
        nvrBlurPixels, v_startPlaneNormalEcAndHalfWidth.w, 1.0 / viewportAndPixelRatio.z
    );
#else
    float nvrAntialiasPixels = 0.0;
#endif

#ifdef NVR_GROUND_POLYLINE
    // Keep the fragment only where the ground point lies within half a line
    // width of the segment, between its miter planes.
    vec2 nvrGroundUv = gl_FragCoord.xy / vec2(textureSize(tGlobeDepth, 0));
    float nvrGroundDepth = nvr_readDepthCopy(tGlobeDepth, nvrGroundUv);
    // Sky: no ground under this fragment.
    if (nvr_isFarDepth(nvrGroundDepth)) {
        discard;
    }

    vec3 positionEc = nvr_groundPositionEc(nvrGroundUv * 2.0 - 1.0, nvrGroundDepth);

#ifdef NVR_GROUND_POLYLINE_NORMALS
    vec3 nvrGroundNormal = normalize(unpackVec2ToNormal(texture2D(
        tGlobeNormal, gl_FragCoord.xy / vec2(textureSize(tGlobeNormal, 0))
    ).xy));
#endif

    // Clamped to maxWidth like the volume, whose forward push only reaches
    // half the clamped width past each end.
    vec2 nvrGroundScale = nvr_lineScaleAt(positionEc, nvrAntialiasPixels);
    float nvrHalfWidth = nvrGroundScale.y;
    float nvrAcross = nvr_planeDistance(v_rightPlaneEC, positionEc);
    float nvrFromStart = nvr_planeDistance(v_startPlaneNormalEcAndHalfWidth.xyz, v_startPlaneOffsetEc, positionEc);
    float nvrToEnd = nvr_planeDistance(v_endPlaneNormalEc, v_endPlaneOffsetEc, positionEc);
    if (abs(nvrAcross) > nvrHalfWidth
#ifdef NVR_USE_LINE_DASH
        || !nvr_lineDashKeepsEnds(
            nvr_vLineDashPlaneScale.x * nvrFromStart,
            nvr_vLineDashPlaneScale.y * nvrToEnd,
            nvrAcross,
            nvrHalfWidth
        )
#else
        || nvrFromStart < 0.0 || nvrToEnd < 0.0
#endif
    ) {
        discard;
    }

    // Depth-test at the ground point so geometry in front of it occludes the
    // line, nudged toward the camera past the copy's rounding.
    gl_FragDepth = nvr_depthTowardCamera(nvrGroundDepth);

    vec3 nvrGroundViewPosition = -positionEc;
#ifdef NVR_GROUND_POLYLINE_NORMALS
    vec3 nvrGroundShadowNormal = nvrGroundNormal;
#else
    vec3 nvrGroundShadowNormal = normalize(vNormal);
#endif
    #include chunks/ground_shadow_coord_fragment;
#else
    // The vertex shader pushes each segment past both ends to cover joint
    // gaps; clip it back to the start/end planes (both face into the segment)
    // so adjacent segments meet on their shared miter plane.
    vec3 positionEc = -vViewPosition;
    float nvrFromStart = nvr_planeDistance(v_startPlaneNormalEcAndHalfWidth.xyz, v_startPlaneOffsetEc, positionEc);
    float nvrToEnd = nvr_planeDistance(v_endPlaneNormalEc, v_endPlaneOffsetEc, positionEc);
#if defined(NVR_USE_LINE_DASH) || defined(NVR_USE_LINE_BLUR)
    float nvrAcross = nvr_planeDistance(v_rightPlaneEC, positionEc);
#endif
#ifdef NVR_USE_LINE_DASH
    // The scale at the fragment, where the round cap is tested.
    vec2 nvrFragmentScale = nvr_lineScaleAt(positionEc, nvrAntialiasPixels);
    if (!nvr_lineDashKeepsEnds(
            nvr_vLineDashPlaneScale.x * nvrFromStart,
            nvr_vLineDashPlaneScale.y * nvrToEnd,
            nvrAcross,
            nvrFragmentScale.y
        )) {
        discard;
    }
#else
    if (nvrFromStart < 0.0 || nvrToEnd < 0.0) {
        discard;
    }
#endif
    // The same depth as the rest of the scene, so the line can be
    // depth-tested against it.
    #include <logdepthbuf_fragment>
#endif

#ifdef NVR_USE_LINE_LENGTH
    // Both planes face into the segment, so the distances to them along the
    // segment split it at the fragment. Past a plane, in a cap at the line's
    // own end, the distance along the segment runs past it too.
    float nvrSegmentFromStart = nvr_vLineDashPlaneScale.x * nvrFromStart;
    float nvrSegmentToEnd = nvr_vLineDashPlaneScale.y * nvrToEnd;
    float nvrAlongSegment = nvr_vLineDash.x * nvrSegmentFromStart / (nvrSegmentFromStart + nvrSegmentToEnd);
#endif

#ifdef NVR_USE_LINE_BLUR
    float nvrBeyondLineEnd = 0.0;
    bool nvrRoundCap = false;
    #ifdef NVR_USE_LINE_DASH
        // Only a row other than 0 gives the line a cap, and a kept fragment
        // lies past a plane only in the cap at the line's own end.
        int nvrCapRow = int(nvr_vLineDash.w + 0.5);
        if (nvrCapRow > 0) {
            nvrRoundCap = nvr_lineDashRound(nvrCapRow);
            nvrBeyondLineEnd = max(-nvrSegmentFromStart, -nvrSegmentToEnd);
        }
    #endif
    // How far inside the line's cut the fragment lies, in pixels, so that the
    // fade ends where the line is cut.
    #ifdef NVR_GROUND_POLYLINE
        // The ground test above cuts the sides and the caps.
        float nvrHalfWidthPixels = nvrHalfWidth / nvrGroundScale.x;
        float nvrEdgePixels = nvr_lineEdgeDistance(nvrBeyondLineEnd, nvrAcross, nvrHalfWidth, nvrRoundCap) / nvrGroundScale.x;
    #else
        // The volume's sides follow the width at the center line.
        vec3 nvrCenterEc = positionEc - v_rightPlaneEC.xyz * nvrAcross;
        vec2 nvrCenterScale = nvr_lineScaleAt(nvrCenterEc, 0.0);
        float nvrOutset = nvr_lineScaleAt(nvrCenterEc, nvrAntialiasPixels).y;
        float nvrHalfWidthPixels = nvrOutset / nvrCenterScale.x;
        bool nvrInRoundCap = nvrRoundCap && nvrBeyondLineEnd > 0.0;
        float nvrEdgePixels = nvr_lineEdgeDistance(nvrBeyondLineEnd, nvrAcross, nvrOutset, nvrInRoundCap)
            / nvrCenterScale.x;
        #ifdef NVR_USE_LINE_DASH
            if (nvrInRoundCap) {
                // The round cap's test above takes the width at the fragment.
                // In perspective the two differ, and the fade ends at the
                // nearer.
                nvrEdgePixels = min(
                    nvrEdgePixels,
                    nvr_lineEdgeDistance(nvrBeyondLineEnd, nvrAcross, nvrFragmentScale.y, true) / nvrFragmentScale.x
                );
            }
        #endif
    #endif
    float nvrBlurFade = nvrBlurPixels + nvrAntialiasPixels;
    float nvrLineBlurAlpha = nvr_lineBlurAlpha(nvrEdgePixels, nvrBlurFade);
    // Whether the line covers the pixel enough to stand for the surface
    // there: the pixel reaches where the line has half of its own peak
    // coverage, (half width + antialiasing / 2) / (blur + antialiasing) when
    // that is below 1.
    bool nvrLineBlurCovers = nvrBlurPixels <= 0.0
        || nvrEdgePixels >= 0.5 * min(nvrHalfWidthPixels, nvrBlurFade) - 0.5;
#endif

#ifdef NVR_LINE_GRADIENT
    // The fragment's progress along the line: the segment's, at the
    // fragment's place along it. Past the line's ends, in a cap, it clamps, so
    // the cap takes the end's color.
    vec4 nvrGradientColor = nvr_lineGradientColor(
        nvr_vLineProgress.x + (nvr_vLineProgress.y - nvr_vLineProgress.x) * nvrAlongSegment / nvr_vLineDash.x
    );
    // Where the gradient fades the line out, it draws nothing, as a dash gap:
    // no color, and no depth to hide what lies behind. It still picks.
    if (nvrGradientColor.a < NVR_LINE_GRADIENT_HIDDEN_ALPHA && nvr_uPickable <= 0.0) {
        discard;
    }
#endif

#ifdef NVR_USE_LINE_FADE
    // What is left of the line's opacity, and whether the fragment stands for
    // the line's surface in the G-buffer.
    float nvrLineFade = 1.0;
    bool nvrLineCovers = true;
    #ifdef NVR_USE_LINE_BLUR
        nvrLineFade *= nvrLineBlurAlpha;
        nvrLineCovers = nvrLineBlurCovers;
    #endif
    #ifdef NVR_LINE_GRADIENT
        nvrLineFade *= nvrGradientColor.a;
        // Below half its opacity, a stretch of the gradient is too faint to
        // stand for a surface, as a blurred edge is.
        nvrLineCovers = nvrLineCovers && nvrGradientColor.a >= 0.5;
    #endif
#endif

#ifdef NVR_USE_LINE_DASH
    // Row 0 is a solid line. Gaps stay pickable.
    int nvr_lineDashRow = int(nvr_vLineDash.w + 0.5);
    if (nvr_lineDashRow > 0 && nvr_uPickable <= 0.0) {
        // A square cap past the line's end takes the pattern at the end; a
        // round one shows the round dashes reaching past the end.
        float nvr_alongSegment = nvrAlongSegment;
        if (!nvr_lineDashRound(nvr_lineDashRow)) {
            nvr_alongSegment = clamp(nvr_alongSegment, 0.0, nvr_vLineDash.x);
        }
        float nvr_across = nvrAcross;
    #if defined(NVR_USE_LINE_BLUR) && !defined(NVR_GROUND_POLYLINE)
        vec3 nvr_centerEc = nvrCenterEc;
        float nvr_lineWidth = 2.0 * nvrCenterScale.y;
    #else
        vec3 nvr_centerEc = positionEc - v_rightPlaneEC.xyz * nvr_across;
        float nvr_lineWidth = nvr_lineWidthAt(nvr_centerEc);
    #endif
        float nvr_periodWidths = texelFetch(tLineDashAtlas, ivec2(0, nvr_lineDashRow), 0).x;

        // The pattern is laid out in a unit of a power of two meters, the
        // line width rounded up. The power is chosen per period from the
        // width at the period's start, never per fragment: every fragment of
        // a dash then draws it at one size, and the size changes only between
        // periods. Search from two powers above this fragment's own, coarsest
        // first, so that fragments sharing a period also share the search.
        // The period's start comes from the segment table, so fragments of
        // one period agree on it across segments too. It lies within one
        // period along the line and within nvr_vLineDashLift.y of the lift,
        // and the width grows with the depth: where that bounds the width at
        // the start to one side of the test, the table is not read.
        float nvr_depth = -nvr_centerEc.z;
        int nvr_unitLog2 = int(ceil(log2(nvr_lineWidth))) + 2;
        for (int i = 0; i < 3; i++) {
            float nvr_minPeriodStartWidth = exp2(float(nvr_unitLog2 - 1));
            float nvr_reach = 1.01 * (nvr_periodWidths * exp2(float(nvr_unitLog2)) + nvr_vLineDashLift.y + nvr_lineWidth)
                + 1.0e-4 * nvr_depth;
            if (nvr_lineWidthAtDepth(nvr_depth + nvr_reach) <= nvr_minPeriodStartWidth) {
                nvr_unitLog2 -= 1;
                continue;
            }
            if (nvr_lineWidthAtDepth(nvr_depth - nvr_reach) > nvr_minPeriodStartWidth) {
                break;
            }
            float nvr_toPeriodStart = -nvr_lineDashPhase(
                nvr_lineDashRow,
                nvr_vLineDash.y,
                nvr_vLineDash.z + nvr_alongSegment,
                NVR_LINE_LENGTH_HIGH_STEP_LOG2,
                nvr_unitLog2
            ) * nvr_periodWidths * exp2(float(nvr_unitLog2));
            float nvr_periodStartWidth = nvr_lineWidthAt(nvr_lineDashPointAt(
                nvr_vLineDash.y,
                nvr_vLineDash.z + nvr_alongSegment + nvr_toPeriodStart
            ));
            if (nvr_periodStartWidth > nvr_minPeriodStartWidth) {
                break;
            }
            nvr_unitLog2 -= 1;
        }
        float nvr_phase = nvr_lineDashPhase(
            nvr_lineDashRow,
            nvr_vLineDash.y,
            nvr_vLineDash.z + nvr_alongSegment,
            NVR_LINE_LENGTH_HIGH_STEP_LOG2,
            nvr_unitLog2
        );
        float nvr_unit = exp2(float(nvr_unitLog2));
        // Periods start in the middle of the pattern's longest gap, so that a
        // change of unit between two periods cuts no dash.
        float nvr_position = (nvr_phase * nvr_periodWidths + nvr_lineDashGapCenter(nvr_lineDashRow)) * nvr_unit;
        float nvr_capRadius = nvr_lineWidth * 0.5;
    #ifdef NVR_USE_LINE_BLUR
        // Round ends reach as far as the blurred line's sides: on the ground,
        // where the test above cuts them, at the fragment.
        #ifdef NVR_GROUND_POLYLINE
            nvr_capRadius = nvrHalfWidth;
        #else
            nvr_capRadius = nvrOutset;
        #endif
    #endif
        // Only a dash within a cap radius of the line's end can reach past
        // it.
        vec2 nvr_lineEnds = vec2(-1.0e20, 1.0e20);
        if (nvr_alongSegment < nvr_capRadius || nvr_vLineDash.x - nvr_alongSegment < nvr_capRadius) {
            bvec2 nvr_ends = nvr_lineDashSegmentEnds();
            if (nvr_ends.x) {
                nvr_lineEnds.x = nvr_position - nvr_alongSegment;
            }
            if (nvr_ends.y) {
                nvr_lineEnds.y = nvr_position + nvr_vLineDash.x - nvr_alongSegment;
            }
        }
        if (nvr_lineDashDistance(
                nvr_lineDashRow,
                nvr_position,
                nvr_across,
                nvr_unit,
                nvr_capRadius,
                nvr_lineEnds
            ) > 0.0) {
            discard;
        }
    }
#endif

#ifdef NVR_LINE_GRADIENT
    // The gradient replaces `color`, as MapLibre's line-gradient replaces
    // line-color.
    vec4 diffuseColor = vec4(sRGBTransferEOTF(vec4(nvrGradientColor.rgb, 1.0)).rgb, uOpacity);
#else
    vec4 diffuseColor = vec4(color, uOpacity);
#endif
    #include <clipping_planes_fragment>

    ReflectedLight reflectedLight = ReflectedLight( vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ) );
	vec3 totalEmissiveRadiance = vec3(0.);

#ifndef NVR_LINE_GRADIENT
    // A feature's own color; a gradient replaces it as it replaces `color`.
    #include <color_fragment>
#endif

#ifdef USE_BATCH_SHOW_OPACITY
    diffuseColor.a *= nvr_vOpacity;
#endif
#ifdef NVR_USE_LINE_FADE
    diffuseColor.a *= nvrLineFade;
#endif

    #include <specularmap_fragment>
    #include <normal_fragment_begin>
#ifdef NVR_GROUND_POLYLINE_NORMALS
    normal = nvrGroundNormal;
#endif
    #include <emissivemap_fragment>

    #include <lights_lambert_fragment>
	#include <lights_fragment_begin>
	#include <lights_fragment_maps>
	#include <lights_fragment_end>

    vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;

#if !defined(NVR_LIT) && (defined(NVR_UNLIT) || defined(NVR_UNLIT_SCENE))
    // Albedo-only output (`lit` option / `view.lit` default).
    outgoingLight = diffuseColor.rgb;
#endif
    #include <opaque_fragment>
    #include <tonemapping_fragment>
    #include <colorspace_fragment>

    if(nvr_uPickable > 0.0) {
        vec3 pickColor = nvr_batchIdToColor(nvr_vBatchId);
        gl_FragColor = vec4(pickColor.xyz, 1.0);
    }

    #ifndef USE_SHADOWMAP_DEPTH
    #ifdef NVR_USE_LINE_FADE
    // A faded line stands for the surface only where it covers the pixel;
    // elsewhere A = 0 keeps the normal, effect and shadow of what lies
    // behind. Effect ids are a bitmask that cannot blend, so this is a cut.
    if (nvrLineCovers) {
    #endif
    #ifdef NVR_GROUND_POLYLINE_NORMALS
        GBUFFER_WRITE_NORMAL(nvrGroundNormal, 0.0, 1.0)
    #else
        GBUFFER_WRITE_NORMAL(vNormal, 0.0, 1.0)
    #endif
        #if defined(USE_SELECTIVE_EFFECT) && defined(NVR_USE_LINE_FADE)
            // The emissive fades with the edge and the gradient.
            GBUFFER_WRITE_EFFECT(uEffectIdsMask, (diffuseColor.rgb + uEmissiveColor) * uEmissiveIntensity * nvrLineFade)
        #elif defined(USE_SELECTIVE_EFFECT)
            GBUFFER_WRITE_EFFECT(uEffectIdsMask, (diffuseColor.rgb + uEmissiveColor) * uEmissiveIntensity)
        #else
            GBUFFER_WRITE_EFFECT_ZERO
        #endif

        // Polyline runs the lit pipeline (CSM accumulates nvr_shadowMask).
        GBUFFER_WRITE_SHADOW
    #ifdef NVR_USE_LINE_FADE
    } else {
        GBUFFER_WRITE_NORMAL_KEEP
        GBUFFER_WRITE_EFFECT_ZERO
        GBUFFER_WRITE_SHADOW_ZERO
    }
    #endif
    #endif
}
