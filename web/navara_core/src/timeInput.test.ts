import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vitest";

import { toEpochMilliseconds } from "./timeInput";

const MS = Date.UTC(2026, 6, 16, 1);
const INSTANT = Temporal.Instant.fromEpochMilliseconds(MS);

describe("toEpochMilliseconds", () => {
  it.each([
    ["a Date", new Date(MS)],
    ["a number", MS],
    ["a Temporal.Instant", INSTANT],
    ["a Temporal.ZonedDateTime", INSTANT.toZonedDateTimeISO("Asia/Tokyo")],
  ])("reads %s as the same instant", (_, time) => {
    expect(toEpochMilliseconds(time)).toBe(MS);
  });

  it("gives NaN for an invalid Date", () => {
    expect(toEpochMilliseconds(new Date(NaN))).toBeNaN();
  });

  it("takes no other object with epochMilliseconds", () => {
    // @ts-expect-error -- neither a Temporal.Instant nor a ZonedDateTime
    toEpochMilliseconds({ epochMilliseconds: MS });
  });
});
