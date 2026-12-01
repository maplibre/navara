// Eye-space position from the MRT depth copies. Prepended by the pass after
// three's <packing> (perspectiveDepthToViewZ) and takram's depth chunk
// (reverseLogDepth).

// Distance along the view axis of the depth-copy sample `rawDepth`, with
// logarithmic depth undone first so the same code serves both depth modes.
float nvr_eyeDistanceFromDepth(float rawDepth, float near, float far) {
  float depth = reverseLogDepth(rawDepth, near, far);
  return -perspectiveDepthToViewZ(depth, near, far);
}

// Eye-space position of the fragment at `uv`, `eyeDistance` along the view
// axis: the unprojected near-plane point scaled to the hit. Under reversed
// depth that point lands behind the camera, and the scale by -z flips it back.
vec3 nvr_viewPositionAtEyeDistance(vec2 uv, float eyeDistance, mat4 inverseProjection) {
  vec4 nearPoint = inverseProjection * vec4(uv * 2.0 - 1.0, -1.0, 1.0);
  vec3 nearEc = nearPoint.xyz / nearPoint.w;
  return nearEc * (eyeDistance / -nearEc.z);
}
