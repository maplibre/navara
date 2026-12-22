import { describe, expect, it } from "vitest";

import { wantedFrom } from "./input";

const speeds = { walk: 1.4, dash: 4 };
const keys = (...codes: string[]) => new Set(codes);

describe("wantedFrom", () => {
  it("walks ahead along the heading", () => {
    expect(wantedFrom(keys("KeyW"), 0, speeds)).toEqual({
      east: 0,
      north: 1.4,
    });
    const east = wantedFrom(keys("KeyW"), 90, speeds);
    expect(east.east).toBeCloseTo(1.4);
    expect(east.north).toBeCloseTo(0);
  });

  it("steps across the heading, A to the left", () => {
    const left = wantedFrom(keys("KeyA"), 0, speeds);
    expect(left.east).toBeCloseTo(-1.4);
    expect(left.north).toBeCloseTo(0);
    const back = wantedFrom(keys("KeyS"), 90, speeds);
    expect(back.east).toBeCloseTo(-1.4);
  });

  it("dashes with Shift", () => {
    expect(wantedFrom(keys("KeyW", "ShiftLeft"), 0, speeds).north).toBeCloseTo(
      4,
    );
  });

  it("is no faster on a diagonal and stands still on opposite keys", () => {
    const v = wantedFrom(keys("KeyW", "KeyD"), 0, speeds);
    expect(Math.hypot(v.east, v.north)).toBeCloseTo(1.4);
    expect(v.east).toBeCloseTo(v.north);
    expect(wantedFrom(keys("KeyW", "KeyS"), 45, speeds)).toEqual({
      east: 0,
      north: 0,
    });
    expect(wantedFrom(keys(), 0, speeds)).toEqual({ east: 0, north: 0 });
  });
});
