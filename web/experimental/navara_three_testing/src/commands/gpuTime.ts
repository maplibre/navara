import { writeFileSync } from "node:fs";

import { launchBrowser, openPage } from "../node/browser.js";
import {
  checkTimer,
  measurementGaps,
  summarizeGpuTime,
  trustedMeasurement,
  type GpuTimeRun,
} from "../node/gpuTiming.js";
import {
  goToPose,
  measureGpuFrameTime,
  measureSyncFrameTime,
} from "../node/page.js";

import {
  browserOptions,
  intOption,
  measuredExit,
  parse,
  parseVariants,
  readCases,
  defined,
  required,
  round,
  runNotCounted,
} from "./common.js";

export const usage =
  "gpu-time --cases cases.json --variants a=5173,b=5174 [--rounds 3] [--frames 240] [--mode both|sync|timer] [--sync] [--out out.json] [--only names] [--allow-dev]";

export const help = `Frame cost of each case on each variant, at the case's pose, rendering
continuously. Two measurements per page load:

  sync   Each frame ends with a 1 px readPixels in the view's postRender, so
         the GPU finishes it before the next starts. spanP50/P90: preRender to
         the end of the readback (CPU submit + GPU execution of the frame);
         intervalP50: between successive readbacks (the whole frame). Works
         alike on every driver; includes the CPU's share of the frame.
  timer  EXT_disjoint_timer_query_webgl2 around preRender..postRender (GPU
         only), plus frameP50, the rAF interval of the same frames. Flagged
         "plausible: false" (with reasons) when GPU p50 exceeds the frame
         interval p50 or the synchronized frame p50 by more than 10%: frames
         pipeline, so neither can be smaller than the real GPU time. ANGLE on
         Metal (macOS) reports several frames' worth and fails this check.

Every round opens a fresh page per case and variant; the variant order
alternates per round to cancel thermal drift. Compare variants against the
spread between rounds (syncSpanRange), which is the page-load noise.

A run whose view never went idle at the pose, whose page logged an error or
a failed request (status >= 400, or no response), or that measured nothing
(--mode timer without EXT_disjoint_timer_query_webgl2, no frame rendered) is
"not run": listed
with its reasons (notRun) and left out of the summary. Exits 0 when a run
counted, 2 when none did.

Options:
  --cases <file>      JSON array of cases (required):
                        [{ "name": "ssr", "path": "/examples/ssr-puddle.html",
                           "pose"?: { "lng", "lat", "height", "heading",
                                      "pitch", "roll"? } }]
                      path is appended to each variant's origin. Without a
                      pose, the page's own camera is used once it is idle.
  --variants <list>   name=port (http://localhost:<port>) or name=origin,
                      comma-separated (required). The first is the baseline
                      of syncVsFirst / timerVsFirst.
  --rounds <n>        default 3
  --frames <n>        measured frames per measurement, default 240 (after 30
                      warm-up frames)
  --mode <m>          both (default) | sync | timer
  --sync              same as --mode sync
  --only <names>      comma-separated case names (a name the file lacks
                      is a usage error)
  --allow-dev         measure a page whose WASM is a dev build or does not
                      report its build (refused by default: exit 2)
  --out <file>        writes { trust, summary, runs }: summary has one row
                      per case and variant (medians over rounds); runs has
                      every round's raw timer and sync results.

The page needs a ThreeView registered with __navaraBench: the Vite plugin
(@navaramap/three-testing/vite) or exposeDebugProbe in the page.`;

/**
 * Why a run does not count: its page never went idle at the pose or logged
 * errors or failed requests, or it measured nothing.
 */
export function runNotRun(
  run: Pick<GpuTimeRun, "timer" | "sync">,
  page: {
    idle: boolean;
    errors: readonly string[];
    failedRequests: readonly string[];
  },
): string[] {
  return [...runNotCounted("page", page), ...measurementGaps(run)];
}

/**
 * Frame cost per case and variant: a synchronized wall-clock measurement and
 * a timer-query one checked for plausibility. Variant order alternates per
 * round to cancel thermal drift.
 */
export async function run(argv: string[]) {
  const { values } = parse(argv, {
    cases: { type: "string" },
    variants: { type: "string" },
    rounds: { type: "string", default: "3" },
    frames: { type: "string", default: "240" },
    mode: { type: "string", default: "both" },
    sync: { type: "boolean", default: false },
    out: { type: "string" },
    only: { type: "string" },
    "allow-dev": { type: "boolean", default: false },
  });
  const mode = values.sync ? "sync" : values.mode;
  if (!["both", "sync", "timer"].includes(mode)) {
    throw new Error(`--mode must be both, sync or timer, not "${mode}"`);
  }
  const cases = readCases(required(values.cases, "cases"), values.only);
  const variants = parseVariants(required(values.variants, "variants"));
  const frames = intOption(values.frames, "frames");
  const rounds = intOption(values.rounds, "rounds");
  const browser = await launchBrowser({
    ...browserOptions(values),
    uncappedFrameRate: true,
  });
  const runs: GpuTimeRun[] = [];
  try {
    for (let r = 0; r < rounds; r++) {
      for (const c of cases) {
        for (const v of r % 2 ? [...variants].reverse() : variants) {
          const opened = await openPage(browser, v.origin + c.path, {
            refuseDevWasm: !values["allow-dev"],
          });
          try {
            const idle = await goToPose(opened.page, c.pose);
            const run: GpuTimeRun = {
              round: r,
              case: c.name,
              variant: v.name,
              wasm: opened.wasm,
            };
            if (mode !== "sync") {
              run.timer = await measureGpuFrameTime(opened.page, { frames });
            }
            if (mode !== "timer") {
              run.sync = await measureSyncFrameTime(opened.page, { frames });
            }
            if (run.timer && !("error" in run.timer)) {
              Object.assign(run.timer, checkTimer(run.timer, run.sync));
            }
            const notRun = runNotRun(run, { idle, ...opened });
            if (notRun.length) run.notRun = notRun;
            runs.push(run);
            console.log(r, c.name, v.name, formatRun(run));
          } finally {
            await opened.close();
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
  const summary = summarizeGpuTime(runs);
  const trust = trustedMeasurement(summary);
  console.table(
    summary.map((s) =>
      defined({
        case: s.case,
        variant: s.variant,
        "sync p50": round(s.syncSpanP50),
        "sync p90": round(s.syncSpanP90),
        "sync range": s.syncSpanRange?.map((x) => round(x)).join("-"),
        "sync vs first": pct(s.syncVsFirst),
        "frame (synced)": round(s.syncIntervalP50),
        "timer p50": round(s.timerGpuP50),
        plausible: s.timerPlausible,
        "timer vs first": pct(s.timerVsFirst),
        "frame interval": round(s.frameP50),
      }),
    ),
  );
  console.log(
    trust === "timer"
      ? "trust: timer (GPU only; every value is within the frame interval). sync adds the CPU's share."
      : trust === "sync"
        ? `trust: sync${mode === "sync" ? "" : " (timer values are implausible or missing; see plausible/reasons)"}`
        : "trust: none (no usable measurement)",
  );
  if (values.out) {
    writeFileSync(
      values.out,
      JSON.stringify({ trust, summary, runs }, null, 1),
    );
  }
  return measuredExit(runs.filter((r) => !r.notRun).length);
}

const pct = (x?: number) =>
  x === undefined ? undefined : `${x >= 0 ? "+" : ""}${(100 * x).toFixed(1)}%`;

function formatRun(r: GpuTimeRun): string {
  const parts: string[] = r.notRun ? [`NOT RUN (${r.notRun.join("; ")})`] : [];
  if (r.sync) {
    parts.push(
      `sync ${round(r.sync.spanP50)}/${round(r.sync.spanP90)} ms (frame ${round(r.sync.intervalP50)})`,
    );
  }
  if (r.timer) {
    parts.push(
      "error" in r.timer
        ? `timer ${r.timer.error}`
        : `timer ${round(r.timer.gpuP50)}/${round(r.timer.gpuP90)} ms (frame ${round(r.timer.frameP50)})${r.timer.plausible ? "" : " IMPLAUSIBLE"}`,
    );
  }
  return parts.join("  ");
}
