import type { MRTPassEffectDesc } from "@navaramap/three";
import { Color as ThreeColor, PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";

import type { ResolvedUnderwaterFogOptions } from "./options";
import { UnderwaterFogPostEffect } from "./pass";

const options = (
  given: Partial<ResolvedUnderwaterFogOptions>,
): ResolvedUnderwaterFogOptions =>
  ({
    waterLevel: 0,
    waterStrength: new Vector3(1, 1, 1),
    waterFalloff: 0,
    bottomRatio: 0.04,
    bottomStrength: 1,
    color: { raw: new ThreeColor() },
    sunIntensity: 1,
    phaseG: 0.8,
    ...given,
  }) as ResolvedUnderwaterFogOptions;

describe("UnderwaterFogPostEffect.setWaterColumn", () => {
  const effect = new UnderwaterFogPostEffect(
    new PerspectiveCamera(),
    {} as MRTPassEffectDesc,
  );
  const uniforms = effect.typedUniforms;

  it("keep the bottom layer within the water column", () => {
    // A 10 m column from 8 m under the camera to 2 m above it.
    effect.setWaterColumn(options({ bottomRatio: 1.5 }), 2, -8);
    expect(uniforms.nvrBottomTop.value).toBe(2);
    expect(uniforms.nvrBottomDensity.value).toBeCloseTo(0.1);

    effect.setWaterColumn(options({ bottomRatio: -0.5 }), 2, -8);
    expect(uniforms.nvrBottomTop.value).toBe(-8);
    expect(uniforms.nvrBottomDensity.value).toBe(0);
  });

  it("keep the bottom layer under the surface of a column thinner than 1 cm", () => {
    effect.setWaterColumn(options({ bottomRatio: 1 }), 0.002, -0.001);
    expect(uniforms.nvrBottomTop.value).toBe(0.002);
    // bottomStrength 1 over the 3 mm the layer keeps.
    expect(uniforms.nvrBottomDensity.value * 0.003).toBeCloseTo(1);
  });
});
