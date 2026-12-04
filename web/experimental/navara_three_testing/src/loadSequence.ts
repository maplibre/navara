/**
 * Orders overlapping async loads so that only the newest one applies its
 * result ("latest load wins"). `state` goes into a probe's page state, where
 * a property can check that `settled` only ever moves to the newest load.
 */
export type LoadSequence = {
  /** Starts a load and returns its sequence number. */
  begin(): number;
  /** Whether no load began after `seq`. */
  isLatest(seq: number): boolean;
  /**
   * Marks `seq` as applied when it is still the latest; returns whether it
   * was. Call it where the load's result takes effect.
   */
  settle(seq: number): boolean;
  /**
   * Marks `seq` as finished without a result (its fetch failed), when it is
   * still the latest. A load that settles needs no `end`.
   */
  end(seq: number): void;
  /** Makes every load in flight stale without starting one (e.g. a clear). */
  invalidate(): void;
  /**
   * Whether the newest load has neither settled nor ended. `waitIdle` waits
   * for it: the engine's idle does not cover the page's own fetches.
   */
  pending(): boolean;
  /** `started`: the newest sequence number; `settled`: the last applied. */
  readonly state: { readonly started: number; readonly settled: number };
};

export function createLoadSequence(): LoadSequence {
  const state = { started: 0, settled: 0 };
  let ended = 0;
  return {
    begin: () => ++state.started,
    isLatest: (seq) => seq === state.started,
    settle(seq) {
      if (seq !== state.started) return false;
      state.settled = seq;
      ended = seq;
      return true;
    },
    end(seq) {
      if (seq === state.started) ended = seq;
    },
    invalidate() {
      ended = ++state.started;
    },
    pending: () => ended !== state.started,
    state,
  };
}
