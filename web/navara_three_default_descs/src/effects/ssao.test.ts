import { DepthTexture, PerspectiveCamera } from "three";
import { describe, expect, it, vi } from "vitest";

import { SSAO } from "./ssao";

// The package index boots the worker pool, which needs a browser.
vi.mock("@navaramap/three", async () => ({
  ...(await vi.importActual("../../../navara_three/src/effects/effect")),
  ...(await vi.importActual("../../../navara_three/src/Color")),
  ...(await vi.importActual("../../../navara_three/src/utils/replacer")),
}));

describe("SSAO.dispose", () => {
  it("does not dispose the composer's depth texture", () => {
    const ssao = new SSAO(new PerspectiveCamera(), 4, 4);
    const depth = new DepthTexture(4, 4);
    const dispose = vi.spyOn(depth, "dispose");
    ssao.rawPass.setDepthTexture(depth);

    ssao.dispose();

    expect(dispose).not.toHaveBeenCalled();
  });

  it("disposes the materials of N8AO's fullscreen quads", () => {
    const ssao = new SSAO(new PerspectiveCamera(), 4, 4);
    const pass = ssao.rawPass;
    const spies = [
      pass.copyQuad,
      pass.accumulationQuad,
      pass.effectShaderQuad,
      pass.effectCompositerQuad,
    ].map((quad) => vi.spyOn(quad.material, "dispose"));

    ssao.dispose();

    for (const spy of spies) expect(spy).toHaveBeenCalled();
  });
});

describe("SSAO depth mip atlas", () => {
  it("reads its level uniforms with constant indices only", () => {
    const ssao = new SSAO(new PerspectiveCamera(), 4, 4);
    const shader = ssao.rawPass.depthMipAtlas.quad.material.fragmentShader;

    expect(shader).toContain("levels[0]");
    expect(shader).not.toMatch(/levels\[(?!\d+\]|DEPTH_MIP_LEVELS\])/);
  });
});
