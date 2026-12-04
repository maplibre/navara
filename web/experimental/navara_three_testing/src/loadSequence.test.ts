// Faults planted by hand in loadSequence.ts, each caught here: pending()
// cleared by a stale load's settle or end, or left set after invalidate.
import { describe, expect, it } from "vitest";

import { createLoadSequence } from "./loadSequence.js";

describe("createLoadSequence", () => {
  it("lets only the newest load settle", () => {
    const loads = createLoadSequence();
    const a = loads.begin();
    const b = loads.begin();
    expect(loads.isLatest(a)).toBe(false);
    expect(loads.isLatest(b)).toBe(true);
    expect(loads.settle(a)).toBe(false);
    expect(loads.state).toEqual({ started: 2, settled: 0 });
    expect(loads.settle(b)).toBe(true);
    expect(loads.state).toEqual({ started: 2, settled: 2 });
  });

  it("has a load pending until the newest one settles or ends", () => {
    const loads = createLoadSequence();
    expect(loads.pending()).toBe(false);
    const a = loads.begin();
    const b = loads.begin();
    loads.settle(a);
    loads.end(a);
    expect(loads.pending()).toBe(true);
    loads.end(b);
    expect(loads.pending()).toBe(false);
    loads.settle(loads.begin());
    expect(loads.pending()).toBe(false);
    loads.begin();
    loads.invalidate();
    expect(loads.pending()).toBe(false);
  });

  it("makes loads in flight stale on invalidate", () => {
    const loads = createLoadSequence();
    const a = loads.begin();
    loads.invalidate();
    expect(loads.isLatest(a)).toBe(false);
    expect(loads.settle(a)).toBe(false);
    expect(loads.state.started).toBe(2);
    expect(loads.begin()).toBe(3);
  });
});
