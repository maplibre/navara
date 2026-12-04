// reference: none, drives the page through its probe; it computes no expected value.
import type { Page } from "playwright";

import { checkTimer, type TimerCheck } from "./gpuTiming.js";
import type {
  BenchApi,
  GpuFrameTime,
  PickPoint,
  Pose,
  SettleOptions,
  SyncFrameTime,
} from "./harness.js";
import { loadRgb, type RgbImage } from "./images.js";

type BenchWindow = { __navaraBench: BenchApi };

// Every function here needs a page opened with the bench init script
// (`openPage`) and a registered view (`waitForView`). Page callbacks are
// serialized by Playwright, so they reach the harness only through globals.

/** Waits for the view's `idle`, or `false` after `timeoutMs`. */
export function waitIdle(page: Page, timeoutMs = 30000): Promise<boolean> {
  return page.evaluate(
    (ms) => (globalThis as unknown as BenchWindow).__navaraBench.waitIdle(ms),
    timeoutMs,
  );
}

/**
 * Waits for the page's own setup to go idle, then sets `pose` and waits for
 * idle again; resolves whether the view went idle at the pose. No jiggle:
 * for timing and picking at a pose.
 */
export function goToPose(page: Page, pose?: Pose): Promise<boolean> {
  return page.evaluate(
    (p) => (globalThis as unknown as BenchWindow).__navaraBench.goTo(p),
    pose,
  );
}

/**
 * Waits for the page's own setup to go idle, sets the pose, then nudges the
 * camera every second until the view stays idle (and at least `minMs`), so
 * streaming refines fully at a static camera. Hides the UI by default.
 */
export function settleAtPose(
  page: Page,
  options: SettleOptions = {},
): Promise<{ settledMs: number; idle: boolean }> {
  return page.evaluate(
    (o) => (globalThis as unknown as BenchWindow).__navaraBench.settle(o),
    options,
  );
}

/** Stops cloud drift on every cloud effect added so far. */
export function freezeAnimation(page: Page): Promise<void> {
  return page.evaluate(() =>
    (globalThis as unknown as BenchWindow).__navaraBench.freezeClouds(),
  );
}

/** Renders every frame (`true`) or only on change (`false`). */
export function setContinuousRendering(page: Page, on: boolean): Promise<void> {
  return page.evaluate(
    (v) => (globalThis as unknown as BenchWindow).__navaraBench.setAnimation(v),
    on,
  );
}

/** Depth mode, memory ledger and renderer counters of the view. */
export function viewEnv(page: Page): Promise<ReturnType<BenchApi["env"]>> {
  return page.evaluate(() =>
    (globalThis as unknown as BenchWindow).__navaraBench.env(),
  );
}

/**
 * Picks on a `cols` x `rows` grid of interior points (edges excluded).
 * Positions are ECEF meters, `null` where nothing was hit.
 */
export function pickGrid(
  page: Page,
  options: {
    cols?: number;
    rows?: number;
    kinds?: ("terrain" | "depth")[];
  } = {},
): Promise<PickPoint[]> {
  const { cols = 6, rows = 4, kinds = ["terrain", "depth"] } = options;
  return page.evaluate(
    (o) => (globalThis as unknown as BenchWindow).__navaraBench.pickGrid(o),
    { cols, rows, kinds },
  );
}

/**
 * GPU time per frame (EXT_disjoint_timer_query_webgl2 around the view's
 * preRender..postRender) while rendering continuously at the current pose,
 * checked against the frame interval ({@link checkTimer}). Some drivers
 * (ANGLE on Metal) report implausible values; compare with
 * {@link measureSyncFrameTime}.
 */
export async function measureGpuFrameTime(
  page: Page,
  options: { frames?: number; warmup?: number } = {},
): Promise<(GpuFrameTime & TimerCheck) | { error: string }> {
  const { frames = 240, warmup = 30 } = options;
  const r = await page.evaluate(
    (o) => (globalThis as unknown as BenchWindow).__navaraBench.gpuFrameTime(o),
    { frames, warmup },
  );
  return "error" in r ? r : { ...r, ...checkTimer(r) };
}

/**
 * Wall time per frame with the GPU synchronized after every frame (a 1 px
 * readback in postRender), while rendering continuously at the current pose.
 * An upper bound of the frame's GPU cost that every driver reports alike.
 */
export function measureSyncFrameTime(
  page: Page,
  options: { frames?: number; warmup?: number } = {},
): Promise<SyncFrameTime> {
  const { frames = 240, warmup = 30 } = options;
  return page.evaluate(
    (o) =>
      (globalThis as unknown as BenchWindow).__navaraBench.syncFrameTime(o),
    { frames, warmup },
  );
}

export type AveragedCapture = RgbImage & {
  /** Per-pixel temporal standard deviation, max over channels. */
  std: Float32Array;
};

/**
 * Averages `shots` canvas screenshots while rendering continuously, which
 * cancels temporal jitter (TAA, dithering). Leaves continuous rendering off.
 */
export async function captureAveraged(
  page: Page,
  options: { shots?: number; intervalMs?: number; warmupMs?: number } = {},
): Promise<AveragedCapture> {
  const { shots = 8, intervalMs = 120, warmupMs = 400 } = options;
  await setContinuousRendering(page, true);
  await page.waitForTimeout(warmupMs);
  const shot = async () =>
    loadRgb(await page.locator("canvas").first().screenshot());
  const first = await shot();
  const { width, height } = first;
  const acc = new Float64Array(first.data.length);
  const acc2 = new Float64Array(first.data.length);
  for (let s = 0; s < shots; s++) {
    if (s) await page.waitForTimeout(intervalMs);
    const img = s ? await shot() : first;
    for (let i = 0; i < img.data.length; i++) {
      acc[i] += img.data[i];
      acc2[i] += img.data[i] * img.data[i];
    }
  }
  await setContinuousRendering(page, false);
  const data = new Uint8Array(acc.length);
  for (let i = 0; i < data.length; i++) data[i] = Math.round(acc[i] / shots);
  const std = new Float32Array(width * height);
  for (let i = 0; i < std.length; i++) {
    let m = 0;
    for (let c = 0; c < 3; c++) {
      const mu = acc[i * 3 + c] / shots;
      m = Math.max(
        m,
        Math.sqrt(Math.max(0, acc2[i * 3 + c] / shots - mu * mu)),
      );
    }
    std[i] = m;
  }
  return { data, width, height, std };
}

/** The view's camera state (`ThreeView.getCamera()`). */
export function getCamera(page: Page): Promise<Pose & { fov?: number }> {
  return page.evaluate(() =>
    (globalThis as unknown as BenchWindow).__navaraBench.view().getCamera(),
  );
}
