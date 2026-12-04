// Faults planted by hand in pickAccuracy.ts, each caught here:
// summarizeAccuracy counting a row without a pick, or without a pick on the
// bare ellipsoid, dropping the page's own reasons, taking heights of 50 m
// and over as ellipsoid picks.
import { describe, expect, it } from "vitest";

import { summarizeAccuracy } from "./pickAccuracy.js";

const pick = (h: number, err: number | null, dist = 1000) => ({
  dist,
  h,
  err,
});

describe("summarizeAccuracy", () => {
  it("reports the largest along-ray error of the ellipsoid picks", () => {
    const row = summarizeAccuracy(
      [pick(0.2, 0.5), pick(-3, -1.5, 3000), pick(120, 9), null],
      [],
    );
    expect(row).toMatchObject({
      notRun: [],
      picks: 3,
      onEllipsoid: 2,
      maxAlongRayErrM: 1.5,
      maxDistKm: 3,
    });
  });

  it("is not run without a pick, or without one on the bare ellipsoid", () => {
    expect(summarizeAccuracy([null, null], [])).toMatchObject({
      notRun: ["no pick"],
      maxAlongRayErrM: undefined,
    });
    expect(
      summarizeAccuracy([pick(50, 2), pick(80, 3), pick(1, null)], []).notRun,
    ).toEqual(["no pick on the bare ellipsoid (|height| < 50 m)"]);
  });

  it("keeps the page's reasons", () => {
    expect(
      summarizeAccuracy([pick(0, 0.1)], ["page did not settle"]).notRun,
    ).toEqual(["page did not settle"]);
  });
});
