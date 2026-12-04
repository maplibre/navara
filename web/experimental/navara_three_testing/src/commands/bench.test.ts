// Faults planted by hand in bench.ts, each caught here: benchNotRun
// ignoring the first pose's idle, the last pose's (settled), or the page's
// errors and failed requests.
import { describe, expect, it } from "vitest";

import { benchNotRun } from "./bench.js";

const ok = { warmIdle: true, settled: true, errors: [], failedRequests: [] };

describe("benchNotRun", () => {
  it("counts a run that went idle at both ends of the path", () => {
    expect(benchNotRun(ok)).toEqual([]);
  });

  it("does not count a run that never went idle at either end", () => {
    expect(benchNotRun({ ...ok, warmIdle: false })).toEqual([
      "first pose: did not settle",
    ]);
    expect(benchNotRun({ ...ok, settled: false })).toEqual([
      "last pose: did not settle",
    ]);
  });

  it("does not count a page that logged problems", () => {
    expect(
      benchNotRun({ ...ok, failedRequests: ["404 GET https://x/t.png"] }),
    ).toEqual(["1 failed request (first: 404 GET https://x/t.png)"]);
  });
});
