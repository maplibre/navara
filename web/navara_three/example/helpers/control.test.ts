/**
 * The example helpers set a wall-clock time in the zone they are given,
 * whatever the zone of the machine and across daylight saving time.
 */
import type { default as ThreeView, TimeInput } from "@navaramap/three";
import type { Pane } from "tweakpane";
import { describe, expect, it } from "vitest";

import { toEpochMilliseconds } from "../../../navara_core/src/timeInput";

import { addDateControl, atZoneDate, atZoneTime } from "./control";

const iso = (date: Date) => date.toISOString();

describe("atZoneTime", () => {
  it("keeps the calendar day the date falls on in the zone", () => {
    // 2024-06-22 01:30 in Tokyo.
    const date = new Date("2024-06-21T16:30:45.678Z");
    expect(iso(atZoneTime(date, 8))).toBe("2024-06-21T23:00:00.000Z");
    expect(iso(atZoneTime(date, 8, 15, "UTC"))).toBe(
      "2024-06-21T08:15:00.000Z",
    );
  });

  it("sets the wall clock on the days daylight saving starts and ends", () => {
    const zone = "America/New_York";
    expect(iso(atZoneTime(new Date("2024-03-10T05:30:00Z"), 8, 0, zone))).toBe(
      "2024-03-10T12:00:00.000Z",
    );
    expect(iso(atZoneTime(new Date("2024-11-03T04:30:00Z"), 8, 0, zone))).toBe(
      "2024-11-03T13:00:00.000Z",
    );
  });
});

describe("atZoneDate", () => {
  it("sets the month and the day in the year the date falls on in the zone", () => {
    // 2025-01-01 00:30 in Tokyo.
    const date = new Date("2024-12-31T15:30:00Z");
    expect(
      iso(atZoneDate(date, { month: 4, date: 1, hours: 17, minutes: 20 })),
    ).toBe("2025-04-01T08:20:00.000Z");
  });

  it("reaches the 31st from a month without one", () => {
    const date = new Date("2024-02-10T00:00:00Z");
    expect(iso(atZoneDate(date, { month: 7, date: 31, hours: 9 }))).toBe(
      "2024-07-31T00:00:00.000Z",
    );
  });
});

describe("addDateControl", () => {
  const control = (initial: string, zone: string) => {
    const handlers = new Map<string, (event: { value: number }) => void>();
    const folder = {
      addBinding: (_params: unknown, key: string) => ({
        on(_event: string, handler: (event: { value: number }) => void) {
          handlers.set(key, handler);
          return this;
        },
      }),
    };
    const atmosphere = {
      _date: new Date(0),
      get date(): Date {
        return this._date;
      },
      // Reads back as a `Date`, as `Atmosphere` does.
      set date(time: TimeInput) {
        this._date = new Date(toEpochMilliseconds(time));
      },
    };
    const view = { atmosphere };
    addDateControl(
      view as unknown as ThreeView,
      { addFolder: () => folder } as unknown as Pane,
      new Date(initial),
      zone,
    );
    return {
      set: (key: string, value: number) => handlers.get(key)?.({ value }),
      shown: () => iso(view.atmosphere.date),
    };
  };

  it("shows the date it is given and sets one field of it", () => {
    const { set, shown } = control("2024-01-31T03:20:00Z", "Asia/Tokyo");
    expect(shown()).toBe("2024-01-31T03:20:00.000Z");
    set("hour", 9);
    expect(shown()).toBe("2024-01-31T00:20:00.000Z");
    set("month", 2);
    expect(shown()).toBe("2024-02-29T00:20:00.000Z");
    set("year", 2023);
    expect(shown()).toBe("2023-02-28T00:20:00.000Z");
  });

  it("sets the wall clock from the minutes of the day, the last of which is the next day's 0:00", () => {
    const { set, shown } = control("2024-03-10T12:00:00Z", "America/New_York");
    set("minutesOfDay", 8 * 60 + 5);
    expect(shown()).toBe("2024-03-10T12:05:00.000Z");
    set("minutesOfDay", 24 * 60);
    expect(shown()).toBe("2024-03-11T04:00:00.000Z");
  });
});
