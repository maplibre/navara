import ThreeView, { type ViewContext } from "@navaramap/three";
import { describe, expect, it, vi } from "vitest";

import {
  SelectiveOutlineEffectDesc,
  type SelectiveOutlineEffectConfig,
} from "./SelectiveOutlineEffectDesc";

// Importing the real @navaramap/three touches WASM at module load. The desc
// only needs its base class and Color here; the pass is never built.
/* eslint-disable @typescript-eslint/no-extraneous-class */
vi.mock("@navaramap/three", async () => ({
  ...(await vi.importActual("../../../navara_three/src/Color")),
  default: class ThreeView {},
  Pass: class Pass {},
  createFullscreenQuad: () => ({}),
  SelectiveEffectDesc: class SelectiveEffectDesc {
    config: unknown;
    constructor(_view: unknown, _ctx: unknown, config: unknown) {
      this.config = config;
    }
    get layerConfig() {
      return this.config;
    }
    onUpdateConfig() {}
  },
}));
/* eslint-enable @typescript-eslint/no-extraneous-class */

const view = new ThreeView();
// ViewContext has private members, so no object literal can satisfy it
// structurally; this desc reads none of it until createPass().
const ctx: ViewContext = {} as ViewContext;
const create = (config: SelectiveOutlineEffectConfig) =>
  new SelectiveOutlineEffectDesc(view, ctx, config);

const outline = (desc: SelectiveOutlineEffectDesc) =>
  desc.layerConfig.selectiveOutline;

describe("SelectiveOutlineEffectDesc inner edges", () => {
  it("are off by default, with no fade", () => {
    const config = outline(create({ selectiveOutline: {} }));
    expect(config.innerEdges).toBe(false);
    expect(config.innerEdgeThreshold).toBe(0.5);
    expect(config.innerEdgeFadeDistance).toBeUndefined();
  });

  it("take the options and their updates", () => {
    const desc = create({
      selectiveOutline: { innerEdges: true, innerEdgeThreshold: 1 },
    });
    expect(outline(desc)).toMatchObject({
      innerEdges: true,
      innerEdgeThreshold: 1,
    });

    desc.onUpdateConfig({
      selectiveOutline: {
        innerEdges: false,
        innerEdgeFadeDistance: [2000, 3000],
      },
    });
    expect(outline(desc)).toMatchObject({
      innerEdges: false,
      innerEdgeThreshold: 1,
      innerEdgeFadeDistance: [2000, 3000],
    });
  });

  it("drop the fade on an update with null", () => {
    const desc = create({
      selectiveOutline: { innerEdgeFadeDistance: [700, 1200] },
    });
    desc.onUpdateConfig({ selectiveOutline: { innerEdgeThreshold: 1 } });
    expect(outline(desc).innerEdgeFadeDistance).toEqual([700, 1200]);

    desc.onUpdateConfig({ selectiveOutline: { innerEdgeFadeDistance: null } });
    expect(outline(desc).innerEdgeFadeDistance).toBeUndefined();
  });

  it.each([
    [[1200, 700]],
    [[700, 700]],
    [[-1, 700]],
    [[700, Infinity]],
    [[NaN, 700]],
  ] as const)("reject the fade distance %s", (fade) => {
    expect(() =>
      create({ selectiveOutline: { innerEdgeFadeDistance: fade } }),
    ).toThrow(RangeError);
    const desc = create({ selectiveOutline: {} });
    expect(() =>
      desc.onUpdateConfig({
        selectiveOutline: { innerEdgeFadeDistance: fade },
      }),
    ).toThrow(RangeError);
  });
});
