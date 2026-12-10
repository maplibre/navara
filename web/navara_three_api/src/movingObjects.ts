import { MovingObjectSamples } from "@navaramap/engine-api";

/** One object's samples, as the `sampledPositions` motion takes them. */
export type MovingObjectTrack = {
  /** Sample times, Unix ms. */
  times: ArrayLike<number>;
  /** `lng, lat, height` per sample (degrees, degrees, meters). */
  positions: ArrayLike<number>;
  /** `[start, end]` in Unix ms when the object may be shown. */
  availability?: readonly [number, number];
};

/** A moving object's position at a time, as `positionAt` returns it. */
export type MovingObjectPosition = {
  lng: number;
  lat: number;
  height: number;
  /** Degrees clockwise from north of the segment the object is on. */
  heading: number;
};

/**
 * Samples of moving objects packed for the GPU, with the CPU evaluation of
 * the same rules. Call {@link MovingObjectSampleSet.dispose} when done.
 */
export type MovingObjectSampleSet = {
  /** Unix ms of the earliest sample; the texel times count from it, in s. */
  readonly epochMs: number;
  readonly objectCount: number;
  readonly sampleCount: number;
  readonly maxSampleCount: number;
  /** Three RGBA texels per sample: (RTE high xyz, t high), (RTE low xyz, t low), (heading, 0, 0, 0). */
  readonly sampleTexels: Float32Array;
  /** Two RGBA texels per object: (first sample, count, start high, end high), (start low, end low, 0, 0). */
  readonly recordTexels: Float32Array;
  /** Object `index` at `timeMs` (Unix ms), or `undefined` while hidden. */
  positionAt(index: number, timeMs: number): MovingObjectPosition | undefined;
  dispose(): void;
};

/**
 * Packs moving objects' samples. Samples are ordered by time; of two at the
 * same time the later one wins, and a sample with a non-finite value is
 * dropped. An object is shown from its first to its last sample, within its
 * availability; between samples its position is interpolated linearly in
 * ECEF.
 *
 * An object whose `positions` do not hold three values per time is not
 * shown, with a warning.
 *
 * @throws When the samples exceed 2^24.
 */
export function packMovingObjects(
  tracks: readonly MovingObjectTrack[],
): MovingObjectSampleSet {
  // An object whose positions do not hold three values per time has no
  // samples, so it is never shown.
  const usable = tracks.map((t) => t.positions.length === t.times.length * 3);
  let total = 0;
  tracks.forEach((t, i) => {
    if (usable[i]) total += t.times.length;
  });
  const counts = new Uint32Array(tracks.length);
  const times = new Float64Array(total);
  const positions = new Float64Array(total * 3);
  const availability = new Float64Array(tracks.length * 2);
  let cursor = 0;
  tracks.forEach((t, i) => {
    availability[i * 2] = t.availability?.[0] ?? -Infinity;
    availability[i * 2 + 1] = t.availability?.[1] ?? Infinity;
    if (!usable[i]) {
      console.warn(
        `packMovingObjects: object ${i} has ${t.times.length} times and ${t.positions.length} position values; it is not shown`,
      );
      return;
    }
    counts[i] = t.times.length;
    for (let k = 0; k < t.times.length; k++) {
      times[cursor + k] = t.times[k];
      positions[(cursor + k) * 3] = t.positions[k * 3];
      positions[(cursor + k) * 3 + 1] = t.positions[k * 3 + 1];
      positions[(cursor + k) * 3 + 2] = t.positions[k * 3 + 2];
    }
    cursor += t.times.length;
  });

  const packed = new MovingObjectSamples(
    counts,
    times,
    positions,
    availability,
  );
  return {
    epochMs: packed.epochMs,
    objectCount: packed.objectCount,
    sampleCount: packed.sampleCount,
    maxSampleCount: packed.maxSampleCount,
    sampleTexels: packed.sampleTexels(),
    recordTexels: packed.recordTexels(),
    positionAt(index, timeMs) {
      const r = packed.positionAt(index, timeMs);
      if (!r) return undefined;
      return { lng: r[0], lat: r[1], height: r[2], heading: r[3] };
    },
    dispose() {
      packed.free();
    },
  };
}
