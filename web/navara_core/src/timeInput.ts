/**
 * An instant given to the API: a `Date`, milliseconds since the Unix epoch,
 * or an object with `epochMilliseconds`, such as a `Temporal.Instant` or a
 * `Temporal.ZonedDateTime`. It is structural, so it accepts the values of the
 * native `Temporal` and of any polyfill, and needs neither to type-check. A
 * `Temporal.PlainDateTime` names no instant and is not one.
 */
export type TimeInput = Date | number | { readonly epochMilliseconds: number };

/** Milliseconds since the Unix epoch of `time`; `NaN` for an invalid `Date`. */
export function toEpochMilliseconds(time: TimeInput): number {
  if (typeof time === "number") return time;
  return "epochMilliseconds" in time ? time.epochMilliseconds : time.getTime();
}
