import type { Temporal } from "temporal-polyfill";

import { getTemporal } from "../temporal";

// The extended format of ISO 8601: a year, a month or a date, then optionally
// a time and a zone. Digits past the nanosecond are left out of the groups.
const ISO_TIME =
  /^(\d{4}|[+-]\d{6})(?:-(\d{2}))?(?:-(\d{2}))?(?:[T ](\d{2}):(\d{2})(?::([0-5]\d)(?:\.(\d{1,9})\d*)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

function instantOf(match: RegExpExecArray): Temporal.Instant {
  const { Instant, Now, PlainDate, PlainDateTime } = getTemporal();
  const [, year, month = "01", day = "01", hour, minute] = match;
  const [second = "00", fraction = "0", zone] = match.slice(6);
  let date = `${year}-${month}-${day}`;
  if (hour === undefined) {
    return PlainDate.from(date).toZonedDateTime("UTC").toInstant();
  }

  let time = `${hour}:${minute}:${second}.${fraction}`;
  // Ends the day, which Temporal does not read.
  if (/^24:00:00\.0+$/.test(time)) {
    date = PlainDate.from(date).add({ days: 1 }).toString();
    time = "00:00";
  }
  if (zone) return Instant.from(`${date}T${time}${zone}`);
  // `Etc/Unknown`, a system without a zone, is not one Temporal takes.
  const local = Now.timeZoneId().replace("Etc/Unknown", "UTC");
  return PlainDateTime.from(`${date}T${time}`)
    .toZonedDateTime(local)
    .toInstant();
}

/**
 * Milliseconds since the Unix epoch of a date or date-time in the extended
 * format of ISO 8601; `NaN` when it is neither. As ECMAScript reads them, a
 * date alone is UTC and a date-time without a zone is local time. Call it
 * after `loadTemporal()`.
 */
export function parseIsoTime(text: string): number {
  const match = ISO_TIME.exec(text);
  if (!match) return NaN;
  try {
    return instantOf(match).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return NaN;
    throw error;
  }
}
