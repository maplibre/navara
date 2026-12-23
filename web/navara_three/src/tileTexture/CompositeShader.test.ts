// test-floor: the per-slot water flag, the baked absolute slot index and the
// raster/vector difference of the composite shader are gone; what the settings
// rows carry instead is read back in tileSettings.browser.test.ts.
import { describe, expect, it } from "vitest";

import {
  compositeSlotMarker,
  generateCompositeFragmentShader,
} from "./CompositeShader";

const ALL_OFF = {
  hasHillshade: false,
  hasElevationHeatmap: false,
  hasWatermask: false,
};

describe("generateCompositeFragmentShader", () => {
  it("emits MRT layout declarations for all three attachments", () => {
    const src = generateCompositeFragmentShader(4, ALL_OFF);
    expect(src).toContain("layout(location = 0) out vec4 colorBuffer;");
    expect(src).toContain("layout(location = 1) out vec4 attrBuffer;");
    expect(src).toContain("layout(location = 2) out vec4 normalBuffer;");
  });

  it("leaves out the normal output for an atlas without that attachment", () => {
    const src = generateCompositeFragmentShader(
      4,
      { ...ALL_OFF, hasHillshade: true },
      false,
    );
    expect(src).toContain("layout(location = 1) out vec4 attrBuffer;");
    expect(src).not.toContain("normalBuffer");
  });

  it("emits one block per compact slot", () => {
    const src = generateCompositeFragmentShader(3, ALL_OFF);
    expect(src).toContain(compositeSlotMarker(0));
    expect(src).toContain(compositeSlotMarker(1));
    expect(src).toContain(compositeSlotMarker(2));
    expect(src).not.toContain(compositeSlotMarker(3));
  });

  it("records the winning slot's settings row, over that of the slots below", () => {
    const src = generateCompositeFragmentShader(2, ALL_OFF);
    expect(src).toContain("uniform int uSettingsRows[2];");
    expect(src).toMatch(
      /settingsRow = uSettingsRows\[0\];[\s\S]*settingsRow = uSettingsRows\[1\];/,
    );
  });

  it("sizes uniform arrays to the slot count", () => {
    const src = generateCompositeFragmentShader(5, ALL_OFF);
    expect(src).toContain("uniform int uShows[5];");
    expect(src).toContain("uniform sampler2D uTextures[5];");
  });

  it("elides hillshade uniforms and code when feature is off", () => {
    const src = generateCompositeFragmentShader(4, ALL_OFF);
    expect(src).not.toContain("uIsHillshades");
    expect(src).not.toContain("uHillshadeExaggeration");
    expect(src).not.toContain("hillshadeNormal = n0");
  });

  it("includes hillshade normal sampling per compact slot when feature is on", () => {
    const src = generateCompositeFragmentShader(2, {
      ...ALL_OFF,
      hasHillshade: true,
    });
    expect(src).toContain("uniform bool uIsHillshades[2];");
    // Exaggeration is applied once, by the TileMesh shader, not here.
    expect(src).not.toContain("uHillshadeExaggeration");
    expect(src).toContain("hillshadeNormal = n0 * 0.5 + 0.5;");
    expect(src).toContain("hillshadeNormal = n1 * 0.5 + 0.5;");
    // Hillshade slots must contribute no color to the composite.
    expect(src).toContain(
      "if (uIsHillshades[0]) {\n      texColor0 = vec4(0.0)",
    );
    // The normal's alpha carries the winning hillshade slot's opacity.
    expect(src).toContain("hillshadeOpacity = uOpacities[1];");
    expect(src).toContain(
      "normalBuffer = vec4(hillshadeNormal, hillshadeOpacity);",
    );
  });

  it("elides elevation heatmap uniforms/sampling when off", () => {
    const src = generateCompositeFragmentShader(2, ALL_OFF);
    expect(src).not.toContain("uIsElevationHeatmaps");
    expect(src).not.toContain("uColorMapTexture");
    expect(src).not.toContain("sampleElevationBilinear");
  });

  it("emits elevation heatmap branch + colormap sample when on", () => {
    const src = generateCompositeFragmentShader(2, {
      ...ALL_OFF,
      hasElevationHeatmap: true,
    });
    expect(src).toContain("uniform vec4 uElevationHeatmapParams[2];");
    expect(src).toContain("uniform sampler2D uColorMapTexture;");
    expect(src).toContain("bool isElevationHeatmap0 = params0.x > 0.5;");
    expect(src).toContain("sampleElevationBilinear(uTextures[0]");
  });

  it("writes the settings row + 1 as a low and a high byte", () => {
    const src = generateCompositeFragmentShader(1, ALL_OFF);
    expect(src).toContain("int packedRow = settingsRow + 1;");
    expect(src).toContain("float(packedRow & 255) / 255.0,");
    expect(src).toContain("float(packedRow >> 8) / 255.0,");
  });

  it("elides watermask uniform and sampling when feature is off", () => {
    const src = generateCompositeFragmentShader(2, ALL_OFF);
    expect(src).not.toContain("uWatermask");
    expect(src).not.toContain("step(0.5, texture");
  });

  it("samples the watermask once, whichever slot won", () => {
    const src = generateCompositeFragmentShader(2, {
      ...ALL_OFF,
      hasWatermask: true,
    });
    expect(src).toContain("uniform sampler2D uWatermask;");
    expect(src).toContain("watermask = step(0.5, nvrWatermaskBSpline(vUv));");
  });

  it("emits watermask-only shader (no slot uniforms) when both counts are 0", () => {
    // Open-ocean tile: no raster + no vector layers, but a quantized-mesh
    // watermask is present. GLSL forbids zero-length arrays so the per-slot
    // declarations must be elided, but uWatermask and the post-loop sample
    // must still be emitted so attr.g ends up flagged as water.
    const src = generateCompositeFragmentShader(0, {
      ...ALL_OFF,
      hasWatermask: true,
    });
    expect(src).not.toContain("uShows[");
    expect(src).not.toContain("uTextures[");
    expect(src).not.toContain("uColors[");
    expect(src).toContain("uniform sampler2D uWatermask;");
    expect(src).toContain("watermask = step(0.5,");
  });
});
