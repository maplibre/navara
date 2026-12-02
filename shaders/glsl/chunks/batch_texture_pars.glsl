#ifdef USE_BATCH_TEXTURE
uniform sampler2D batchDataTexture;

vec2 getBatchTextureCoord(float batchId, float rowIndex) {
  vec2 texSize = vec2(textureSize(batchDataTexture, 0));

  // Planar 2D layout: batch IDs are arranged in a grid of width texSize.x
  // spanning batchRowGroups rows, and each attribute row occupies one
  // contiguous block of batchRowGroups physical rows (see batchBaseIndex in
  // web/navara_three/src/batchTexture/layout.ts).
  float batchRowGroups = texSize.y / BATCHED_TEXTURE_ROW_COUNT;
  float col = mod(batchId, texSize.x);
  float batchRow = floor(batchId / texSize.x);

  float u = (col + 0.5) / texSize.x;
  float v = (rowIndex * batchRowGroups + batchRow + 0.5) / texSize.y;

  return vec2(u, v);
}

// Row and component assignment comes from the BATCHED_TEXTURE_ROW_* /
// BATCHED_TEXTURE_COMP_* defines stamped from BatchTextureLayout. Fetches of
// scalars sharing a row hit the same texel.
vec4 getBatchTexel(float batchId, float rowIndex) {
  return texture2D(batchDataTexture, getBatchTextureCoord(batchId, rowIndex));
}

// Milliseconds since the batch texture's epoch, the clock the start times of
// its transitions count on (see updateBatchTransition in
// web/navara_three/src/batchTexture/core.ts).
// highp in both stages: a uniform both stages declare must match in
// precision, and the fragment stage defaults to mediump on mobile.
uniform highp float nvr_transitionTime;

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

// Every pass reads the values below through these functions, from either
// stage, so a transition is drawn the same wherever the feature is.

#ifdef USE_BATCH_COLOR
vec3 nvr_batchColorAt(float batchId) {
  vec3 color = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_COLOR).rgb;
  #ifdef USE_BATCH_TRANSITION_COLOR
    color = mix(
      getBatchTexel(batchId, BATCHED_TEXTURE_ROW_COLOR_FROM).rgb,
      color,
      nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_COLOR_TIMING).xyz)
    );
  #endif
  return color;
}
#endif

#ifdef USE_BATCH_SHOW_OPACITY
// (show, opacity) from sign(show) * (1 + opacity); see packShowOpacity in
// web/navara_three/src/batchTexture/core.ts
vec2 nvr_batchShowOpacity(float batchId) {
  float showOpacity = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SHOW_OPACITY)[BATCHED_TEXTURE_COMP_SHOW_OPACITY];
  vec2 result = vec2(step(0.0, showOpacity), clamp(abs(showOpacity) - 1.0, 0.0, 1.0));
  #ifdef USE_BATCH_TRANSITION_SHOW
  {
    vec3 timing = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SHOW_TIMING).xyz;
    // Shown from the start of the blend when it shows the feature, until its
    // end when it hides it.
    float switchTime = result.x > 0.5 ? timing.x : timing.x + timing.y;
    if (nvr_transitionTime < switchTime) {
      result.x = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SHOW_FROM)[BATCHED_TEXTURE_COMP_SHOW_FROM];
    }
  }
  #endif
  #ifdef USE_BATCH_TRANSITION_OPACITY
    result.y = mix(
      getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OPACITY_FROM)[BATCHED_TEXTURE_COMP_OPACITY_FROM],
      result.y,
      nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OPACITY_TIMING).xyz)
    );
  #endif
  return result;
}
#endif

#ifdef USE_BATCH_EMISSIVE
// Folded rgb × intensity. Both slots are always allocated together (see
// ensureEmissiveSlots). A negative intensity marks a feature without an
// emissive of its own: it returns a negative red, for which
// NVR_BATCH_EMISSIVE_OR and batch_emissive_fragment keep the material's.
vec3 nvr_batchEmissive(float batchId) {
  vec3 color = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE).rgb;
  float intensity = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY)[BATCHED_TEXTURE_COMP_EMISSIVE_INTENSITY];
  if (intensity < 0.0) return vec3(-1.0);
  #ifdef USE_BATCH_TRANSITION_EMISSIVE
    color = mix(
      getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_FROM).rgb,
      color,
      nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_TIMING).xyz)
    );
  #endif
  #ifdef USE_BATCH_TRANSITION_EMISSIVE_INTENSITY
    intensity = mix(
      getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY_FROM)[BATCHED_TEXTURE_COMP_EMISSIVE_INTENSITY_FROM],
      intensity,
      nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY_TIMING).xyz)
    );
  #endif
  // Not negative part way through a blend from a negative value, which would
  // read as the marker.
  return max(color * intensity, vec3(0.0));
}
#endif
#endif // USE_BATCH_TEXTURE
