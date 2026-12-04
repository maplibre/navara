// Faults planted by hand in sweep.ts, each caught here: judgeDataset judging
// an unsettled dataset against its expectation, dropping the "did not
// settle" reason, ignoring page problems; judgeRace counting an unsettled
// race as stale, ignoring page problems, reporting a failed newest fetch as
// stale; racePairs pairing a dataset with itself (an offset of 3 for three
// datasets), or accepting one dataset.
import { describe, expect, it } from "vitest";

import {
  judgeDataset,
  judgeRace,
  meetsExpectation,
  outcomeOf,
  racePairs,
} from "./sweep.js";

describe("sweep expectations", () => {
  it("derives the outcome from features and fetch failures", () => {
    expect(outcomeOf({ features: 3, asset: "1.1" })).toBe("renders");
    expect(outcomeOf({ features: 0, asset: "1.0" })).toBe("none");
    expect(outcomeOf({ features: 0, asset: "fetch failed: x" })).toBe(
      "fetch failed: x",
    );
  });

  it("matches renders and unsupported expectations", () => {
    expect(meetsExpectation("renders", "renders")).toBe(true);
    expect(meetsExpectation("renders", "none")).toBe(false);
    expect(meetsExpectation("unsupported:cmpt (Composite)", "none")).toBe(true);
    expect(meetsExpectation("unsupported:cmpt (Composite)", "renders")).toBe(
      false,
    );
    expect(meetsExpectation("renders", "fetch failed: 404")).toBe(false);
    expect(meetsExpectation(undefined, "none")).toBe(true);
    expect(meetsExpectation("bogus", "renders")).toBe(false);
  });
});

describe("sweep verdicts", () => {
  const row = {
    settled: true,
    expect: "unsupported:cmpt (Composite)",
    outcome: "none",
    problems: [] as string[],
  };

  it("passes a settled dataset that meets its expectation", () => {
    expect(judgeDataset(row)).toEqual({ verdict: "pass", reasons: [] });
  });

  it("fails on a mismatch", () => {
    expect(judgeDataset({ ...row, outcome: "renders" })).toEqual({
      verdict: "fail",
      reasons: [
        'outcome "renders" differs from expect "unsupported:cmpt (Composite)"',
      ],
    });
  });

  it("does not let a dataset that never settled meet an expectation", () => {
    // Nothing loaded yet: zero features would meet "unsupported:".
    expect(judgeDataset({ ...row, settled: false })).toEqual({
      verdict: "not run",
      reasons: ["did not settle"],
    });
    expect(
      judgeDataset({ ...row, settled: false, outcome: "renders" }).verdict,
    ).toBe("not run");
  });

  it("fails on page errors and failed requests, settled or not", () => {
    const problems = ["1 failed request (first: 404 GET https://x/a.b3dm)"];
    expect(judgeDataset({ ...row, problems })).toEqual({
      verdict: "fail",
      reasons: problems,
    });
    expect(judgeDataset({ ...row, settled: false, problems }).verdict).toBe(
      "fail",
    );
  });

  it("judges a race only once it settled", () => {
    const race = {
      settled: true,
      loadSeq: 4,
      framedSeq: 4,
      asset: "1.1",
      problems: [] as string[],
    };
    expect(judgeRace(race).verdict).toBe("pass");
    expect(judgeRace({ ...race, framedSeq: 3 })).toEqual({
      verdict: "fail",
      reasons: ["stale: framed 3, loaded 4"],
    });
    expect(judgeRace({ ...race, framedSeq: 3, settled: false })).toEqual({
      verdict: "not run",
      reasons: ["did not settle"],
    });
  });

  it("charges a race the page errors it caused, though the camera ends right", () => {
    const race = {
      settled: true,
      loadSeq: 4,
      framedSeq: 4,
      asset: "1.1",
      problems: ["1 page error (first: stale load threw)"],
    };
    expect(judgeRace(race)).toEqual({
      verdict: "fail",
      reasons: ["1 page error (first: stale load threw)"],
    });
  });

  it("reports a failed newest fetch as such, not as stale", () => {
    // The page never settles a load whose fetch failed.
    expect(
      judgeRace({
        settled: true,
        loadSeq: 4,
        framedSeq: 3,
        asset: "fetch failed: TypeError",
        problems: [],
      }),
    ).toEqual({
      verdict: "fail",
      reasons: ["newest load: fetch failed: TypeError"],
    });
  });
});

describe("racePairs", () => {
  it.each([2, 3, 4])(
    "races two distinct datasets in every pair of %i, each dataset in some",
    (n) => {
      const ids = ["a", "b", "c", "d"].slice(0, n);
      const pairs = racePairs(ids, 10);
      expect(pairs).toHaveLength(10);
      for (const [first, second] of pairs) expect(first).not.toBe(second);
      expect(new Set(pairs.flat())).toEqual(new Set(ids));
    },
  );

  it("refuses to race fewer than two datasets, unless no race is asked", () => {
    expect(() => racePairs(["a"], 1)).toThrow(/--race needs two datasets/);
    expect(racePairs(["a"], 0)).toEqual([]);
  });
});
