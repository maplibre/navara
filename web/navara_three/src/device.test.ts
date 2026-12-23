import { afterEach, describe, expect, it, vi } from "vitest";

import { getDefaultLodFog, getDefaultMemoryCostHints } from "./device";

describe("getDefaultMemoryCostHints", () => {
  it("estimates a terrain tile's atlas as color + attr + normal at 512² RGBA8", () => {
    for (const isMobile of [false, true]) {
      expect(getDefaultMemoryCostHints({ isMobile }).atlasTileBytes).toBe(
        3 * 512 * 512 * 4,
      );
    }
  });
});

describe("getDefaultLodFog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    // iOS Safari does not report its memory.
    { isMobile: true, memory: undefined, density: 1.0e-2, sseFactor: 3 },
    { isMobile: true, memory: 4, density: 1.0e-2, sseFactor: 3 },
    { isMobile: true, memory: 2, density: 1.0e-1, sseFactor: 12 },
    { isMobile: false, memory: undefined, density: 2.0e-4, sseFactor: 2 },
    { isMobile: false, memory: 4, density: 2.0e-4, sseFactor: 2 },
    { isMobile: false, memory: 2, density: 2.5e-4, sseFactor: 3 },
  ])(
    "gives density $density and factor $sseFactor when mobile is $isMobile and the reported memory is $memory GB",
    ({ isMobile, memory, density, sseFactor }) => {
      vi.stubGlobal("navigator", { deviceMemory: memory });
      expect(getDefaultLodFog({ isMobile })).toEqual({
        enabled: true,
        density,
        sseFactor,
      });
    },
  );
});
