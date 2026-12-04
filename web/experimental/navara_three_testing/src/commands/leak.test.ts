// Faults planted by hand in leak.ts, each caught here: judgeLeak judging
// growth from unsettled cycles, ignoring an unsettled baseline, ignoring page
// problems; heldTiles ignoring the count after the previous clear; tileScale
// dividing by a baseline that holds no tile; judgeGrowth ignoring the
// baseline. Not covered: run() choosing the raw growth without --baseline
// (needs a browser).
import { describe, expect, it } from "vitest";

import {
  growthPerCycle,
  heldTiles,
  judgeGrowth,
  judgeLeak,
  subtractGrowth,
  tileScale,
  glGrowthPerCycle,
} from "./leak.js";

const rows = (f: (i: number) => Record<string, number>) =>
  Array.from({ length: 5 }, (_, i) => f(i));

describe("leak growth", () => {
  it("fits the slope after the first cycle", () => {
    const g = growthPerCycle(
      rows((i) => ({
        textures: i === 0 ? 0 : 100 + 2 * i,
        geometries: 7,
        bufferCount: 3 * i,
        gpuBytesEst: 1e6,
        retainedTiles3d: 10 * i,
      })),
    );
    expect(g.textures).toBeCloseTo(2);
    expect(g.geometries).toBe(0);
    expect(g.bufferCount).toBeCloseTo(3);
    expect(g.retainedTiles3d).toBeCloseTo(10);
  });

  it("flags only what exceeds the baseline", () => {
    const base = growthPerCycle(rows((i) => ({ retainedTiles3d: 10 * i })));
    const ds = growthPerCycle(
      rows((i) => ({
        retainedTiles3d: 10 * i,
        textures: i,
        gpuBytesEst: 1000 * i,
      })),
    );
    const { excess, flagged } = judgeGrowth(ds, { growth: base, scale: 1 });
    expect(excess.retainedTiles3d).toBeCloseTo(0);
    expect(flagged).toEqual(["textures"]);
  });

  it("judges the raw growth without a baseline", () => {
    const ds = growthPerCycle(
      rows((i) => ({ retainedTiles3d: 10 * i, gpuBytesEst: 1000 * i })),
    );
    expect(judgeGrowth(ds).flagged).toEqual(["retainedTiles3d"]);
    expect(judgeGrowth(growthPerCycle(rows(() => ({})))).flagged).toEqual([]);
  });

  it("scales the baseline by the subtracted factor", () => {
    const base = growthPerCycle(
      rows((i) => ({ retainedTiles3d: 5 * i, textures: 5 * i })),
    );
    const ds = growthPerCycle(
      rows((i) => ({ retainedTiles3d: i, textures: 3 * i })),
    );
    expect(subtractGrowth(ds, base, 0.2).textures).toBeCloseTo(2);
    expect(subtractGrowth(ds, base).textures).toBeCloseTo(-2);
  });

  it("measures a dataset's size by the tiles it holds while loaded", () => {
    // 20 tiles while loaded; 3 more kept after every clear.
    const cycles = [0, 1, 2, 3].map((i) => ({
      loadedRetained: 20 + 3 * i,
      retainedTiles3d: 3 * (i + 1),
    }));
    expect(heldTiles(cycles)).toBe(20);
    expect(heldTiles(cycles.slice(0, 1))).toBe(0);
    expect(tileScale(20, 0)).toBe(1);
  });

  it("flags a tile retention leak of the dataset's own", () => {
    // Both retain 1 tile per 10 held on delete; the dataset also keeps 2
    // tiles of its own per cycle. Its size, not its retention, scales the
    // baseline, so the extra tiles remain.
    const baseRows = Array.from({ length: 5 }, (_, i) => ({
      loadedRetained: 10 + 1 * i,
      retainedTiles3d: 1 * (i + 1),
    }));
    const dsRows = Array.from({ length: 5 }, (_, i) => ({
      loadedRetained: 40 + 6 * i,
      retainedTiles3d: 6 * (i + 1),
      textures: 6 * i,
    }));
    const base = growthPerCycle(baseRows);
    const scale = tileScale(heldTiles(dsRows), heldTiles(baseRows));
    expect(scale).toBeCloseTo(4);
    const { excess, flagged } = judgeGrowth(growthPerCycle(dsRows), {
      growth: base,
      scale,
    });
    expect(excess.retainedTiles3d).toBeCloseTo(2);
    expect(flagged).toEqual(["textures", "retainedTiles3d"]);
  });
});

describe("glGrowthPerCycle", () => {
  const snap = (n: number, buffers = 0) => ({
    textures: [
      { kind: "RGBA8 16x16", count: n, bytes: n * 1024 },
      { kind: "RGBA32F 4x1", count: 2, bytes: 128 },
    ],
    buffers: { count: buffers, bytes: buffers * 100 },
  });

  it("lists only what grows, per cycle, skipping the first cycle", () => {
    // The first cycle allocates 5 shared textures once; then one per cycle.
    const rows = glGrowthPerCycle([
      snap(5),
      snap(6, 5),
      snap(7, 10),
      snap(8, 15),
    ]);
    expect(rows).toEqual([
      { resource: "texture RGBA8 16x16", perCycle: 1, bytesPerCycle: 1024 },
      { resource: "buffer", perCycle: 5, bytesPerCycle: 500 },
    ]);
  });

  it("returns nothing without gl() snapshots", () => {
    expect(glGrowthPerCycle([undefined, undefined, undefined])).toEqual([]);
  });
});

describe("judgeLeak", () => {
  const r = {
    unsettledCycles: 0,
    baselineSettled: true,
    flagged: [] as string[],
    problems: [] as string[],
  };

  it("passes settled cycles without a flag", () => {
    expect(judgeLeak(r)).toEqual({ verdict: "pass", reasons: [] });
  });

  it("fails on a flagged kind", () => {
    expect(judgeLeak({ ...r, flagged: ["textures", "bufferCount"] })).toEqual({
      verdict: "fail",
      reasons: ["flagged: textures, bufferCount"],
    });
  });

  it("does not judge growth read before the view went idle", () => {
    expect(
      judgeLeak({ ...r, unsettledCycles: 2, flagged: ["textures"] }),
    ).toEqual({ verdict: "not run", reasons: ["2 cycles did not settle"] });
    expect(
      judgeLeak({ ...r, baselineSettled: false, flagged: ["textures"] }),
    ).toEqual({ verdict: "not run", reasons: ["the baseline did not settle"] });
  });

  it("fails on page errors and failed requests, settled or not", () => {
    const problems = ["2 page errors (first: boom)"];
    expect(judgeLeak({ ...r, problems }).verdict).toBe("fail");
    expect(judgeLeak({ ...r, unsettledCycles: 1, problems }).reasons).toEqual(
      problems,
    );
  });
});
