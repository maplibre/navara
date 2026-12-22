import type { Temporal } from "temporal-polyfill";

type TemporalApi = typeof Temporal;

let loaded = (globalThis as { Temporal?: TemporalApi }).Temporal;

/**
 * The browser's `Temporal`, or the polyfill, which only a browser without one
 * downloads.
 */
export async function loadTemporal(): Promise<TemporalApi> {
  loaded ??= (await import("temporal-polyfill/implementation")).Temporal;
  return loaded;
}

export function hasTemporal(): boolean {
  return loaded !== undefined;
}

/** What {@link loadTemporal} resolved to, which must have been awaited. */
export function getTemporal(): TemporalApi {
  if (!loaded) throw new Error("loadTemporal() has not resolved.");
  return loaded;
}
