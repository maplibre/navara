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

describe("SelectiveOutlineEffectDesc inner edges", () => {
  it("are off by default", () => {
    expect(create({ selectiveOutline: {} }).innerEdges).toEqual({
      enabled: false,
      threshold: 0.5,
      fadeDistance: [700, 1200],
    });
  });

  it("take the options and their updates", () => {
    const desc = create({
      selectiveOutline: { innerEdges: true, innerEdgeThreshold: 1 },
    });
    expect(desc.innerEdges).toEqual({
      enabled: true,
      threshold: 1,
      fadeDistance: [700, 1200],
    });

    desc.onUpdateConfig({
      selectiveOutline: {
        innerEdges: false,
        innerEdgeFadeDistance: [2000, 3000],
      },
    });
    expect(desc.innerEdges).toEqual({
      enabled: false,
      threshold: 1,
      fadeDistance: [2000, 3000],
    });
  });
});
