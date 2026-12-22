/**
 * standard: CZML Guide, "Interval" and "InterpolatableProperty" (times are
 * ISO 8601 strings), read as ECMA-262 "Date Time String Format" reads them.
 * ref: https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/InterpolatableProperty
 * ref: https://tc39.es/ecma262/#sec-date-time-string-format
 */
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { loadTemporal } from "../temporal";

import { parseIsoTime } from "./time";

// A zone with daylight saving time, where a local time can be skipped or
// repeated.
vi.stubEnv("TZ", "America/New_York");

beforeAll(async () => {
  await loadTemporal();
});

describe("parseIsoTime", () => {
  it("runs in a zone with daylight saving time", () => {
    expect(new Date(2024, 0, 1).getTimezoneOffset()).toBe(300);
    expect(new Date(2024, 6, 1).getTimezoneOffset()).toBe(240);
  });

  it("reads every ISO 8601 date and date-time as ECMAScript does", () => {
    const pad = (n: number, length = 2) => String(n).padStart(length, "0");
    const seen = new Set<string>();
    fc.assert(
      fc.property(
        fc.record({
          year: fc.integer({ min: 1, max: 9999 }),
          month: fc.integer({ min: 1, max: 12 }),
          day: fc.integer({ min: 1, max: 28 }),
          hour: fc.integer({ min: 0, max: 24 }),
          minute: fc.integer({ min: 0, max: 59 }),
          second: fc.integer({ min: 0, max: 59 }),
          fraction: fc.integer({ min: 0, max: 999_999 }),
          form: fc.constantFrom(
            "year",
            "month",
            "date",
            "minute",
            "second",
            "fraction",
          ),
          zone: fc.constantFrom("", "Z", "+09:00", "-0330"),
        }),
        (s) => {
          let text = pad(s.year, 4);
          if (s.form !== "year") text += `-${pad(s.month)}`;
          if (s.form !== "year" && s.form !== "month") text += `-${pad(s.day)}`;
          if (["minute", "second", "fraction"].includes(s.form)) {
            const end = s.hour === 24;
            text += `T${pad(s.hour)}:${pad(end ? 0 : s.minute)}`;
            if (s.form !== "minute") text += `:${pad(end ? 0 : s.second)}`;
            if (s.form === "fraction") {
              text += `.${pad(end ? 0 : s.fraction, 6)}`;
            }
            text += s.zone;
            seen.add(`${s.form} ${s.zone} ${end ? "24:00" : ""}`);
          }
          expect({ text, ms: parseIsoTime(text) }).toEqual({
            text,
            ms: Date.parse(text),
          });
        },
      ),
      { seed: 42, numRuns: 2000 },
    );
    expect(seen.size).toBe(3 * 4 * 2);
  });

  it("reads a local time that daylight saving skips or repeats as ECMAScript does", () => {
    for (const text of ["2024-03-10T02:30:00", "2024-11-03T01:30:00"]) {
      expect(parseIsoTime(text)).toBe(Date.parse(text));
    }
  });

  it("reads a date-time separated by a space", () => {
    expect(parseIsoTime("2024-01-02 03:04:05Z")).toBe(
      Date.UTC(2024, 0, 2, 3, 4, 5),
    );
  });

  it("reads a local time as UTC on a system without a zone", () => {
    vi.stubEnv("TZ", "Etc/Unknown");
    try {
      expect(parseIsoTime("2024-03-01T12:00:00")).toBe(
        Date.UTC(2024, 2, 1, 12),
      );
    } finally {
      vi.stubEnv("TZ", "America/New_York");
    }
  });

  it("drops the digits past the millisecond, however many", () => {
    const text = "1969-12-31T23:59:58.123999999999Z";
    expect(parseIsoTime(text)).toBe(Date.parse(text));
  });

  it("is NaN for what is not an ISO 8601 time", () => {
    for (const text of [
      "",
      "soon",
      "Mar 1 2024",
      "Fri, 01 Mar 2024 00:00:00 GMT",
      "2024/03/01",
      "20240301T000000Z",
      "2024-03-01T00:00:05123Z",
      "2024-02-30",
      "2024-06-30T23:59:60Z",
      "2024-13-01T00:00:00Z",
      "2024-01-01T24:30:00Z",
      "2024-01-01T25:00:00Z",
    ]) {
      expect({ text, ms: parseIsoTime(text) }).toEqual({ text, ms: NaN });
    }
  });
});
