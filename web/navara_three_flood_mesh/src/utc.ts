// A date, then optionally a time and a zone, as ISO 8601 and the reference
// times of CF time units write them ("1992-10-8 15:15:42.5 -6:00"); a
// fraction takes a point or ISO 8601's comma.
const DATE_TIME =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:(?:T|\s+)(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}(?:[.,]\d+)?))?)?)?\s*(?:Z|UTC|GMT|([+-])(\d{1,2})(?::?(\d{2}))?)?$/i;

const MAX_ZONE_MINUTES = 14 * 60;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
// The IMF-fixdate of HTTP, which `Date.prototype.toUTCString` writes
// ("Fri, 11 Mar 2011 05:46:00 GMT").
const IMF_FIXDATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) (${MONTHS.join("|")}) (\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`,
);

/**
 * Milliseconds since the Unix epoch of the date and time given by their
 * fields in a zone `offset` minutes east of UTC; `NaN` for a field out of its
 * range. 24:00:00 ends the day: the next day's 00:00.
 */
const instantOf = (
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  offset: number,
) => {
  const endOfDay = h === 24 && mi === 0 && s === 0;
  if (mo < 1 || mo > 12 || (h > 23 && !endOfDay) || mi > 59 || s >= 60) {
    return NaN;
  }
  // Unlike `Date.UTC`, it takes years before 100 as they are.
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  if (date.getUTCDate() !== d) return NaN;
  return (
    date.getTime() +
    ((h * 60 + mi - offset) * 60 + Math.floor(s)) * 1000 +
    Math.round((s % 1) * 1000)
  );
};

/**
 * Milliseconds since the Unix epoch of a date or date-time, read as UTC when
 * it names no zone, where `Date.parse` would take a date-time as local time,
 * or of the IMF-fixdate `toUTCString` writes; `NaN` when it is none of them.
 */
export const parseUtc = (value: string): number => {
  const text = value.trim();
  const fixdate = IMF_FIXDATE.exec(text);
  if (fixdate) {
    const [, day, month, year, hour, minute, second] = fixdate;
    return instantOf(
      Number(year),
      MONTHS.indexOf(month) + 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      0,
    );
  }
  const match = DATE_TIME.exec(text);
  if (!match) return NaN;
  const [
    ,
    year,
    month,
    day,
    hour,
    minute,
    second,
    sign,
    zoneHours,
    zoneMinutes,
  ] = match;
  const [y, mo, d, h, mi, s, zh, zm] = [
    year,
    month,
    day,
    hour,
    minute,
    second,
    zoneHours,
    zoneMinutes,
  ].map((field) => Number(field?.replace(",", ".") ?? 0));
  // No zone is more than 14 hours from UTC.
  if (zm > 59 || zh * 60 + zm > MAX_ZONE_MINUTES) return NaN;
  return instantOf(
    y,
    mo,
    d,
    h,
    mi,
    s,
    (sign === "-" ? -1 : 1) * (zh * 60 + zm),
  );
};
