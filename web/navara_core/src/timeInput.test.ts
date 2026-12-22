import { describe, expect, it } from "vitest";

import { toEpochMilliseconds } from "./timeInput";

const MS = Date.UTC(2026, 6, 16, 1);

describe("toEpochMilliseconds", () => {
  it("reads a Date, a number and an object with epochMilliseconds as the same instant", () => {
    expect(toEpochMilliseconds(new Date(MS))).toBe(MS);
    expect(toEpochMilliseconds(MS)).toBe(MS);
    expect(toEpochMilliseconds({ epochMilliseconds: MS })).toBe(MS);
  });

  it("reads epochMilliseconds from a prototype getter and never calls valueOf, as Temporal values require", () => {
    class Instant {
      get epochMilliseconds() {
        return MS;
      }
      valueOf(): never {
        throw new TypeError("Cannot use valueOf");
      }
    }
    expect(toEpochMilliseconds(new Instant())).toBe(MS);
  });

  it("gives NaN for an invalid Date", () => {
    expect(toEpochMilliseconds(new Date(NaN))).toBeNaN();
  });
});
