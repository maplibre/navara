/**
 * The fractional index of `time` in the increasing list `times`: the integer
 * part is the last sample at or before it, the fraction how far it lies
 * towards the next. A time outside the list gives the first or last index.
 * The samples need not be evenly spaced.
 */
export function timeToSample(times: ArrayLike<number>, time: number): number {
  const last = times.length - 1;
  if (last < 0 || time <= times[0]) return 0;
  if (time >= times[last]) return last;

  let low = 0;
  let high = last;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (times[middle] <= time) low = middle;
    else high = middle;
  }
  return low + (time - times[low]) / (times[high] - times[low]);
}

/**
 * The time at the fractional index `sample` of the increasing, non-empty list
 * `times`: the inverse of {@link timeToSample}. An index outside the list
 * gives the first or last time.
 */
export function sampleToTime(times: ArrayLike<number>, sample: number): number {
  const last = times.length - 1;
  if (sample <= 0) return times[0];
  if (sample >= last) return times[last];

  const index = Math.floor(sample);
  return times[index] + (times[index + 1] - times[index]) * (sample - index);
}
