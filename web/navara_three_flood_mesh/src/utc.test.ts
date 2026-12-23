/**
 * standard: CF 1.11 §4.4 (time coordinate, the reference time of `units`,
 * as UDUNITS writes it). A date-time without a zone is UTC, whatever the
 * zone of the machine; a form it does not know is NaN.
 * ref: https://cfconventions.org/Data/cf-conventions/cf-conventions-1.11/cf-conventions.html#time-coordinate
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseUtc } from "./utc";

// A zone away from UTC, where reading a date-time as local time shows.
process.env.TZ = "Asia/Tokyo";

describe("parseUtc", () => {
  it("runs in a zone 9 h east of UTC", () => {
    expect(new Date(2000, 0, 1).getTimezoneOffset()).toBe(-540);
  });

  it("reads a date-time without a zone as UTC", () => {
    const utc = Date.UTC(2024, 9, 20, 21);
    expect(parseUtc("2024-10-20 21:00")).toBe(utc);
    expect(parseUtc("2024-10-20T21:00:00")).toBe(utc);
    expect(parseUtc("2024/10/20 21:00")).toBe(utc);
    expect(parseUtc("2024-10-20")).toBe(Date.UTC(2024, 9, 20));
  });

  it("reads a single-digit hour", () => {
    expect(parseUtc("2023/10/2 9:00")).toBe(Date.UTC(2023, 9, 2, 9));
    expect(parseUtc("2023/10/2 9:05:30")).toBe(Date.UTC(2023, 9, 2, 9, 5, 30));
  });

  it("keeps a zone it is given", () => {
    expect(parseUtc("2024-10-21T06:00+09:00")).toBe(Date.UTC(2024, 9, 20, 21));
    expect(parseUtc("2024-10-20T21:00:00.5Z")).toBe(
      Date.UTC(2024, 9, 20, 21, 0, 0, 500),
    );
  });

  it("reads the examples of CF §4.4", () => {
    expect(parseUtc("1990-1-1 0:0:0")).toBe(Date.UTC(1990, 0, 1));
    expect(parseUtc("1992-10-8 15:15:42.5 -6:00")).toBe(
      Date.UTC(1992, 9, 8, 21, 15, 42, 500),
    );
    expect(parseUtc("1970-01-01 00:00:0.5")).toBe(500);
    expect(parseUtc("2000-01-01 00:00:00 UTC")).toBe(Date.UTC(2000, 0, 1));
  });

  it("is NaN for what is not a date", () => {
    expect(parseUtc("soon")).toBeNaN();
    expect(parseUtc("Mon, 01 Jan 2024 00:00:00")).toBeNaN();
    expect(parseUtc("2024-02-30")).toBeNaN();
    expect(parseUtc("2024-13-01")).toBeNaN();
    expect(parseUtc("2024-01-01 24:30")).toBeNaN();
    expect(parseUtc("2024-01-01T24:00:00.5Z")).toBeNaN();
    expect(parseUtc("2024-01-01 25:00")).toBeNaN();
  });

  it("refuses a zone more than 14 hours from UTC", () => {
    expect(parseUtc("2024-01-01T00:00:00+99:00")).toBeNaN();
    expect(parseUtc("2024-01-01T00:00:00-14:30")).toBeNaN();
    expect(parseUtc("2024-01-01T14:00:00+14:00")).toBe(Date.UTC(2024, 0, 1));
    expect(parseUtc("2024-01-01T00:00:00-12:00")).toBe(
      Date.UTC(2024, 0, 1, 12),
    );
  });

  it("refuses a year of fewer than 4 digits", () => {
    // Day/month/year with a 2-digit year would otherwise be the year 11.
    expect(parseUtc("11/03/11 14:46")).toBeNaN();
    expect(parseUtc("11-3-11")).toBeNaN();
  });

  /**
   * standard: RFC 7231 §7.1.1.1 (IMF-fixdate) and ECMA-262 Date.parse,
   * which must read what `Date.prototype.toUTCString` writes.
   * ref: https://www.rfc-editor.org/rfc/rfc7231#section-7.1.1.1
   * ref: https://tc39.es/ecma262/#sec-date.parse
   */
  it("reads the IMF-fixdate toUTCString writes, and no other such form", async () => {
    expect(parseUtc("Fri, 11 Mar 2011 05:46:00 GMT")).toBe(
      Date.UTC(2011, 2, 11, 5, 46),
    );
    expect(parseUtc("Fri, 11 Mar 2011 05:46:00")).toBeNaN();
    expect(parseUtc("Fri, 11 Mar 2011 05:46:00 +0900")).toBeNaN();
    expect(parseUtc("Fri, 1 Mar 2011 05:46:00 GMT")).toBeNaN();
    expect(parseUtc("Fri, 11 Mar 11 05:46:00 GMT")).toBeNaN();
    expect(parseUtc("Fri, 31 Feb 2011 05:46:00 GMT")).toBeNaN();
    await fc.assert(
      fc.property(
        fc.integer({
          min: Date.UTC(1000, 0, 1) / 1000,
          max: Date.UTC(9999, 11, 31, 23, 59, 59) / 1000,
        }),
        (seconds) => {
          const text = new Date(seconds * 1000).toUTCString();
          expect({ text, time: parseUtc(text) }).toEqual({
            text,
            time: seconds * 1000,
          });
        },
      ),
      { seed: 42, numRuns: 500 },
    );
  });

  /**
   * standard: ISO 8601-1:2019/Amd 1:2022 §5.3.2 (the end of the day,
   * 24:00:00), which CesiumJS writes as the open end of a CZML interval.
   * ref: https://www.iso.org/standard/81801.html
   * ref: https://github.com/CesiumGS/cesium/blob/main/packages/engine/Source/Core/Iso8601.js
   */
  it("reads 24:00 as the end of the day, the next day's start", () => {
    expect(parseUtc("2024-01-01T24:00:00Z")).toBe(Date.UTC(2024, 0, 2));
    expect(parseUtc("2024-12-31 24:00")).toBe(Date.UTC(2025, 0, 1));
    expect(parseUtc("9999-12-31T24:00:00Z")).toBe(Date.UTC(10000, 0, 1));
  });

  /**
   * Every syntax read gives the instant `Date.UTC` gives for the same
   * fields, less the zone's offset.
   */
  it("reads every accepted syntax as Date.UTC does", async () => {
    const pad = (n: number, padded: boolean) =>
      padded ? String(n).padStart(2, "0") : String(n);
    const syntax = fc.record({
      year: fc.integer({ min: 1000, max: 9999 }),
      month: fc.integer({ min: 1, max: 12 }),
      day: fc.integer({ min: 1, max: 28 }),
      hour: fc.integer({ min: 0, max: 23 }),
      minute: fc.integer({ min: 0, max: 59 }),
      second: fc.integer({ min: 0, max: 59 }),
      millisecond: fc.integer({ min: 0, max: 999 }),
      offset: fc.integer({ min: -12 * 60, max: 14 * 60 }),
      dateSeparator: fc.constantFrom("-", "/"),
      padded: fc.boolean(),
      time: fc.constantFrom("none", "hour", "minutes", "seconds", "fraction"),
      timeSeparator: fc.constantFrom("T", " "),
      zone: fc.constantFrom(
        "none",
        "Z",
        " UTC",
        "UTC",
        " GMT",
        "+hh:mm",
        "+hhmm",
        " +h:mm",
        "+h",
      ),
    });
    await fc.assert(
      fc.property(syntax, (s) => {
        const { dateSeparator: ds, padded } = s;
        let text = `${s.year}${ds}${pad(s.month, padded)}${ds}${pad(s.day, padded)}`;
        const fields = { hour: 0, minute: 0, second: 0, millisecond: 0 };
        if (s.time !== "none") {
          fields.hour = s.hour;
          text += `${s.timeSeparator}${pad(s.hour, padded)}`;
          if (s.time !== "hour") {
            fields.minute = s.minute;
            text += `:${pad(s.minute, padded)}`;
          }
          if (s.time === "seconds" || s.time === "fraction") {
            fields.second = s.second;
            text += `:${pad(s.second, padded)}`;
          }
          if (s.time === "fraction") {
            fields.millisecond = s.millisecond;
            text += `.${String(s.millisecond).padStart(3, "0")}`;
          }
        }
        let offset = 0;
        const sign = s.offset < 0 ? "-" : "+";
        const hours = Math.floor(Math.abs(s.offset) / 60);
        const minutes = Math.abs(s.offset) % 60;
        if (s.zone.includes("h")) {
          offset =
            s.zone === "+h" ? Math.sign(s.offset) * hours * 60 : s.offset;
          text +=
            s.zone === "+hh:mm"
              ? `${sign}${pad(hours, true)}:${pad(minutes, true)}`
              : s.zone === "+hhmm"
                ? `${sign}${pad(hours, true)}${pad(minutes, true)}`
                : s.zone === " +h:mm"
                  ? ` ${sign}${hours}:${pad(minutes, true)}`
                  : `${sign}${hours}`;
        } else if (s.zone !== "none") text += s.zone;
        const expected =
          Date.UTC(
            s.year,
            s.month - 1,
            s.day,
            fields.hour,
            fields.minute,
            fields.second,
            fields.millisecond,
          ) -
          offset * 60_000;
        expect({ text, time: parseUtc(text) }).toEqual({
          text,
          time: expected,
        });
      }),
      { seed: 42, numRuns: 500 },
    );
  });
});
