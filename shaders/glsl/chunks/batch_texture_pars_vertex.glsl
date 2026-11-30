#include "batch_texture_pars.glsl"

#ifdef USE_BATCH_TEXTURE
in float _batchid;

// Milliseconds since the batch texture's epoch, the clock the start times of
// its transitions count on (see updateBatchTransition in
// web/navara_three/src/batchTexture/core.ts).
uniform float nvr_transitionTime;

// Linear progress of a transition timing (start, duration, easing). A zero
// duration switches at the start.
float nvrTransitionLinear(vec3 timing) {
  return timing.y > 0.0
    ? clamp((nvr_transitionTime - timing.x) / timing.y, 0.0, 1.0)
    : step(timing.x, nvr_transitionTime);
}

// The curve at index `id` of EASINGS (web/navara_three/src/batchTexture/easing.ts).
float nvrEase(float id, float t) {
  float u = 1.0 - t;
  if (id < 0.5) return t;
  if (id < 1.5) return t * t;
  if (id < 2.5) return 1.0 - u * u;
  if (id < 3.5) return t < 0.5 ? 2.0 * t * t : 1.0 - 2.0 * u * u;
  if (id < 4.5) return t * t * t;
  if (id < 5.5) return 1.0 - u * u * u;
  return t < 0.5 ? 4.0 * t * t * t : 1.0 - 4.0 * u * u * u;
}

// Blend factor from a transition's start value to its target.
float nvrTransitionBlend(vec3 timing) {
  return nvrEase(timing.z, nvrTransitionLinear(timing));
}

#if defined(USE_BATCH_EMISSIVE) && !defined(USE_FEATURE_ID_TEXTURE)
// Folded per-feature emissive (rgb × intensity); the fragment-side
// declaration lives in gbuffer_pars_fragment.glsl.
out vec3 nvr_vEmissive;
#endif
#endif // USE_BATCH_TEXTURE
