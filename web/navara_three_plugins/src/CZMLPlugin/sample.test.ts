import { describe, expect, it } from "vitest";

import { sampleToTime, timeToSample } from "./sample";

describe("timeToSample", () => {
  // Unevenly spaced: 1, 2 and 22 hours apart.
  const times = [0, 3_600_000, 10_800_000, 90_000_000];

  it("returns the index at a sample time", () => {
    expect(timeToSample(times, 3_600_000)).toBe(1);
    expect(timeToSample(times, 10_800_000)).toBe(2);
  });

  it("returns the fraction of the way to the next sample", () => {
    expect(timeToSample(times, 1_800_000)).toBe(0.5);
    expect(timeToSample(times, 5_400_000)).toBe(1.25);
    expect(timeToSample(times, 50_400_000)).toBe(2.5);
  });

  it("clamps a time outside the samples", () => {
    expect(timeToSample(times, -1)).toBe(0);
    expect(timeToSample(times, 100_000_000)).toBe(3);
  });

  it("returns 0 for one sample or none", () => {
    expect(timeToSample([5], 100)).toBe(0);
    expect(timeToSample([], 100)).toBe(0);
  });
});

describe("sampleToTime", () => {
  const times = [0, 3_600_000, 10_800_000, 90_000_000];

  it("returns the sample time at a whole index", () => {
    expect(sampleToTime(times, 1)).toBe(3_600_000);
    expect(sampleToTime(times, 3)).toBe(90_000_000);
  });

  it("interpolates between the two samples around a fractional index", () => {
    expect(sampleToTime(times, 0.5)).toBe(1_800_000);
    expect(sampleToTime(times, 2.5)).toBe(50_400_000);
  });

  it("clamps an index outside the samples", () => {
    expect(sampleToTime(times, -1)).toBe(0);
    expect(sampleToTime(times, 3.5)).toBe(90_000_000);
  });
});
