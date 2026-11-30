import ThreeView, { type ViewContext } from "@navaramap/three";
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_UNDERWATER_FOG_OPTIONS } from "./underwaterFog/options";
import { UnderwaterFogEffectDesc } from "./UnderwaterFogEffectDesc";

// Importing the real @navaramap/three touches WASM at module load. The desc
// only needs its base class here; the pass is never built.
/* eslint-disable @typescript-eslint/no-extraneous-class */
vi.mock("@navaramap/three", () => ({
  default: class ThreeView {},
  Color: class Color {
    setStyle() {
      return this;
    }
    clone() {
      return new Color();
    }
  },
  EffectDesc: class EffectDesc {
    onUpdateConfig() {}
  },
  eastNorthUpToFixedFrame: vi.fn(),
}));
vi.mock("./underwaterFog", async () => ({
  UnderwaterFog: class UnderwaterFog {},
  DEFAULT_UNDERWATER_FOG_OPTIONS: (await import("./underwaterFog/options"))
    .DEFAULT_UNDERWATER_FOG_OPTIONS,
}));
/* eslint-enable @typescript-eslint/no-extraneous-class */

const view = new ThreeView();
// ViewContext has private members, so no object literal can satisfy it
// structurally; this desc reads none of it until createPass().
const ctx: ViewContext = {} as ViewContext;
const create = (
  config: ConstructorParameters<typeof UnderwaterFogEffectDesc>[2],
) => new UnderwaterFogEffectDesc(view, ctx, config);

describe("UnderwaterFogEffectDesc options", () => {
  it("fill the defaults and merge updates", () => {
    const desc = create({ underwaterFog: { waterLevel: 5, waterFalloff: 1 } });
    expect(desc.options).toEqual({
      ...DEFAULT_UNDERWATER_FOG_OPTIONS,
      waterLevel: 5,
      waterFalloff: 1,
    });

    desc.onUpdateConfig({ underwaterFog: { waterLevel: 7, sunIntensity: 0 } });
    expect(desc.options).toEqual({
      ...DEFAULT_UNDERWATER_FOG_OPTIONS,
      waterLevel: 7,
      waterFalloff: 1,
      sunIntensity: 0,
    });
  });

  it("keep an option left undefined, except bottomColor", () => {
    const desc = create({
      underwaterFog: {
        waterLevel: 5,
        bottomColor: DEFAULT_UNDERWATER_FOG_OPTIONS.color,
      },
    });
    desc.onUpdateConfig({
      underwaterFog: { waterLevel: undefined, bottomColor: undefined },
    });
    expect(desc.options.waterLevel).toBe(5);
    expect(desc.options.bottomColor).toBeUndefined();
  });

  it("require the water level", () => {
    expect(() => create({})).toThrow("waterLevel is required");
  });
});
