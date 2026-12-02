#ifdef USE_BATCH_EMISSIVE
  // Per-feature emissive (folded rgb × intensity in the vertex stage)
  // replaces the material's emissive term. Injected before
  // emissivemap_fragment so the emissiveMap factor still applies on top.
  // Declared in gbuffer_pars_fragment.glsl.
  // A feature without an emissive of its own keeps the material's.
  if (nvr_vEmissive.r >= 0.0) totalEmissiveRadiance = max(nvr_vEmissive, vec3(0.0));
#endif
