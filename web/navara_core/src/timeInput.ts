import type { Temporal } from "temporal-spec";

/**
 * An instant given to the API: a `Date`, milliseconds since the Unix epoch, a
 * `Temporal.Instant` or a `Temporal.ZonedDateTime`, native or from
 * `temporal-polyfill`. The types come from `temporal-spec`, since TypeScript
 * has its own only with the `esnext.temporal` lib. For a polyfill whose types
 * differ from them, such as `@js-temporal/polyfill`, pass the value's
 * `epochMilliseconds`. A `Temporal.PlainDateTime` names no instant and is not
 * one.
 */
export type TimeInput =
  Date | number | Temporal.Instant | Temporal.ZonedDateTime;

/** Milliseconds since the Unix epoch of `time`; `NaN` for an invalid `Date`. */
export function toEpochMilliseconds(time: TimeInput): number {
  if (typeof time === "number") return time;
  return "epochMilliseconds" in time ? time.epochMilliseconds : time.getTime();
}
