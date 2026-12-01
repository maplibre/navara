#if defined(USE_BATCH_TEXTURE) && defined(USE_FEATURE_ID_TEXTURE)
  // The fragment stage applies the batch color (feature_id_texture_fragment).
  #if defined(USE_BATCH_COLOR) && defined(USE_COLOR)
    vColor.rgb = vec3(1.0);
  #endif
#elif defined(USE_BATCH_TEXTURE)
  // Default source is the `_batchid` attribute; a shader without one (e.g.
  // sdfText, whose glyph instances get the feature index via the label data
  // texture) overrides NVR_BATCH_ID_EXPR before this include.
  #ifndef NVR_BATCH_ID_EXPR
  #define NVR_BATCH_ID_EXPR _batchid
  #endif
  float batchId = NVR_BATCH_ID_EXPR;

  #if defined(USE_BATCH_COLOR) && defined(USE_COLOR)
    vColor.rgb = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_COLOR).rgb;
    #ifdef USE_BATCH_TRANSITION_COLOR
      vColor.rgb = mix(
        getBatchTexel(batchId, BATCHED_TEXTURE_ROW_COLOR_FROM).rgb,
        vColor.rgb,
        nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_COLOR_TIMING).xyz)
      );
    #endif
  #endif

  #ifdef USE_BATCH_SHOW_OPACITY
    vec2 nvr_showOpacity = nvr_batchShowOpacity(batchId);
    nvr_vShow = nvr_showOpacity.x;
    nvr_vOpacity = nvr_showOpacity.y;
    #ifdef USE_BATCH_TRANSITION_SHOW
    {
      vec3 nvr_timing = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SHOW_TIMING).xyz;
      // Shown from the start of the blend when it shows the feature, until its
      // end when it hides it.
      float nvr_switch = nvr_vShow > 0.5 ? nvr_timing.x : nvr_timing.x + nvr_timing.y;
      if (nvr_transitionTime < nvr_switch) {
        nvr_vShow = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SHOW_FROM)[BATCHED_TEXTURE_COMP_SHOW_FROM];
      }
    }
    #endif
    #ifdef USE_BATCH_TRANSITION_OPACITY
    {
      vec3 nvr_timing = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OPACITY_TIMING).xyz;
      nvr_vOpacity = mix(
        getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OPACITY_FROM)[BATCHED_TEXTURE_COMP_OPACITY_FROM],
        nvr_vOpacity,
        nvrTransitionBlend(nvr_timing)
      );
    }
    #endif
  #endif

  #ifdef USE_BATCH_EMISSIVE
    // Both slots are always allocated together (see ensureEmissiveSlots).
    vec3 nvr_emissiveColor = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE).rgb;
    float nvr_emissiveIntensity = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY)[BATCHED_TEXTURE_COMP_EMISSIVE_INTENSITY];
    #ifdef USE_BATCH_TRANSITION_EMISSIVE
      nvr_emissiveColor = mix(
        getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_FROM).rgb,
        nvr_emissiveColor,
        nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_TIMING).xyz)
      );
    #endif
    #ifdef USE_BATCH_TRANSITION_EMISSIVE_INTENSITY
      nvr_emissiveIntensity = mix(
        getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY_FROM)[BATCHED_TEXTURE_COMP_EMISSIVE_INTENSITY_FROM],
        nvr_emissiveIntensity,
        nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY_TIMING).xyz)
      );
    #endif
    nvr_vEmissive = nvr_emissiveColor * nvr_emissiveIntensity;
  #endif

  #ifdef USE_BATCH_OUTLINE
    // All four slots are always allocated together (see ensureOutlineSlots).
    nvr_batchOutlineColor = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OUTLINE_COLOR).rgb;
    nvr_batchOutlineOpacity = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OUTLINE_OPACITY)[BATCHED_TEXTURE_COMP_OUTLINE_OPACITY];
    nvr_batchOutlineWidth = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OUTLINE_WIDTH)[BATCHED_TEXTURE_COMP_OUTLINE_WIDTH];
    nvr_batchOutlineBlur = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OUTLINE_BLUR)[BATCHED_TEXTURE_COMP_OUTLINE_BLUR];
  #endif

  #ifdef USE_BATCH_HEIGHT
    addHeight = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_HEIGHT)[BATCHED_TEXTURE_COMP_HEIGHT];
    #ifdef USE_BATCH_TRANSITION_HEIGHT
      addHeight = mix(
        getBatchTexel(batchId, BATCHED_TEXTURE_ROW_HEIGHT_FROM)[BATCHED_TEXTURE_COMP_HEIGHT_FROM],
        addHeight,
        nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_HEIGHT_TIMING).xyz)
      );
    #endif
  #endif

  #ifdef USE_BATCH_EXTRUDED_HEIGHT
    addExtrudedHeight = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EXTRUDED_HEIGHT)[BATCHED_TEXTURE_COMP_EXTRUDED_HEIGHT];
    #ifdef USE_BATCH_TRANSITION_EXTRUDED_HEIGHT
      addExtrudedHeight = mix(
        getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EXTRUDED_HEIGHT_FROM)[BATCHED_TEXTURE_COMP_EXTRUDED_HEIGHT_FROM],
        addExtrudedHeight,
        nvrTransitionBlend(getBatchTexel(batchId, BATCHED_TEXTURE_ROW_EXTRUDED_HEIGHT_TIMING).xyz)
      );
    #endif
  #endif

  #ifdef USE_BATCH_LINE_WIDTH
    batchLineWidth = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_LINE_WIDTH)[BATCHED_TEXTURE_COMP_LINE_WIDTH];
    #ifdef USE_BATCH_TRANSITION_LINE_WIDTH
    {
      vec3 nvr_timing = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_LINE_WIDTH_TIMING).xyz;
      float nvr_linear = nvrTransitionLinear(nvr_timing);
      float nvr_from = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_LINE_WIDTH_FROM)[BATCHED_TEXTURE_COMP_LINE_WIDTH_FROM];
      // A negative width stands for the material's, which cannot be blended.
      batchLineWidth = nvr_from < 0.0 || batchLineWidth < 0.0
        ? (nvr_linear > 0.0 ? batchLineWidth : nvr_from)
        : mix(nvr_from, batchLineWidth, nvrEase(nvr_timing.z, nvr_linear));
    }
    #endif
  #endif

  #ifdef USE_BATCH_LINE_BLUR
    // Negative = fall back to the material's blur.
    batchLineBlur = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_LINE_BLUR)[BATCHED_TEXTURE_COMP_LINE_BLUR];
  #endif

  #ifdef USE_BATCH_LINE_DASH
    // Row in the view's line dash atlas; 0 is a solid line.
    nvr_batchLineDash = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_LINE_DASH)[BATCHED_TEXTURE_COMP_LINE_DASH];
  #endif

  #ifdef USE_BATCH_ROTATION
    // Radians; the CPU converts the material's degrees before writing.
    nvr_batchRotation = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_ROTATION)[BATCHED_TEXTURE_COMP_ROTATION];
  #endif

  #ifdef USE_BATCH_ORIENTATION
    // Packed: spreadGlyphs (text only, read by sdfText.vert.glsl) in the 4s
    // place, flatFacing in the 2s place, rotateWithCamera in the 1s place; see
    // packOrientation in web/navara_three/src/batchTexture/core.ts
    float nvr_batchOrientation = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_ORIENTATION)[BATCHED_TEXTURE_COMP_ORIENTATION];
    nvr_batchFlatFacing = mod(nvr_batchOrientation, 4.0) >= 1.5;
    nvr_batchRotateWithCamera = mod(nvr_batchOrientation, 2.0) >= 0.5;
  #endif

  #ifdef USE_BATCH_ANCHOR
    // Packed 2h + 6v, h and v in {0, 0.5, 1}; see anchorCode in
    // web/navara_three/src/material/anchor.ts. The +0.5 keeps floor() off the
    // exact multiples of 3.
    float nvr_batchAnchorCode = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_ANCHOR)[BATCHED_TEXTURE_COMP_ANCHOR];
    nvr_batchAnchor = vec2(
      mod(nvr_batchAnchorCode, 3.0) * 0.5 - 0.5,
      0.5 - floor((nvr_batchAnchorCode + 0.5) / 3.0) * 0.5
    );
  #endif

  #ifdef USE_BATCH_OFFSET
    // Both halves are always allocated together (see ensureOffsetSlots).
    nvr_batchOffset = vec2(
      getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OFFSET_X)[BATCHED_TEXTURE_COMP_OFFSET_X],
      getBatchTexel(batchId, BATCHED_TEXTURE_ROW_OFFSET_Y)[BATCHED_TEXTURE_COMP_OFFSET_Y]
    );
  #endif

  #ifdef USE_BATCH_SIZE
    // Negative = fall back to the material size (see SCALAR_FALLBACK in
    // web/navara_three/src/batchTexture/core.ts)
    batchSize = getBatchTexel(batchId, BATCHED_TEXTURE_ROW_SIZE)[BATCHED_TEXTURE_COMP_SIZE];
  #endif
#endif
