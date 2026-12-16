import { describe, expect, it, vi } from "vitest";

import { packMovingObjects } from "./movingObjects";

/** The arrays the WASM packer received. */
const received = vi.hoisted(() => ({
  counts: new Uint32Array(),
  times: new Float64Array(),
  positions: new Float64Array(),
  availability: new Float64Array(),
}));

vi.mock("@navaramap/engine-api", () => ({
  MovingObjectSamples: class {
    constructor(
      counts: Uint32Array,
      times: Float64Array,
      positions: Float64Array,
      availability: Float64Array,
    ) {
      Object.assign(received, { counts, times, positions, availability });
    }
    epochMs = 0;
    objectCount = 0;
    sampleCount = 0;
    maxSampleCount = 0;
    sampleTexels() {
      return new Float32Array();
    }
    recordTexels() {
      return new Float32Array();
    }
    positionAt() {
      return undefined;
    }
    free() {}
  },
}));

describe("packMovingObjects", () => {
  it("leaves out only an object whose positions do not match its times", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    packMovingObjects([
      { times: [1, 2], positions: [10, 20, 0, 11, 21, 0] },
      { times: [1, 2], positions: [10, 20, 0, 11, 21, 0, 99] },
      { times: [3], positions: [12, 22, 5], availability: [0, 9] },
    ]);
    expect([...received.counts]).toEqual([2, 0, 1]);
    expect([...received.times]).toEqual([1, 2, 3]);
    expect([...received.positions]).toEqual([10, 20, 0, 11, 21, 0, 12, 22, 5]);
    expect([...received.availability]).toEqual([
      -Infinity,
      Infinity,
      -Infinity,
      Infinity,
      0,
      9,
    ]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
