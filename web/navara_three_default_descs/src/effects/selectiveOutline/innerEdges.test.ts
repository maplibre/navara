import { DepthTexture, PerspectiveCamera, ShaderMaterial } from "three";
import { describe, expect, it } from "vitest";

import {
  INNER_EDGES_DEFINE,
  createInnerEdgeUniforms,
  updateInnerEdges,
  type InnerEdgeSettings,
} from "./innerEdges";

const material = () =>
  new ShaderMaterial({ defines: {}, uniforms: createInnerEdgeUniforms() });

const settings = (
  overrides: Partial<InnerEdgeSettings> = {},
): InnerEdgeSettings => ({
  enabled: true,
  threshold: 0.5,
  fadeDistance: [700, 1200],
  ...overrides,
});

const camera = new PerspectiveCamera(60, 1, 2, 5000);
const depth = new DepthTexture(4, 4);

describe("updateInnerEdges", () => {
  it("leaves the define off and the program untouched when disabled", () => {
    const m = material();
    const version = m.version;
    updateInnerEdges(m, settings({ enabled: false }), {
      depth,
      camera,
      height: 800,
    });
    expect(INNER_EDGES_DEFINE in m.defines).toBe(false);
    expect(m.version).toBe(version);
  });

  it("turns the define on once and off again", () => {
    const m = material();
    const version = m.version;
    const frame = { depth, camera, height: 800 };

    updateInnerEdges(m, settings(), frame);
    updateInnerEdges(m, settings(), frame);
    expect(INNER_EDGES_DEFINE in m.defines).toBe(true);
    expect(m.version).toBe(version + 1);

    updateInnerEdges(m, settings({ enabled: false }), frame);
    expect(INNER_EDGES_DEFINE in m.defines).toBe(false);
    expect(m.version).toBe(version + 2);
  });

  it("stays off without a depth copy", () => {
    const m = material();
    updateInnerEdges(m, settings(), {
      depth: undefined,
      camera,
      height: 800,
    });
    expect(INNER_EDGES_DEFINE in m.defines).toBe(false);
  });

  it("sets the depth, camera, threshold and fade uniforms", () => {
    const m = material();
    updateInnerEdges(m, settings({ threshold: 0.8 }), {
      depth,
      camera,
      height: 800,
    });
    const u = m.uniforms;
    expect(u.tDepth.value).toBe(depth);
    expect(u.cameraNear.value).toBe(2);
    expect(u.cameraFar.value).toBe(5000);
    // One pixel of an 800 px tall view with a 60° vertical field of view.
    expect(u.pixelAngle.value).toBeCloseTo((2 * Math.tan(Math.PI / 6)) / 800);
    expect(u.innerEdgeThreshold.value).toBe(0.8);
    expect(u.innerEdgeFade.value.toArray()).toEqual([700, 1200]);
  });

  it("turns an endless fade into no fade", () => {
    const m = material();
    updateInnerEdges(m, settings({ fadeDistance: [700, Infinity] }), {
      depth,
      camera,
      height: 800,
    });
    expect(m.uniforms.innerEdgeFade.value.toArray()).toEqual([0, 0]);
  });
});
