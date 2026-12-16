import type { SampledPositionObject } from "@navaramap/three-default-descs";

/** The file `scripts/build-city-traffic.ts` writes. */
type TrafficFile = {
  epochMs: number;
  origin: [number, number];
  objects: { kind: string; t: number[]; p: number[] }[];
};

export type Traffic = {
  /** Unix ms of the first sample. */
  epochMs: number;
  /** Milliseconds from the first sample to the last. */
  durationMs: number;
  objects: SampledPositionObject[];
};

/** How many groups the people are split into, each walking out of step. */
export const WALK_GROUPS = 4;

/**
 * Loads the cars, buses and people, each with its `kind` as a property, and each
 * person with its `group`, from 0 to {@link WALK_GROUPS} - 1.
 */
export const loadTraffic = async (url: string): Promise<Traffic> => {
  const file = (await (await fetch(url)).json()) as TrafficFile;
  let durationMs = 0;
  const objects = file.objects.map(({ kind, t, p }, id) => {
    const times = new Float64Array(t.length);
    const positions = new Float64Array(t.length * 3);
    let time = 0;
    let lng = file.origin[0];
    let lat = file.origin[1];
    let height = 0;
    for (let i = 0; i < t.length; i++) {
      time += t[i];
      lng += p[i * 3];
      lat += p[i * 3 + 1];
      height += p[i * 3 + 2];
      times[i] = file.epochMs + time * 100;
      positions[i * 3] = lng / 1e6;
      positions[i * 3 + 1] = lat / 1e6;
      positions[i * 3 + 2] = height / 10;
    }
    durationMs = Math.max(durationMs, time * 100);
    const properties =
      kind === "person" ? { kind, group: id % WALK_GROUPS } : { kind };
    return { id, times, positions, properties };
  });
  return { epochMs: file.epochMs, durationMs, objects };
};
