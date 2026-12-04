// reference: none, reads GPU timers; gpuTiming.test.ts checks it against physical bounds instead.
import type { WasmBuild } from "../wasmBuild.js";

import type { GpuFrameTime, SyncFrameTime } from "./harness.js";
import { quantile } from "./metrics.js";

/**
 * Margin over the frame interval a timer value may reach before it counts as
 * implausible: a GPU-bound frame legitimately measures close to the interval.
 */
export const TIMER_TOLERANCE = 1.1;

export type TimerCheck = {
  /** `false` when the timer cannot be the GPU time of one frame. */
  plausible: boolean;
  reasons: string[];
};

/**
 * Checks timer-query GPU time against bounds it cannot exceed: frames
 * pipeline, so in steady state the GPU time per frame is at most the rAF
 * interval; and a synchronized frame (CPU + GPU, serialized) takes at least
 * the GPU time. ANGLE on Metal is known to report several frames' worth.
 */
export function checkTimer(
  timer: Pick<GpuFrameTime, "gpuP50" | "frameP50">,
  sync?: Pick<SyncFrameTime, "intervalP50">,
  tolerance = TIMER_TOLERANCE,
): TimerCheck {
  const reasons: string[] = [];
  const f = (x: number) => x.toFixed(2);
  if (!Number.isFinite(timer.gpuP50)) reasons.push("no timer samples");
  else {
    if (timer.gpuP50 > timer.frameP50 * tolerance) {
      reasons.push(
        `GPU p50 ${f(timer.gpuP50)} ms > frame interval p50 ${f(timer.frameP50)} ms`,
      );
    }
    if (sync && timer.gpuP50 > sync.intervalP50 * tolerance) {
      reasons.push(
        `GPU p50 ${f(timer.gpuP50)} ms > synchronized frame p50 ${f(sync.intervalP50)} ms`,
      );
    }
  }
  return { plausible: reasons.length === 0, reasons };
}

export type GpuTimeRun = {
  round: number;
  case: string;
  variant: string;
  /** How the variant's engine WASM was compiled (`openPage`'s `wasm`). */
  wasm?: WasmBuild;
  timer?: (GpuFrameTime & TimerCheck) | { error: string };
  sync?: SyncFrameTime;
  /** Why the run does not count (the view never went idle, page errors). */
  notRun?: string[];
};

/**
 * Why a run measured nothing: no synchronized frame and no timer value (the
 * timer extension missing, or a loop that rendered no frame). `[]` when it
 * has a number to report.
 */
export function measurementGaps(
  run: Pick<GpuTimeRun, "timer" | "sync">,
): string[] {
  const synced = !!run.sync && run.sync.n > 0;
  const timed = !!run.timer && !("error" in run.timer) && run.timer.n > 0;
  if (synced || timed) return [];
  const out: string[] = [];
  if (run.timer) {
    out.push(
      "error" in run.timer ? `timer: ${run.timer.error}` : "timer: 0 frames",
    );
  }
  if (run.sync) out.push("sync: 0 frames");
  return out.length ? out : ["nothing measured"];
}

/** Medians over rounds of one case on one variant. */
export type GpuTimeSummary = {
  case: string;
  variant: string;
  rounds: number;
  syncSpanP50?: number;
  syncSpanP90?: number;
  /** Lowest and highest per-round span p50: the spread between page loads. */
  syncSpanRange?: [number, number];
  syncIntervalP50?: number;
  /** Relative change of `syncSpanP50` against the case's first variant. */
  syncVsFirst?: number;
  timerGpuP50?: number;
  timerGpuP90?: number;
  frameP50?: number;
  /** Every round's timer value passed {@link checkTimer}. */
  timerPlausible?: boolean;
  timerVsFirst?: number;
};

const med = (xs: number[]) => (xs.length ? quantile(xs, 0.5) : undefined);
const rel = (x?: number, ref?: number) =>
  x === undefined || ref === undefined || ref === 0
    ? undefined
    : (x - ref) / ref;

/**
 * Groups runs by case and variant, in first-seen order. Runs marked
 * `notRun` are left out. "vs first" compares with the case's first variant
 * (the first run's, counted or not), and is left out when that variant has
 * no counted run.
 */
export function summarizeGpuTime(runs: GpuTimeRun[]): GpuTimeSummary[] {
  const groups = new Map<string, GpuTimeRun[]>();
  const firstVariant = new Map<string, string>();
  for (const r of runs) {
    if (!firstVariant.has(r.case)) firstVariant.set(r.case, r.variant);
    if (r.notRun?.length) continue;
    const k = JSON.stringify([r.case, r.variant]);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const out: GpuTimeSummary[] = [];
  for (const g of groups.values()) {
    const syncs = g.flatMap((r) => (r.sync ? [r.sync] : []));
    const timers = g.flatMap((r) =>
      r.timer && !("error" in r.timer) ? [r.timer] : [],
    );
    const spans = syncs.map((s) => s.spanP50);
    const s: GpuTimeSummary = {
      case: g[0].case,
      variant: g[0].variant,
      rounds: g.length,
      syncSpanP50: med(spans),
      syncSpanP90: med(syncs.map((x) => x.spanP90)),
      syncSpanRange: spans.length
        ? [Math.min(...spans), Math.max(...spans)]
        : undefined,
      syncIntervalP50: med(syncs.map((x) => x.intervalP50)),
      timerGpuP50: med(timers.map((t) => t.gpuP50)),
      timerGpuP90: med(timers.map((t) => t.gpuP90)),
      frameP50: med(timers.map((t) => t.frameP50)),
      timerPlausible: g.some((r) => r.timer)
        ? timers.length === g.filter((r) => r.timer).length &&
          timers.every((t) => t.plausible)
        : undefined,
    };
    out.push(s);
  }
  for (const s of out) {
    const v = firstVariant.get(s.case);
    const first = out.find((f) => f.case === s.case && f.variant === v);
    if (first && first !== s) {
      s.syncVsFirst = rel(s.syncSpanP50, first.syncSpanP50);
      s.timerVsFirst = rel(s.timerGpuP50, first.timerGpuP50);
    }
  }
  return out;
}

/**
 * Which measurement to read: the timer only when every timer result is
 * plausible, else the synchronized one.
 */
export function trustedMeasurement(
  summary: GpuTimeSummary[],
): "timer" | "sync" | "none" {
  const timed = summary.filter((s) => s.timerPlausible !== undefined);
  const synced = summary.some((s) => s.syncSpanP50 !== undefined);
  if (
    summary.length &&
    timed.length === summary.length &&
    timed.every((s) => s.timerPlausible)
  ) {
    return "timer";
  }
  return synced ? "sync" : "none";
}
