import {
  always,
  next,
  now,
  type Cell,
  type Formula,
  type JSON as Json,
} from "@antithesishq/bombadil";
import {
  extract,
  registerCustomAction,
  type ActionTemplate,
} from "@antithesishq/bombadil/browser";

import type { DebugProbe, ProbeMemory, ProbeState } from "./probe.js";

// Helpers for Bombadil specs over a page that calls `exposeDebugProbe`.
// Custom actions stash their outcome on `window` under a key; extractors
// read it back, so properties see results of actions that awaited.

/** The page's `window.__navaraProbe`, inside an action or extractor. */
export function probeOf<P = unknown, A = Record<string, unknown>>(
  w: Window,
): DebugProbe<P, A> | undefined {
  return (w as unknown as { __navaraProbe?: DebugProbe<P, A> }).__navaraProbe;
}

/** {@link probeOf}, throwing when the page has not exposed a probe. */
export function requireProbe<P = unknown, A = Record<string, unknown>>(
  w: Window,
): DebugProbe<P, A> {
  const probe = probeOf<P, A>(w);
  if (!probe) throw new Error("window.__navaraProbe is not exposed");
  return probe;
}

/** Extracts the probe state each step, `null` until the page exposed it. */
export function extractProbe<P>(): Cell<ProbeState<P> | null> {
  return extract(
    (s) => (probeOf<P>(s.window)?.state() ?? null) as unknown as Json,
  ) as unknown as Cell<ProbeState<P> | null>;
}

/** Stores an action's outcome under `key` for {@link extractResult}. */
export function recordResult(w: Window, key: string, value: unknown): void {
  (w as unknown as Record<string, unknown>)[key] = value;
}

/** Extracts what an action stored with {@link recordResult}, or `null`. */
export function extractResult<T>(key: string): Cell<T | null> {
  return extract(
    (s) =>
      ((s.window as unknown as Record<string, unknown>)[key] ?? null) as Json,
  ) as unknown as Cell<T | null>;
}

/** No error is reported by the engine or the page. */
export function noProbeErrors(
  probe: Cell<ProbeState<unknown> | null>,
): Formula {
  return always(() => (probe.current?.errors.length ?? 0) === 0);
}

type ProbeActions = {
  settle(timeoutMs: number): Promise<boolean>;
};

/**
 * An action that waits for the view to settle, and the property that it
 * did so within `timeoutMs` after the last input. The action name must be
 * unique in the spec.
 */
export function settlesWithin(timeoutMs: number, name = "settle") {
  const key = `__navaraSettle_${name}`;
  const result = extractResult<{ ok: boolean }>(key);
  const action = registerCustomAction(name, async (_d, w) => {
    const ok = await requireProbe<unknown, ProbeActions>(w).actions.settle(
      timeoutMs,
    );
    recordResult(w, key, { ok });
  });
  const property = always(() => result.current?.ok !== false);
  return { action: action as () => ActionTemplate, property };
}

/**
 * Resource counters after a create/delete cycle: `cycle` runs the cycle and
 * returns the probe memory once the view settled. The action runs it twice;
 * the property requires both outcomes equal on `keys` (relative `tolerance`
 * on `gpuBytesEst`), so nothing from the first cycle survives its delete.
 */
export function returnsToBaseline<Args extends Json[]>(
  name: string,
  cycle: (w: Window, ...args: Args) => Promise<ProbeMemory>,
  options: {
    keys?: (keyof ProbeMemory)[];
    tolerance?: number;
  } = {},
) {
  const {
    keys = ["geometries", "textures", "bufferCount", "retainedTiles3d"],
    tolerance = 0.01,
  } = options;
  const key = `__navaraCycle_${name}`;
  const result = extractResult<{ a: ProbeMemory; b: ProbeMemory }>(key);
  const action = registerCustomAction<Args>(name, async (_d, w, ...args) => {
    const a = await cycle(w, ...args);
    const b = await cycle(w, ...args);
    recordResult(w, key, { a, b });
  });
  const property = always(() => {
    const c = result.current;
    if (!c) return true;
    return (
      keys.every((k) => c.a[k] === c.b[k]) &&
      Math.abs(c.a.gpuBytesEst - c.b.gpuBytesEst) <= tolerance * c.a.gpuBytesEst
    );
  });
  return { action, property };
}

/**
 * The latest action wins: `applied` (e.g. the load that framed the camera)
 * only ever changes to a value at least `latest` (the newest load started),
 * never to a stale one. Pair with `createLoadSequence` (`state.settled` and
 * `state.started`).
 */
export function latestActionWins<P>(
  probe: Cell<ProbeState<P> | null>,
  latest: (page: P) => number,
  applied: (page: P) => number,
): Formula {
  return always(() => {
    const p = probe.current?.page;
    if (!p) return now(() => true);
    const was = applied(p);
    const newest = latest(p);
    return next(() => {
      const q = probe.current?.page;
      return !q || applied(q) === was || applied(q) >= newest;
    });
  });
}
