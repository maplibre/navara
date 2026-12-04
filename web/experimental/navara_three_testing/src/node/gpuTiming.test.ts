// Faults planted by hand in gpuTiming.ts, each caught here: summarizeGpuTime
// keeping runs marked notRun, or comparing with the first counted variant
// instead of the first; measurementGaps counting a sync run of 0 frames or a
// timer error.
import { describe, expect, it } from "vitest";

import {
  checkTimer,
  measurementGaps,
  summarizeGpuTime,
  trustedMeasurement,
  type GpuTimeRun,
} from "./gpuTiming.js";
import type { GpuFrameTime, SyncFrameTime } from "./harness.js";

const timer = (gpuP50: number, frameP50: number, plausible = true) =>
  ({
    n: 240,
    gpuP50,
    gpuP90: gpuP50 * 1.2,
    frameP50,
    frameP95: frameP50,
    frameMean: frameP50,
    renderMs: 1,
    reversed: true,
    plausible,
    reasons: [],
  }) satisfies GpuFrameTime & { plausible: boolean; reasons: string[] };

const sync = (spanP50: number): SyncFrameTime => ({
  n: 240,
  spanP50,
  spanP90: spanP50 * 1.1,
  intervalP50: spanP50 + 1,
  intervalP90: spanP50 + 2,
  reversed: true,
});

describe("checkTimer", () => {
  it("accepts GPU time within the frame interval", () => {
    expect(checkTimer({ gpuP50: 5, frameP50: 6.4 })).toEqual({
      plausible: true,
      reasons: [],
    });
  });

  it("accepts a GPU-bound frame within the tolerance", () => {
    expect(checkTimer({ gpuP50: 6.9, frameP50: 6.4 }).plausible).toBe(true);
  });

  it("rejects GPU time above the frame interval", () => {
    const r = checkTimer({ gpuP50: 10.18, frameP50: 6.4 });
    expect(r.plausible).toBe(false);
    expect(r.reasons[0]).toMatch(/frame interval/);
  });

  it("rejects GPU time above the synchronized frame", () => {
    const r = checkTimer({ gpuP50: 9, frameP50: 11 }, { intervalP50: 6 });
    expect(r.plausible).toBe(false);
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toMatch(/synchronized/);
  });

  it("rejects a timer without samples", () => {
    expect(checkTimer({ gpuP50: NaN, frameP50: 5 }).plausible).toBe(false);
  });
});

describe("summarizeGpuTime", () => {
  const runs: GpuTimeRun[] = [
    { round: 0, case: "c", variant: "a", timer: timer(3, 6), sync: sync(4) },
    { round: 0, case: "c", variant: "b", timer: timer(4, 6), sync: sync(5) },
    { round: 1, case: "c", variant: "b", timer: timer(4, 6), sync: sync(7) },
    { round: 1, case: "c", variant: "a", timer: timer(3, 6), sync: sync(6) },
    { round: 2, case: "c", variant: "a", timer: timer(30, 6, false) },
    { round: 2, case: "c", variant: "b", timer: { error: "no ext" } },
  ];

  it("takes medians over rounds and compares against the first variant", () => {
    const [a, b] = summarizeGpuTime(runs);
    expect(a).toMatchObject({
      case: "c",
      variant: "a",
      rounds: 3,
      syncSpanRange: [4, 6],
      timerGpuP50: 3,
    });
    expect(a.syncSpanP50).toBe(6);
    expect(b.syncSpanP50).toBe(7);
    expect(b.syncVsFirst).toBeCloseTo(1 / 6);
    expect(a.syncVsFirst).toBeUndefined();
  });

  it("marks a variant untrusted when any round's timer is", () => {
    const [a, b] = summarizeGpuTime(runs);
    expect(a.timerPlausible).toBe(false);
    expect(b.timerPlausible).toBe(false);
    expect(trustedMeasurement([a, b])).toBe("sync");
  });

  it("trusts the timer only when every row is plausible", () => {
    const ok = summarizeGpuTime(runs.slice(0, 4));
    expect(ok.every((s) => s.timerPlausible)).toBe(true);
    expect(trustedMeasurement(ok)).toBe("timer");
    expect(trustedMeasurement([])).toBe("none");
  });

  it("leaves out runs that did not count", () => {
    const [a] = summarizeGpuTime([
      runs[0],
      { ...runs[3], sync: sync(60), notRun: ["page did not settle"] },
    ]);
    expect(a.rounds).toBe(1);
    expect(a.syncSpanP50).toBe(4);
    expect(summarizeGpuTime([{ ...runs[0], notRun: ["x"] }])).toEqual([]);
  });

  it("compares with the first variant only, not the first one counted", () => {
    const [b] = summarizeGpuTime([
      { ...runs[0], notRun: ["page did not settle"] },
      runs[1],
    ]);
    expect(b.variant).toBe("b");
    expect(b.syncVsFirst).toBeUndefined();
    expect(b.timerVsFirst).toBeUndefined();
    // a's first run did not count, its second did: b compares with a.
    const [b2, a2] = summarizeGpuTime([
      { ...runs[0], notRun: ["page did not settle"] },
      runs[1],
      runs[2],
      runs[3],
    ]);
    expect([b2.variant, a2.variant]).toEqual(["b", "a"]);
    expect(b2.syncVsFirst).toBeCloseTo(1 / 6);
    expect(a2.syncVsFirst).toBeUndefined();
  });

  it("leaves timer fields empty in sync-only runs", () => {
    const [s] = summarizeGpuTime([
      { round: 0, case: "c", variant: "a", sync: sync(4) },
    ]);
    expect(s.timerPlausible).toBeUndefined();
    expect(s.timerGpuP50).toBeUndefined();
    expect(trustedMeasurement([s])).toBe("sync");
  });
});

describe("measurementGaps", () => {
  it("counts a run with a synchronized or a timer value", () => {
    expect(measurementGaps({ sync: sync(4) })).toEqual([]);
    expect(measurementGaps({ timer: timer(3, 6) })).toEqual([]);
    expect(
      measurementGaps({ timer: { error: "no ext" }, sync: sync(4) }),
    ).toEqual([]);
  });

  it("names what measured nothing", () => {
    expect(measurementGaps({ timer: { error: "no ext" } })).toEqual([
      "timer: no ext",
    ]);
    expect(
      measurementGaps({
        timer: { ...timer(3, 6), n: 0 },
        sync: { ...sync(4), n: 0 },
      }),
    ).toEqual(["timer: 0 frames", "sync: 0 frames"]);
    expect(measurementGaps({})).toEqual(["nothing measured"]);
  });
});
