import { DepthTexture, PerspectiveCamera, ShaderMaterial } from "three";
import { describe, expect, it } from "vitest";

import {
  INNER_EDGES_DEFINE,
  createInnerEdgeUniforms,
  updateInnerEdges,
} from "./innerEdges";

const material = () =>
  new ShaderMaterial({ defines: {}, uniforms: createInnerEdgeUniforms() });

const camera = new PerspectiveCamera(60, 2, 2, 5000);
const depth = new DepthTexture(4, 4);

describe("updateInnerEdges", () => {
  it("leaves the define off and the program untouched when disabled", () => {
    const m = material();
    const version = m.version;
    updateInnerEdges(m, false, 0.5, undefined, depth, camera);
    expect(INNER_EDGES_DEFINE in m.defines).toBe(false);
    expect(m.version).toBe(version);
  });

  it("turns the define on once and off again", () => {
    const m = material();
    const version = m.version;

    updateInnerEdges(m, true, 0.5, undefined, depth, camera);
    updateInnerEdges(m, true, 0.5, undefined, depth, camera);
    expect(INNER_EDGES_DEFINE in m.defines).toBe(true);
    expect(m.version).toBe(version + 1);

    updateInnerEdges(m, false, 0.5, undefined, depth, camera);
    expect(INNER_EDGES_DEFINE in m.defines).toBe(false);
    expect(m.version).toBe(version + 2);
  });

  it("stays off without a depth copy", () => {
    const m = material();
    updateInnerEdges(m, true, 0.5, undefined, undefined, camera);
    expect(INNER_EDGES_DEFINE in m.defines).toBe(false);
  });

  it("sets the depth, camera, threshold and fade uniforms", () => {
    const m = material();
    updateInnerEdges(m, true, 0.8, [700, 1200], depth, camera);
    const u = m.uniforms;
    expect(u.tDepth.value).toBe(depth);
    expect(u.cameraNear.value).toBe(2);
    expect(u.cameraFar.value).toBe(5000);
    // tan(30°), horizontally scaled by the aspect ratio 2.
    const tan = Math.tan(Math.PI / 6);
    expect(u.tanHalfFov.value.x).toBeCloseTo(tan * 2);
    expect(u.tanHalfFov.value.y).toBeCloseTo(tan);
    expect(u.innerEdgeThreshold.value).toBe(0.8);
    expect(u.innerEdgeFade.value.toArray()).toEqual([700, 1200, 1]);
  });

  it("turns the fade off when it is unset", () => {
    const m = material();
    updateInnerEdges(m, true, 0.5, [700, 1200], depth, camera);
    updateInnerEdges(m, true, 0.5, undefined, depth, camera);
    expect(m.uniforms.innerEdgeFade.value.z).toBe(0);
  });
});
