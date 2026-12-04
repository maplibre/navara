// Faults planted by hand in shaderSweep.ts, each caught here: captureShots
// defaulting to 1 screenshot; syncWarmup skipping the converge frames when
// the timer run could not render them.
import { describe, expect, it } from "vitest";

import {
  captureShots,
  configAssignments,
  configKeys,
  costRuns,
  roundOrder,
  syncWarmup,
  validateSpec,
  type SweepSpec,
} from "./shaderSweep.js";

const spec: SweepSpec = {
  reference: "ultra",
  maskFrom: "off",
  base: { enabled: true },
  configs: [
    { name: "ultra", set: { steps: 256 } },
    { name: "s16", set: { steps: 16, jitter: "temporal" } },
    { name: "off", set: { enabled: false } },
  ],
};

describe("shader-sweep spec", () => {
  it("renders the converge frames in the synchronized run when the timer could not", () => {
    expect(
      syncWarmup({ error: "no EXT_disjoint_timer_query_webgl2" }, 180),
    ).toBe(180);
    expect(syncWarmup({ gpuP50: 3 }, 180)).toBeUndefined();
  });

  it("averages 8 screenshots unless the spec says otherwise", () => {
    expect(captureShots(spec)).toBe(8);
    expect(captureShots({ shots: 3 })).toBe(3);
  });

  it("collects every key any config or base sets", () => {
    expect(configKeys(spec).sort()).toEqual(["enabled", "jitter", "steps"]);
  });

  it("assigns base first, then the config's set", () => {
    expect(configAssignments(spec, spec.configs[2])).toEqual({
      enabled: false,
    });
    expect(configAssignments(spec, spec.configs[1])).toEqual({
      enabled: true,
      steps: 16,
      jitter: "temporal",
    });
  });

  it("rejects unknown reference, maskFrom and duplicate names", () => {
    expect(() => validateSpec(spec)).not.toThrow();
    expect(() => validateSpec({ ...spec, reference: "x" })).toThrow(/x/);
    expect(() => validateSpec({ ...spec, maskFrom: "y" })).toThrow(/y/);
    expect(() =>
      validateSpec({ ...spec, configs: [...spec.configs, spec.configs[0]] }),
    ).toThrow(/duplicate/);
  });
});

describe("shader-sweep cost rounds", () => {
  it("rotates the order by one per round, so each config takes every position", () => {
    const names = ["a", "b", "c"];
    expect(roundOrder(names, 0)).toEqual(["a", "b", "c"]);
    expect(roundOrder(names, 1)).toEqual(["b", "c", "a"]);
    expect(roundOrder(names, 2)).toEqual(["c", "a", "b"]);
    expect(roundOrder(names, 3)).toEqual(["a", "b", "c"]);
    expect(roundOrder(names, 4)).toEqual(["b", "c", "a"]);
    expect(roundOrder([], 1)).toEqual([]);
  });

  // Round 2 is slower overall (drift); the cost is paired within a round,
  // so the drift cancels where an unpaired difference would not.
  const rounds = [
    new Map([
      ["ultra", 10],
      ["s16", 7],
      ["off", 5],
    ]),
    new Map([
      ["ultra", 14],
      ["s16", 11],
      ["off", 9],
    ]),
    new Map([
      ["ultra", 11],
      ["s16", 9],
      ["off", 5],
    ]),
    new Map([
      ["ultra", 12],
      ["s16", 9],
      ["off", 6],
    ]),
  ];

  it("pairs each config with the effect-off config of the same round", () => {
    const c = costRuns(rounds, ["ultra", "s16", "off"], "off");
    expect(c.get("ultra")).toEqual({
      syncRuns: [10, 14, 11, 12],
      costRuns: [5, 5, 6, 6],
      costMin: 5,
      costMax: 6,
      costMedian: 5.5,
    });
    expect(c.get("s16")?.costRuns).toEqual([2, 2, 4, 3]);
    expect(c.get("s16")?.costMedian).toBe(2.5);
    expect(c.get("off")?.costRuns).toEqual([0, 0, 0, 0]);
  });

  it("takes min, max and median over the sorted costs, not the round order", () => {
    const unsorted = [
      new Map([
        ["a", 8],
        ["off", 5],
      ]),
      new Map([
        ["a", 14],
        ["off", 7],
      ]),
      new Map([
        ["a", 7],
        ["off", 6],
      ]),
    ];
    expect(costRuns(unsorted, ["a"], "off").get("a")).toEqual({
      syncRuns: [8, 14, 7],
      costRuns: [3, 7, 1],
      costMin: 1,
      costMax: 7,
      costMedian: 3,
    });
  });

  it("reports sync time only without an effect-off config", () => {
    expect(costRuns(rounds, ["s16"]).get("s16")).toEqual({
      syncRuns: [7, 11, 9, 9],
    });
  });

  it("rejects a round that misses a config", () => {
    const missing = [
      rounds[0],
      new Map([
        ["ultra", 1],
        ["off", 1],
      ]),
    ];
    expect(() => costRuns(missing, ["s16"], "off")).toThrow(/round 2.*s16/);
    expect(() => costRuns(missing, ["ultra"], "s16")).toThrow(/round 2.*s16/);
  });
});
