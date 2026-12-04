/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Browser, Page } from "playwright";

import { launchBrowser, openPage, type OpenedPage } from "../node/browser.js";
import { checkTimer } from "../node/gpuTiming.js";
import type { Pose } from "../node/harness.js";
import { contactSheet, loadRgb, writePng } from "../node/images.js";
import {
  compareImages,
  effectMask,
  largestDiffWindow,
  maskedMean,
} from "../node/metrics.js";
import {
  captureAveraged,
  measureGpuFrameTime,
  measureSyncFrameTime,
  settleAtPose,
  viewEnv,
} from "../node/page.js";
import type { WasmBuild } from "../wasmBuild.js";

import {
  browserOptions,
  defined,
  EXIT,
  intOption,
  parse,
  readJson,
  required,
  round,
  runNotCounted,
} from "./common.js";

export const usage =
  "shader-sweep --url http://localhost:5173/examples/... --configs sweep.json --out dir [--effect clouds] [--frames 240] [--converge 180] [--scale 1] [--rounds 3] [--reload] [--aa reload|none] [--allow-dev]";

export const help = `Quality/speed sweep of one effect at a fixed pose. For each config: apply
it, render --converge frames, measure its cost, then capture an averaged
image and score it against the reference config.

Finding the effect: the first effect of the view whose desc has the key
--effect (default "clouds", e.g. { clouds: {...} }), added before the view
was registered or after; none within 60 s exits 2, naming the effects the
page has. Each config's values are assigned onto that effect's handle.ref.raw object, so
the keys are the raw effect's properties, not the desc's.

Independent configs: before each config, every key that any config or
"base" sets is restored to its value at page load, then "base" and the
config's "set" are assigned in order. The run warns about a key that reads
undefined (write-only, e.g. a quality preset: put it in every config or in
"base") and about one whose setter changes other keys. --reload instead
opens a fresh page per config (slower, fully independent).

Speed, per config:
  syncP50/syncP90  synchronized frame time: preRender to the end of a 1 px
                   readback after the frame (CPU submit + GPU). Trust this.
  gpuP50           EXT_disjoint_timer_query_webgl2 time; timerPlausible is
                   false (timerReasons says why) when it exceeds the frame
                   interval or the synchronized frame, as on ANGLE/Metal.
  frameMs/p50/p95  rAF interval while rendering continuously (pipelined, so
                   CPU-bound frames hide GPU cost); renderMs: CPU time of the
                   view's render call.

Cost rounds: the cost of a config is its syncP50 minus that of the maskFrom
(effect-off) config measured in the same round. Round 1 is the capture pass
above; each further round (--rounds, default 3) opens a new page load and
measures every config again without capturing, in the order rotated by one
(A B C, B C A, C A B), so drift over time does not favour the configs that
come first. Each config reports cost per round and its min-max; read a cost
difference as real only when the ranges do not overlap.

A/A floor: by default the reference config is measured again on a separate
page load (--aa none skips it), reported as "aa". A config differs from the
reference only where its scores are worse than the A/A pair's.

Not run: every score is relative (to the reference, the effect-off config
of the same round, the A/A pair), so when any page load never went idle or
logged an error or a failed request (status >= 400, or no response), the
whole sweep is "not run": results.json lists why in "notRun", and the
command exits 2. Otherwise it exits 0.

Options:
  --url <url>         page with the effect (required)
  --configs <file>    sweep spec (required):
                        { "reference": "ultra",
                          "maskFrom"?: "off",  // effect-off config: only
                                               // pixels it changes are scored
                          "pose"?: { "lng", "lat", "height", "heading", "pitch" },
                          "shots"?: 8,         // screenshots averaged
                                               // (default 8; 1 gives a
                                               // temporalStd of 0)
                          "base"?: { ... },    // assigned before every set
                          "configs": [{ "name": "ultra",
                                        "set": { "qualityPreset": "ultra" } }] }
  --out <dir>         output directory (required)
  --effect <key>      desc key that identifies the effect, default clouds
  --frames <n>        measured frames per timing run, default 240
  --converge <n>      frames rendered after applying a config, default 180
  --scale <n>         device scale factor, default 1
  --rounds <n>        cost rounds, default 3 (1 measures cost once)
  --reload            fresh page load per config, in every round
  --aa <mode>         reload (default) | none; none needs two configs at
                      least, or nothing is scored
  --allow-dev         measure a page whose WASM is a dev build or does not
                      report its build (refused by default: exit 2)

Output: <dir>/<config>.png per config (and <reference>~aa.png), results.json
({ env, errors, maskFrac, rounds, results, aa }; per config syncRuns, and
with maskFrom costRuns, costMin, costMax, costMedian), and sheet-<worst>.png, a contact
sheet of every config at the window where the lowest-SSIM config differs
most.`;

/** A sweep: each config's `set` is assigned onto the effect's raw object. */
export type SweepSpec = {
  reference: string;
  /** Config whose capture, against the reference, masks the effect's pixels. */
  maskFrom?: string;
  pose?: Pose;
  shots?: number;
  /** Assigned before every config's `set`. */
  base?: Record<string, unknown>;
  configs: { name: string; set: Record<string, unknown> }[];
};

type Config = SweepSpec["configs"][number];

/** Throws when the spec lists no config or its references do not name configs. */
export function validateSpec(spec: SweepSpec): void {
  if (!Array.isArray(spec.configs) || !spec.configs.length) {
    throw new Error("the sweep spec lists no configs");
  }
  const names = new Set<string>();
  for (const c of spec.configs) {
    if (names.has(c.name)) throw new Error(`duplicate config "${c.name}"`);
    names.add(c.name);
  }
  if (!names.has(spec.reference)) {
    throw new Error(`reference config "${spec.reference}" not in configs`);
  }
  if (spec.maskFrom && !names.has(spec.maskFrom)) {
    throw new Error(`maskFrom config "${spec.maskFrom}" not in configs`);
  }
}

/** Every key a config or `base` sets: the keys restored before each config. */
export function configKeys(spec: SweepSpec): string[] {
  const keys = new Set(Object.keys(spec.base ?? {}));
  for (const c of spec.configs) {
    for (const k of Object.keys(c.set)) keys.add(k);
  }
  return [...keys];
}

/** The assignments of one config: `base`, then its `set`. */
export function configAssignments(
  spec: SweepSpec,
  cfg: Config,
): Record<string, unknown> {
  return { ...spec.base, ...cfg.set };
}

/** `items` in the order of round `r` (0-based): rotated left by `r`. */
export function roundOrder<T>(items: readonly T[], r: number): T[] {
  const k = r % items.length; // NaN for [], which slice reads as 0
  return [...items.slice(k), ...items.slice(0, k)];
}

export type CostRuns = {
  /** syncP50 per round, in round order. */
  syncRuns: number[];
  /** syncP50 minus the effect-off config's in the same round. */
  costRuns?: number[];
  costMin?: number;
  costMax?: number;
  costMedian?: number;
};

/**
 * Per config, its synchronized frame time in each round and, given the
 * effect-off config, its cost per round (paired within the round) with the
 * min, max and median over rounds. Throws when a round misses a config.
 */
export function costRuns(
  syncByRound: readonly ReadonlyMap<string, number>[],
  names: readonly string[],
  off?: string,
): Map<string, CostRuns> {
  const at = (m: ReadonlyMap<string, number>, name: string, r: number) => {
    const v = m.get(name);
    if (v === undefined) throw new Error(`round ${r + 1} has no "${name}"`);
    return v;
  };
  const out = new Map<string, CostRuns>();
  for (const name of names) {
    const syncRuns = syncByRound.map((m, r) => at(m, name, r));
    const entry: CostRuns = { syncRuns };
    if (off !== undefined) {
      const cost = syncByRound.map((m, r) => at(m, name, r) - at(m, off, r));
      const sorted = [...cost].sort((a, b) => a - b);
      const mid = sorted.length >> 1;
      Object.assign(entry, {
        costRuns: cost,
        costMin: sorted[0],
        costMax: sorted[sorted.length - 1],
        costMedian:
          sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
      });
    }
    out.set(name, entry);
  }
  return out;
}

type Measured = Config & Record<string, any>;

/**
 * Screenshots averaged per capture (default 8); their spread per pixel is
 * the temporal std, which one shot cannot measure.
 */
export const captureShots = (spec: Pick<SweepSpec, "shots">): number =>
  spec.shots ?? 8;

const warnedUnreadable = new Set<string>();

/**
 * Quality/speed sweep of one effect at a fixed pose: per config, frame cost
 * (synchronized, timer query and rAF interval), then an averaged capture
 * scored against the reference within the effect mask, plus an A/A pair of
 * the reference from a separate page load. Writes results.json and a contact
 * sheet at the window where the worst config differs most.
 */
export async function run(argv: string[]) {
  const { values } = parse(argv, {
    url: { type: "string" },
    configs: { type: "string" },
    out: { type: "string" },
    effect: { type: "string", default: "clouds" },
    frames: { type: "string", default: "240" },
    converge: { type: "string", default: "180" },
    scale: { type: "string", default: "1" },
    rounds: { type: "string", default: "3" },
    reload: { type: "boolean", default: false },
    aa: { type: "string", default: "reload" },
    "allow-dev": { type: "boolean", default: false },
  });
  const spec = readJson<SweepSpec>(required(values.configs, "configs"));
  validateSpec(spec);
  if (!["reload", "none"].includes(values.aa)) {
    throw new Error(`--aa must be reload or none, not "${values.aa}"`);
  }
  if (spec.configs.length < 2 && values.aa === "none") {
    throw new Error(
      "a sweep of one config has nothing to score it against: add a config, or keep --aa reload for its A/A pair",
    );
  }
  const rounds = intOption(values.rounds, "rounds");
  const frames = intOption(values.frames, "frames");
  const converge = intOption(values.converge, "converge", 0);
  const scale = Number(values.scale);
  if (!(scale > 0)) {
    throw new Error(`--scale must be a positive number, not "${values.scale}"`);
  }
  if (rounds > 1 && !spec.maskFrom) {
    console.warn(
      "no maskFrom (effect-off) config: rounds report sync time only, not cost",
    );
  }
  const url = required(values.url, "url");
  const out = required(values.out, "out");
  mkdirSync(out, { recursive: true });
  const keys = configKeys(spec);
  const opts = {
    url,
    key: values.effect,
    keys,
    pose: spec.pose,
    scale,
    frames,
    converge,
    shots: captureShots(spec),
    allowDev: values["allow-dev"],
  };
  const browser = await launchBrowser({
    ...browserOptions(values),
    uncappedFrameRate: true,
  });
  const results: Measured[] = [];
  const stdMaps = new Map<string, Float32Array>();
  const errors: string[] = [];
  const syncByRound: Map<string, number>[] = [];
  const notRun: string[] = [];
  const close = async (s: Session, label: string) => {
    errors.push(...s.opened.errors);
    notRun.push(
      ...runNotCounted(label, {
        idle: s.idle,
        errors: s.opened.errors,
        failedRequests: s.opened.failedRequests,
      }),
    );
    await s.opened.close();
  };
  let env;
  let aa: Measured | undefined;
  try {
    let session: Session | undefined;
    for (const cfg of spec.configs) {
      session ??= await openSettled(browser, opts);
      env ??= session.env;
      const r = await measureConfig(
        session.opened.page,
        opts,
        cfg,
        configAssignments(spec, cfg),
        path.join(out, `${cfg.name}.png`),
      );
      stdMaps.set(cfg.name, r.std);
      results.push(r.result);
      if (values.reload) {
        await close(session, `capture of ${cfg.name}:`);
        session = undefined;
      }
    }
    if (session) await close(session, "capture round:");
    syncByRound.push(new Map(results.map((r) => [r.name, r.syncP50])));
    for (let r = 1; r < rounds; r++) {
      const sync = new Map<string, number>();
      let s: Session | undefined;
      for (const cfg of roundOrder(spec.configs, r)) {
        s ??= await openSettled(browser, opts);
        const ms = await measureSync(
          s.opened.page,
          opts,
          cfg,
          configAssignments(spec, cfg),
        );
        sync.set(cfg.name, ms);
        console.log(`round ${r + 1}`, cfg.name, `sync ${round(ms)} ms`);
        if (values.reload) {
          await close(s, `round ${r + 1}, ${cfg.name}:`);
          s = undefined;
        }
      }
      if (s) await close(s, `round ${r + 1}:`);
      syncByRound.push(sync);
    }
    if (values.aa === "reload") {
      const s = await openSettled(browser, opts);
      try {
        const cfg = spec.configs.find(
          (c) => c.name === spec.reference,
        ) as Config;
        const r = await measureConfig(
          s.opened.page,
          opts,
          { ...cfg, name: `${cfg.name}~aa` },
          configAssignments(spec, cfg),
          path.join(out, `${cfg.name}~aa.png`),
        );
        stdMaps.set(r.result.name, r.std);
        aa = r.result;
      } finally {
        await close(s, "A/A load:");
      }
    }
  } finally {
    await browser.close();
  }

  const costs = costRuns(
    syncByRound,
    spec.configs.map((c) => c.name),
    spec.maskFrom,
  );
  for (const r of results) Object.assign(r, costs.get(r.name));
  const ref = results.find((r) => r.name === spec.reference) as Measured;
  const R = await loadRgb(ref.file);
  let mask: Uint8Array | undefined;
  if (spec.maskFrom) {
    const off = results.find((r) => r.name === spec.maskFrom) as Measured;
    mask = effectMask(R, await loadRgb(off.file));
  }
  const maskFrac = mask ? mask.reduce((a, b) => a + b, 0) / mask.length : 1;
  let worst: { name: string; ssim: number; diff: Uint8Array } | undefined;
  for (const r of aa ? [...results, aa] : results) {
    const m = compareImages(await loadRgb(r.file), R, mask);
    Object.assign(r, {
      ssim: m.ssim,
      ssimWorst: m.ssimWorst,
      psnr: m.psnr,
      p99diff: m.p99,
      pxOver8: m.over8,
      temporalStd: maskedMean(stdMaps.get(r.name) as Float32Array, mask),
    });
    const candidate = r !== ref && r !== aa && r.name !== spec.maskFrom;
    if (candidate && (!worst || m.ssim < worst.ssim)) {
      worst = { name: r.name, ssim: m.ssim, diff: m.diff };
    }
  }
  if (worst) {
    const window = largestDiffWindow(worst.diff, R.width, R.height);
    await contactSheet(
      results.map((r) => ({ label: r.name, file: r.file })),
      window,
      path.join(out, `sheet-${worst.name}.png`),
    );
  }
  writeFileSync(
    path.join(out, "results.json"),
    JSON.stringify(
      {
        env,
        ...(notRun.length && { notRun }),
        errors: errors.slice(0, 5),
        maskFrac,
        rounds,
        results,
        aa,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ ...env, memory: undefined, maskFrac }));
  console.table(
    (aa ? [...results, aa] : results).map((r) =>
      defined({
        name: r === aa ? `${r.name} (A/A, new load)` : r.name,
        "sync ms": round(r.syncP50),
        "sync p90": round(r.syncP90),
        "cost ms (min-max)":
          r.costMin === undefined
            ? undefined
            : `${round(r.costMedian)} (${round(r.costMin)}-${round(r.costMax)})`,
        "timer ms":
          r.gpuP50 === undefined
            ? undefined
            : `${round(r.gpuP50)}${r.timerPlausible ? "" : " (implausible)"}`,
        "frame ms": round(r.frameMs),
        ssim: round(r.ssim, 4),
        ssimWorst: round(r.ssimWorst, 3),
        psnr: round(r.psnr, 1),
        p99: r.p99diff,
        over8: round(100 * r.pxOver8),
        tStd: round(r.temporalStd),
      }),
    ),
  );
  if (results.some((r) => r.timerPlausible === false)) {
    console.log(
      "timer values are implausible on this driver: compare configs by sync ms",
    );
  }
  if (notRun.length) {
    console.log(`not run: ${notRun.join("; ")}`);
    return EXIT.notRun;
  }
  return EXIT.pass;
}

type SweepOptions = {
  url: string;
  key: string;
  keys: string[];
  pose?: Pose;
  scale: number;
  frames: number;
  converge: number;
  shots: number;
  allowDev: boolean;
};

type Session = {
  opened: OpenedPage;
  /** Whether the view stayed idle before the configs were applied. */
  idle: boolean;
  env: Awaited<ReturnType<typeof viewEnv>> & {
    settleMs: number;
    wasm: WasmBuild;
  };
};

async function openSettled(
  browser: Browser,
  o: SweepOptions,
): Promise<Session> {
  const opened = await openPage(browser, o.url, {
    deviceScaleFactor: o.scale,
    bench: { freezeClouds: true },
    refuseDevWasm: !o.allowDev,
  });
  try {
    const { page } = opened;
    try {
      await page.waitForFunction(
        (key) =>
          (globalThis as any).__navaraBench.effects.some(
            (e: any) => e.desc && key in e.desc,
          ),
        o.key,
        { timeout: 60000 },
      );
    } catch {
      const keys: string[] = await page.evaluate(() =>
        (globalThis as any).__navaraBench.effects.flatMap((e: any) =>
          Object.keys(e.desc ?? {}),
        ),
      );
      throw new Error(
        `no effect whose desc has the key "${o.key}" was added within 60 s (the page's effects: ${keys.join(", ") || "none"})`,
      );
    }
    const settled = await settleAtPose(page, { pose: o.pose, minMs: 8000 });
    return {
      opened,
      idle: settled.idle,
      env: {
        ...(await viewEnv(page)),
        settleMs: settled.settledMs,
        wasm: opened.wasm,
      },
    };
  } catch (e) {
    await opened.close();
    throw e;
  }
}

/** Assigns a config onto the effect and warns about keys that leak. */
async function applyConfig(
  page: Page,
  o: SweepOptions,
  cfg: Config,
  set: Record<string, unknown>,
) {
  const applied = await page.evaluate(
    ({ key, set, keys }) => {
      const bench = (globalThis as any).__navaraBench;
      const r = bench.applyEffectConfig(key, set, keys);
      bench.freezeClouds();
      return r;
    },
    { key: o.key, set, keys: o.keys },
  );
  if (!applied.found) throw new Error(`no effect with desc key "${o.key}"`);
  const leaking = applied.unreadable.filter(
    (k: string) => !(k in set) && !warnedUnreadable.has(k),
  );
  if (leaking.length) {
    for (const k of leaking) warnedUnreadable.add(k);
    console.warn(
      `${cfg.name}: ${leaking.join(", ")} cannot be read back, so it keeps the previous config's value; set it in "base" or use --reload`,
    );
  }
  if (applied.unrestored.length) {
    console.warn(
      `${cfg.name}: ${applied.unrestored.join(", ")} did not restore to the page's value; consider --reload`,
    );
  }
  return applied;
}

/**
 * The warm-up of the synchronized run after a timer run: the timer run's
 * warm-up renders the converge frames, but without the timer extension it
 * renders nothing, so the synchronized run renders them instead.
 */
export function syncWarmup(
  timer: object,
  converge: number,
): number | undefined {
  return "error" in timer ? converge : undefined;
}

/** A cost round: applies the config, renders the converge frames, returns syncP50. */
async function measureSync(
  page: Page,
  o: SweepOptions,
  cfg: Config,
  set: Record<string, unknown>,
): Promise<number> {
  await applyConfig(page, o, cfg, set);
  const sync = await measureSyncFrameTime(page, {
    frames: o.frames,
    warmup: o.converge,
  });
  return sync.spanP50;
}

async function measureConfig(
  page: Page,
  o: SweepOptions,
  cfg: Config,
  set: Record<string, unknown>,
  file: string,
) {
  const applied = await applyConfig(page, o, cfg, set);
  const timer = await measureGpuFrameTime(page, {
    frames: o.frames,
    warmup: o.converge,
  });
  const sync = await measureSyncFrameTime(page, {
    frames: o.frames,
    warmup: syncWarmup(timer, o.converge),
  });
  const timing =
    "error" in timer
      ? { timerError: timer.error }
      : {
          frameMs: timer.frameMean,
          p50: timer.frameP50,
          p95: timer.frameP95,
          renderMs: timer.renderMs,
          gpuP50: timer.gpuP50,
          gpuP90: timer.gpuP90,
          ...(({ plausible, reasons }) => ({
            timerPlausible: plausible,
            timerReasons: reasons,
          }))(checkTimer(timer, sync)),
        };
  // Rendering continues through the capture, so temporal effects stay converged.
  const img = await captureAveraged(page, { shots: o.shots, warmupMs: 300 });
  await writePng(img, file);
  const result: Measured = {
    ...cfg,
    ...timing,
    syncP50: sync.spanP50,
    syncP90: sync.spanP90,
    syncFrameP50: sync.intervalP50,
    unrestored: applied.unrestored.length ? applied.unrestored : undefined,
    file,
  };
  console.log(
    cfg.name,
    `sync ${round(sync.spanP50)} ms`,
    "error" in timer
      ? `timer ${timer.error}`
      : `timer ${round(timer.gpuP50)} ms${"timerPlausible" in timing && timing.timerPlausible ? "" : " (implausible)"}, frame ${round(timer.frameMean)} ms`,
  );
  return { result, std: img.std };
}
