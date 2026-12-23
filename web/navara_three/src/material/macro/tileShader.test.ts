// test-floor: the decode the removed string checks named is read back from the
// G-buffer in tileSettings.browser.test.ts.
import { describe, expect, it } from "vitest";

import {
  generateTileCommonInjection,
  generateTileMapFragment,
  generateTileNormalBufferReplacement,
  generateTileNormalFragmentMaps,
  generateTileOutgoingLight,
  type TileShaderFeatures,
} from "./tileShader";

const FEATURES_OFF: TileShaderFeatures = {
  hasHillshade: false,
  hasWater: false,
  hasWatermask: false,
};

describe("generateTileCommonInjection", () => {
  it("declares the three atlas samplers", () => {
    const src = generateTileCommonInjection();
    expect(src).toContain("uniform sampler2D uColorAtlas;");
    expect(src).toContain("uniform sampler2D uAttrAtlas;");
    expect(src).toContain("uniform sampler2D uNormalAtlas;");
  });

  it("declares no per-slot uniform array", () => {
    expect(generateTileCommonInjection()).not.toMatch(/uniform[^;]*\[/);
  });
});

describe("generateTileMapFragment", () => {
  const src = generateTileMapFragment();

  it("discards fragments outside the fill quadrants", () => {
    expect(src).toContain("if (uFillQuadrants != 0) {");
    expect(src).toContain("discard;");
  });

  it("samples each atlas exactly once", () => {
    const colorMatches = src.match(/texture2D\(uColorAtlas/g) ?? [];
    const attrMatches = src.match(/texture2D\(uAttrAtlas/g) ?? [];
    expect(colorMatches.length).toBe(1);
    expect(attrMatches.length).toBe(1);
  });

  it("masks colour where no vector layer won and snapshots into nvr_pickColor on picking pass", () => {
    // Raster pixels contribute 0 (no entity); vector pixels keep the pick
    // ID written into atlasColor by the per-layer RT pass. We snapshot the
    // masked value BEFORE the diffuse merge so the dithering-stage override
    // writes it straight to gl_FragColor without lighting/tonemapping/fog
    // corruption.
    expect(src).toContain("if (uPickable > 0. && !isTexturizedLayer) {");
    expect(src).toContain("vec3 nvr_pickColor = atlasColor.rgb;");
  });

  it("reads the settings only where a vector layer won", () => {
    const branch = src.indexOf("if (isTexturizedLayer) {");
    expect(branch).toBeGreaterThan(0);
    expect(src.indexOf("texelFetch(uLayerSettings")).toBeGreaterThan(branch);
  });

  it("uses premultiplied 'over' blend so transparent atlas keeps base color", () => {
    // src.rgb + dst * (1 - src.a) — NOT mix(dst, src.rgb, src.a). Mixing
    // would double-apply alpha because the composite already premultiplies.
    expect(src).toContain(
      "diffuseColor.rgb = atlasColor.rgb + diffuseColor.rgb * (1.0 - atlasColor.a);",
    );
    expect(src).not.toMatch(/mix\(diffuseColor\.rgb,\s*atlasColor\.rgb/);
  });

  it("decides the watermask's water without the settings", () => {
    // The unlit path reads watermaskWater, and lost the WebGL context on iOS
    // when that depended on a layer's water flag.
    expect(src).toContain(
      "bool watermaskWater = atlasAttr.g > 0.5 && !isTexturizedLayer;",
    );
  });
});

describe("generateTileNormalFragmentMaps", () => {
  it("omits the hillshade lookup entirely when hasHillshade is off", () => {
    const src = generateTileNormalFragmentMaps({
      ...FEATURES_OFF,
      hasHillshade: false,
      hasWater: false,
    });
    expect(src).not.toContain("uNormalAtlas");
    expect(src).not.toContain("TBN");
  });

  it("samples uNormalAtlas exactly once when hasHillshade is on", () => {
    const src = generateTileNormalFragmentMaps({
      ...FEATURES_OFF,
      hasHillshade: true,
      hasWater: false,
    });
    const matches = src.match(/texture2D\(uNormalAtlas/g) ?? [];
    expect(matches.length).toBe(1);
    // .a is the hillshade's opacity: blend toward the hillshade normal by it.
    expect(src).toContain("atlasNormalSample.a > 0.0");
    expect(src).toContain(
      "normalize(mix(normal, hillshadeNormal, atlasNormalSample.a))",
    );
    expect(src).toContain("uHillshadeExaggeration");
  });

  it("keeps the vertex normal under a hillshade as its base", () => {
    // Pixels with no hillshade normal, and the blend below opacity 1, use the
    // normal the tile has without a hillshade: the vertex normal when the mesh
    // has one.
    const src = generateTileNormalFragmentMaps({
      ...FEATURES_OFF,
      hasHillshade: true,
    });
    expect(src).toMatch(/#if USE_VERTEX_NORMAL\s*\n/);
    expect(src).not.toContain("!USE_HILLSHADE");
  });

  it("omits the water surface when neither water nor a watermask is present", () => {
    const src = generateTileNormalFragmentMaps(FEATURES_OFF);
    expect(src).not.toContain("nvrWaterSurface");
    expect(src).toContain("computeSpecular(");
  });

  it.each([
    ["water layer", { hasWater: true }],
    ["watermask", { hasWatermask: true }],
  ])("emits the water surface for a %s", (_, features) => {
    const src = generateTileNormalFragmentMaps({
      ...FEATURES_OFF,
      ...features,
    });
    expect(src).toContain("nvrWaterSurface(");
    // The sea keeps its waves around a river, and each layer keeps its own.
    expect(src.includes("origNormal, tileWaveExaggeration, tileWaves)")).toBe(
      "hasWater" in features,
    );
    // The coordinate takes derivatives, so it stays outside the branch.
    expect(src.indexOf("nvrWaterCoord(")).toBeLessThan(
      src.indexOf("if (tileWater)"),
    );
  });
});

describe("water output", () => {
  const WATERMASK = { ...FEATURES_OFF, hasWatermask: true };

  it("shades water pixels with the water surface", () => {
    expect(generateTileOutgoingLight(WATERMASK)).toContain("nvrWaterShade(");
    expect(generateTileOutgoingLight(FEATURES_OFF)).not.toContain(
      "nvrWaterShade(",
    );
  });

  it("writes the water's reflectance and roughness to the G-buffer", () => {
    const src = generateTileNormalBufferReplacement(WATERMASK);
    expect(src).toContain(
      "GBUFFER_WRITE_NORMAL(nvr_waterSurface.gbufferNormal, NVR_WATER_F0, nvr_waterSurface.gbufferRoughness)",
    );
    expect(generateTileNormalBufferReplacement(FEATURES_OFF)).not.toContain(
      "nvr_waterSurface",
    );
  });
});
