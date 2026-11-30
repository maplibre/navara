import { describe, expect, it } from "vitest";

import { hasActiveHillshade } from "./hillshadeActive";

// user: raster-material-scopes-drape-slots — `raster.opacity` 0 draws the
// tile as without the hillshade.
describe("hasActiveHillshade", () => {
  it("counts a hillshade slot only while its opacity is above 0", () => {
    expect(hasActiveHillshade(Uint8Array.of(0, 1), Float32Array.of(1, 0))).toBe(
      false,
    );
    expect(
      hasActiveHillshade(Uint8Array.of(0, 1), Float32Array.of(0, 0.01)),
    ).toBe(true);
  });

  it("takes a missing opacity entry as 1", () => {
    expect(hasActiveHillshade([false, true], [1])).toBe(true);
    expect(hasActiveHillshade([true], undefined)).toBe(true);
  });

  it("is false without hillshade slots", () => {
    expect(hasActiveHillshade(undefined, undefined)).toBe(false);
    expect(hasActiveHillshade([false, false], [1, 1])).toBe(false);
  });
});
