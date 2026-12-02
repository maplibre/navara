import batchEmissiveFragment from "@shaders/glsl/chunks/batch_emissive_fragment.glsl";
import batchTexturePars from "@shaders/glsl/chunks/batch_texture_pars.glsl";
import batchTextureVertex from "@shaders/glsl/chunks/batch_texture_vertex.glsl";
import featureIdTextureFragment from "@shaders/glsl/chunks/feature_id_texture_fragment.glsl";
import gbufferParsFragment from "@shaders/glsl/chunks/gbuffer_pars_fragment.glsl";
import { describe, expect, it } from "vitest";

// A value both stages can read blends in one function of
// batch_texture_pars.glsl, so a transition is drawn the same per vertex and
// per texel.
// engine-dev: a value the GPU derives over time is derived the same way
// wherever it is read
describe("batch texture chunks", () => {
  const chunks = {
    vertex: batchTextureVertex,
    "feature ID fragment": featureIdTextureFragment,
  };

  it.each(Object.entries(chunks))(
    "%s chunk reads color, show, opacity and emissive through the shared functions",
    (_, chunk) => {
      expect(chunk).toContain("nvr_batchColorAt(");
      expect(chunk).toContain("nvr_batchShowOpacity(");
      expect(chunk).toContain("nvr_batchEmissive(");
      expect(chunk).not.toMatch(
        /BATCHED_TEXTURE_ROW_(COLOR|SHOW_OPACITY|SHOW|OPACITY|EMISSIVE_INTENSITY|EMISSIVE)(_FROM|_TIMING)?\b/,
      );
    },
  );
});

// A feature without an emissive of its own keeps the material's, in the lit
// pass and in the effect buffer alike.
describe("batch emissive of a feature without one", () => {
  it("marks it with a negative red", () => {
    expect(batchTexturePars).toMatch(
      /if \(intensity < 0\.0\) return vec3\(-1\.0\);/,
    );
  });

  it("keeps the material's emissive for it in both passes", () => {
    const fallbacks = gbufferParsFragment.match(
      /#define NVR_BATCH_EMISSIVE_OR\(fallback\) .*/g,
    );
    expect(fallbacks).toEqual([
      "#define NVR_BATCH_EMISSIVE_OR(fallback) (nvr_vEmissive.r < 0.0 ? (fallback) : max(nvr_vEmissive, vec3(0.0)))",
      "#define NVR_BATCH_EMISSIVE_OR(fallback) (nvr_vEmissive.r < 0.0 ? (fallback) : max(nvr_vEmissive, vec3(0.0)))",
      "#define NVR_BATCH_EMISSIVE_OR(fallback) (fallback)",
    ]);
    // A feature ID texel outside every feature keeps it too.
    expect(gbufferParsFragment).toContain("vec3 nvr_vEmissive = vec3(-1.0);");
    expect(batchEmissiveFragment).toContain(
      "if (nvr_vEmissive.r >= 0.0) totalEmissiveRadiance = max(nvr_vEmissive, vec3(0.0));",
    );
  });
});
