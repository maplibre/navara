import type { MovingObjectSampleSet } from "@navaramap/three";
import type { WebGLRenderer } from "three";
import { describe, expect, it, vi } from "vitest";

import {
  MovingObjectEvaluation,
  movingObjectCacheKey,
  movingObjectDefines,
  textureRows,
} from "./evaluation";

function sampleSet(
  objectCount: number,
  sampleCount: number,
  maxSampleCount = 2,
): MovingObjectSampleSet {
  return {
    epochMs: 1_000_000,
    objectCount,
    sampleCount,
    maxSampleCount,
    sampleTexels: new Float32Array(sampleCount * 12),
    recordTexels: new Float32Array(objectCount * 8),
    positionAt: () => undefined,
    dispose: () => {},
  };
}

function renderer(maxTextureSize: number, floatTargets: boolean) {
  const calls: unknown[] = [];
  return {
    calls,
    renderer: {
      capabilities: { maxTextureSize },
      extensions: {
        has: (name: string) =>
          name === "EXT_color_buffer_float" ? floatTargets : true,
      },
      getRenderTarget: () => null,
      setRenderTarget: vi.fn((target: unknown) => calls.push(target)),
      render: vi.fn(),
    } as unknown as WebGLRenderer,
  };
}

describe("MovingObjectEvaluation", () => {
  it("refuses a sample set over the texture size once, at creation", () => {
    const { renderer: r } = renderer(4, true);
    // 4 texels a row: 3 × 9 sample texels need 7 rows, 2 × 9 record texels 5.
    expect(() => new MovingObjectEvaluation(sampleSet(1, 9), r)).toThrow(
      /need 7 texture rows, over the limit of 4/,
    );
    expect(() => new MovingObjectEvaluation(sampleSet(9, 1), r)).toThrow(
      /need 5 texture rows, over the limit of 4/,
    );
    expect(() => new MovingObjectEvaluation(sampleSet(8, 5), r)).not.toThrow();
  });

  it("evaluates per vertex without float render targets", () => {
    const { renderer: r } = renderer(4096, false);
    const evaluation = new MovingObjectEvaluation(sampleSet(3, 6), r);
    expect(evaluation.direct).toBe(true);
    expect(evaluation.uniforms.nvr_moState0.value).toBeNull();
    evaluation.setTime(2_000_000);
    evaluation.render(r);
    expect(r.render).not.toHaveBeenCalled();
  });

  it("renders the state once per change of time, into a target one texel per object", () => {
    const { renderer: r, calls } = renderer(4096, true);
    const evaluation = new MovingObjectEvaluation(sampleSet(5000, 6), r);
    const state = evaluation.uniforms.nvr_moState0.value as {
      image: { width: number; height: number };
    };
    expect(state.image).toMatchObject({ width: 4096, height: 2 });

    evaluation.setTime(1_500_000);
    expect(evaluation.uniforms.nvr_moTimeHigh.value).toBe(500);
    expect(evaluation.uniforms.nvr_moTimeLow.value).toBe(0);
    evaluation.render(r);
    evaluation.render(r);
    evaluation.setTime(1_500_000);
    evaluation.render(r);
    expect(r.render).toHaveBeenCalledTimes(1);
    // The target is set, then the previous one restored.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBeNull();

    evaluation.setTime(1_600_000);
    evaluation.render(r);
    expect(r.render).toHaveBeenCalledTimes(2);
  });

  it("keeps sub-ms steps of the time a year after the epoch in its two halves", () => {
    const { renderer: r } = renderer(4096, true);
    const evaluation = new MovingObjectEvaluation(sampleSet(1, 2), r);
    const seconds = 31_557_600.25;
    evaluation.setTime(1_000_000 + seconds * 1000);
    const { nvr_moTimeHigh, nvr_moTimeLow } = evaluation.uniforms;
    expect(nvr_moTimeHigh.value).toBe(Math.fround(nvr_moTimeHigh.value));
    expect(nvr_moTimeLow.value).toBe(Math.fround(nvr_moTimeLow.value));
    // The high half alone is on a 2 s grid.
    expect(Math.abs(nvr_moTimeHigh.value - seconds)).toBeGreaterThan(0.1);
    expect(
      Math.abs(nvr_moTimeHigh.value + nvr_moTimeLow.value - seconds),
    ).toBeLessThan(1e-6);
  });
});

describe("movingObjectDefines", () => {
  it("searches deep enough for the longest sample list", () => {
    expect(movingObjectDefines(sampleSet(1, 1, 1), false)).toEqual({
      NVR_MO_SEARCH_STEPS: 2,
    });
    expect(movingObjectDefines(sampleSet(1, 1, 482), true)).toEqual({
      NVR_MO_SEARCH_STEPS: 10,
      NVR_MO_DIRECT: 1,
    });
    // ceil(log2(n)) halvings take a range of n samples down to one.
    for (const n of [2, 3, 4, 5, 8, 9, 1000]) {
      const steps = movingObjectDefines(
        sampleSet(1, 1, n),
        false,
      ).NVR_MO_SEARCH_STEPS;
      let range = n;
      let used = 0;
      while (range > 1) {
        range = Math.ceil(range / 2);
        used++;
      }
      expect(steps).toBeGreaterThanOrEqual(used);
    }
  });

  it("keys programs apart when their search depth or path differs", () => {
    const key = (max: number, direct: boolean) =>
      movingObjectCacheKey(movingObjectDefines(sampleSet(1, 1, max), direct));
    expect(key(2, true)).not.toBe(key(1000, true));
    expect(key(2, true)).not.toBe(key(2, false));
    expect(key(3, true)).toBe(key(4, true));
  });

  it("counts the rows of a texture", () => {
    expect(textureRows(0, 4)).toBe(1);
    expect(textureRows(4, 4)).toBe(1);
    expect(textureRows(5, 4)).toBe(2);
  });
});
