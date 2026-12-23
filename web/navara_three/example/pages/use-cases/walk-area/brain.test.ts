import { describe, expect, it } from "vitest";

import { field, polygon, square } from "./areaFixture";
import {
  type Brain,
  decide,
  leavesAt,
  pace,
  PACE,
  PAUSE,
  stand,
} from "./brain";
import { AreaWalker } from "./walker";

const person = { radius: 0.3, maxSpeed: 1.4 };
const plaza = () => field([polygon("plaza", [square(-5, -5, 5, 5)])]);

// A fixed sequence (mulberry32), so that a run repeats.
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const speed = ({ east, north }: { east: number; north: number }) =>
  Math.hypot(east, north);

describe("decide", () => {
  it("walks to its target, stands there for a pause, then leaves for another point", () => {
    const f = plaza();
    const random = seeded(1);
    const walker = new AreaWalker({ east: 0, north: 0 }, person, f);
    const brain: Brain = { walker, target: { east: 2, north: 0 }, leavesAt: 0 };

    expect(decide(brain, f, ["plaza"], 0, random)).toEqual({
      east: person.maxSpeed,
      north: 0,
    });

    walker.position = { east: 2, north: 0 };
    expect(speed(decide(brain, f, ["plaza"], 10, random))).toBe(0);
    expect(brain.target).toBeUndefined();
    expect(brain.leavesAt).toBeGreaterThanOrEqual(10 + PAUSE.least);
    expect(brain.leavesAt).toBeLessThanOrEqual(10 + PAUSE.most);
    expect(
      speed(decide(brain, f, ["plaza"], brain.leavesAt - 0.01, random)),
    ).toBe(0);

    const off = decide(brain, f, ["plaza"], brain.leavesAt, random);
    expect(speed(off)).toBeCloseTo(person.maxSpeed, 9);
    expect(brain.target).toBeDefined();
    expect(f.polygonsAt(brain.target ?? { east: 99, north: 99 })).toEqual([
      "plaza",
    ]);
  });

  it("stands where it is told to, until the pause is over", () => {
    const f = plaza();
    const brain: Brain = {
      walker: new AreaWalker({ east: 0, north: 0 }, person, f),
      target: { east: 2, north: 0 },
      leavesAt: 0,
    };
    stand(brain, 5, () => 0.5);
    expect(brain.leavesAt).toBe(7);
    expect(speed(decide(brain, f, ["plaza"], 6.99, seeded(2)))).toBe(0);
    expect(speed(decide(brain, f, ["plaza"], 7, seeded(2)))).toBeCloseTo(
      person.maxSpeed,
      9,
    );
  });

  it("keeps its pause when told to stand again while standing", () => {
    const f = plaza();
    const brain: Brain = {
      walker: new AreaWalker({ east: 0, north: 0 }, person, f),
      target: { east: 2, north: 0 },
      leavesAt: 0,
    };
    stand(brain, 5, () => 0.5);
    stand(brain, 6.9, () => 0.5);
    expect(brain.leavesAt).toBe(7);
  });

  it("stands still where the island has no room for it", () => {
    const f = plaza();
    const brain: Brain = {
      walker: new AreaWalker({ east: 0, north: 0 }, person, f),
      leavesAt: 0,
    };
    expect(decide(brain, f, [], 1, seeded(3))).toEqual({ east: 0, north: 0 });
    expect(decide(brain, undefined, ["plaza"], 1, seeded(3))).toEqual({
      east: 0,
      north: 0,
    });
  });
});

describe("the crowd's spread", () => {
  it("has the walkers leave at different times", () => {
    expect(leavesAt(0, () => 0)).toBe(PAUSE.least);
    expect(leavesAt(0, () => 1)).toBe(PAUSE.most);
  });

  it("paces each walker within the spread around the crowd's speed", () => {
    expect(pace(1.4, () => 0)).toBeCloseTo(1.4 * PACE.slowest, 9);
    expect(pace(1.4, () => 1)).toBeCloseTo(1.4 * PACE.fastest, 9);
    const random = seeded(4);
    for (let i = 0; i < 100; i++) {
      const v = pace(1.4, random);
      expect(v).toBeGreaterThanOrEqual(1.4 * PACE.slowest);
      expect(v).toBeLessThanOrEqual(1.4 * PACE.fastest);
    }
  });
});
