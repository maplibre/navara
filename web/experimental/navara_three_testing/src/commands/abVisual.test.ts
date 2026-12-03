// Faults planted by hand in abVisual.ts, each caught here: judgeAgainstFloor
// ignoring captures that do not count (notCounted).
import { describe, expect, it } from "vitest";

import { judgeAgainstFloor } from "./abVisual.js";

const pair = (a: string, b: string, over8pct: number, ssim: number) => ({
  a,
  b,
  over8pct,
  ssim,
});

describe("judgeAgainstFloor", () => {
  it("flags an outlier capture instead of reading it as a regression", () => {
    // One baseline capture missed a basemap tile: B/B is as large as the
    // first A/B, while the second A/B is identical.
    const v = judgeAgainstFloor(
      [pair("a", "a2", 0.07, 0.998), pair("b", "b2", 1.3, 0.97)],
      [pair("a", "b", 1.3, 0.97), pair("a2", "b2", 0.001, 0.9999)],
    );
    expect(v.verdict).toMatch(/^unstable captures \(b vs b2\)/);
  });

  it("reports not run when a capture does not count, whatever the scores", () => {
    const self = [pair("a", "a2", 0.02, 0.999), pair("b", "b2", 0.03, 0.999)];
    const cross = [pair("a", "b", 2, 0.95), pair("a2", "b2", 2.1, 0.95)];
    expect(judgeAgainstFloor(self, cross, []).verdict).toBe("differs");
    const v = judgeAgainstFloor(self, cross, [
      "b2 did not settle",
      "a 1 failed request (first: 503 GET https://x)",
    ]);
    expect(v.verdict).toBe(
      "not run: b2 did not settle; a 1 failed request (first: 503 GET https://x)",
    );
    expect(v.floorOver8pct).toBe(0.03);
  });

  it("reports a difference only when every repeat exceeds the floor", () => {
    const self = [pair("a", "a2", 0.02, 0.999), pair("b", "b2", 0.03, 0.999)];
    expect(
      judgeAgainstFloor(self, [
        pair("a", "b", 2, 0.95),
        pair("a2", "b2", 2.1, 0.95),
      ]).verdict,
    ).toBe("differs");
    expect(
      judgeAgainstFloor(self, [
        pair("a", "b", 0.01, 0.9995),
        pair("a2", "b2", 0.02, 0.9992),
      ]).verdict,
    ).toBe("within floor");
    expect(
      judgeAgainstFloor(self, [
        pair("a", "b", 2, 0.95),
        pair("a2", "b2", 0.01, 0.9995),
      ]).verdict,
    ).toMatch(/^inconsistent/);
  });
});
