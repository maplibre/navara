// Faults planted by hand in gpuTime.ts, each caught here: runNotRun dropping
// the page's reasons or the measurement gaps (a timer-only run without the
// extension counted).
import { describe, expect, it } from "vitest";

import { runNotRun } from "./gpuTime.js";

const page = { idle: true, errors: [], failedRequests: [] };

describe("runNotRun", () => {
  it("counts a run with a number from a page that counted", () => {
    const sync = {
      n: 240,
      spanP50: 4,
      spanP90: 5,
      intervalP50: 5,
      intervalP90: 6,
      reversed: true,
    };
    expect(runNotRun({ sync }, page)).toEqual([]);
  });

  it("does not count a timer-only run without the extension", () => {
    expect(runNotRun({ timer: { error: "no ext" } }, page)).toEqual([
      "timer: no ext",
    ]);
  });

  it("does not count a page that never settled", () => {
    expect(
      runNotRun({ timer: { error: "no ext" } }, { ...page, idle: false }),
    ).toEqual(["page did not settle", "timer: no ext"]);
  });
});
