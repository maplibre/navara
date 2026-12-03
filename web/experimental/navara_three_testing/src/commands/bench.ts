/* eslint-disable @typescript-eslint/no-explicit-any */
import { writeFileSync } from "node:fs";

import { launchBrowser, openPage } from "../node/browser.js";
import { mean, quantile } from "../node/metrics.js";
import { parseScenario, poseAt, totalFrames } from "../node/scenario.js";

import {
  browserOptions,
  measuredExit,
  parse,
  readJson,
  pageProblems,
  required,
} from "./common.js";

export const usage =
  "bench --url http://localhost:5173/examples/terrain-mvt.html --scenario path.json --out out.json [--count-gl] [--hover] [--cache dir] [--offline] [--shot file.png] [--allow-dev]";

export const help = `Drives a camera path whose pose is a function of the frame index (every
run sees the same pose sequence regardless of FPS), then waits for idle at
the last pose. Starts from a loaded scene at the first pose.

Options:
  --url <url>         page (required)
  --scenario <file>   camera path (required):
                        { "keyframes": [{ "pose": { "lng", "lat", "height",
                                                    "heading", "pitch" } },
                                        { "frames": 240, "pose": {...} }],
                          "warmupTimeoutMs"?: 60000,
                          "settleTimeoutMs"?: 30000 }
                      height interpolates geometrically, heading the short
                      way; an unknown key, fewer than two keyframes or a
                      path of no frame is a usage error (exit 2)
  --out <file>        summary (required): path fps and frame times (p50,
                      p95), update/render ms, draw calls, settle time, WebGL
                      call counts, memory ledger, network-cache stats
  --count-gl          count every WebGL call and time the syncing ones
  --hover             dispatch pointer moves every frame (hover picking)
  --cache <dir>       network cache, default .navara-testing/netcache
  --offline           answer cache misses with 404
  --shot <file>       screenshot at the end
  --allow-dev         measure a page whose WASM is a dev build or does not
                      report its build (refused by default: exit 2)

The run is "not run" (notRun in the summary, exit 2) when the view never went
idle at the first pose or, within settleTimeoutMs, at the last one, or the
page logged an error or a failed request (status >= 400, or no response; a
cache miss under --offline is one). Otherwise it exits 0.`;

/**
 * Why a bench run does not count: the view never went idle at the first
 * pose (the path started on an unloaded scene) or at the last (no settle
 * time), or the page logged errors or failed requests.
 */
export function benchNotRun(r: {
  warmIdle: boolean;
  settled: boolean;
  errors: readonly string[];
  failedRequests: readonly string[];
}): string[] {
  return [
    ...(r.warmIdle ? [] : ["first pose: did not settle"]),
    ...(r.settled ? [] : ["last pose: did not settle"]),
    ...pageProblems(r),
  ];
}

/**
 * Drives a camera path (one pose per frame, so every run sees the same
 * sequence regardless of FPS), then waits for idle at the last pose. Reports
 * per-frame timings, WebGL call counts, memory and network-cache stats.
 */
export async function run(argv: string[]) {
  const { values } = parse(argv, {
    url: { type: "string" },
    scenario: { type: "string" },
    out: { type: "string" },
    "count-gl": { type: "boolean", default: false },
    hover: { type: "boolean", default: false },
    cache: { type: "string", default: ".navara-testing/netcache" },
    offline: { type: "boolean", default: false },
    shot: { type: "string" },
    "allow-dev": { type: "boolean", default: false },
  });
  const url = required(values.url, "url");
  const out = required(values.out, "out");
  const scenarioFile = required(values.scenario, "scenario");
  const scenario = parseScenario(readJson(scenarioFile), scenarioFile);
  let notRun: string[];
  const browser = await launchBrowser({
    ...browserOptions(values),
    uncappedFrameRate: true,
    args: ["--enable-precise-memory-info"],
  });
  try {
    const opened = await openPage(browser, url, {
      netCache: {
        dir: values.cache,
        mode: values.offline ? "replay" : "record",
      },
      bench: { countGl: values["count-gl"] },
      refuseDevWasm: !values["allow-dev"],
    });
    const { page, context, errors } = opened;
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const poses = Array.from({ length: totalFrames(scenario) + 1 }, (_, i) =>
      poseAt(scenario, i),
    );
    // Start from a loaded scene at the first pose, so the path never races
    // page initialization.
    const warm = await page.evaluate(
      async ({ pose, timeout }) => {
        const bench = (globalThis as any).__navaraBench;
        const t0 = performance.now();
        bench.view().setCamera(pose);
        const idle = await bench.waitIdle(timeout);
        return { idle, ms: performance.now() - t0 };
      },
      { pose: poses[0], timeout: scenario.warmupTimeoutMs ?? 60000 },
    );
    if (values.hover) {
      // A hover listener makes the view run hover picking.
      await page.evaluate(() =>
        (globalThis as any).__navaraBench.view().on("featureHover", () => {}),
      );
    }
    const result = await page.evaluate(
      async ({ poses, hover, settleTimeoutMs }) => {
        const bench = (globalThis as any).__navaraBench;
        const view = bench.view();
        const renderer = view._renderer;
        const snapGl = () => ({ ...bench.gl.counts });
        const diff = (a: Record<string, number>, b: Record<string, number>) => {
          const o: Record<string, number> = {};
          for (const k of Object.keys(b)) {
            const d = b[k] - (a[k] || 0);
            if (d) o[k] = d;
          }
          return o;
        };
        const frames: Record<string, number | boolean>[] = [];
        let idleAt: number;
        view.on("idle", () => {
          idleAt = performance.now();
        });
        const onFrame = (t: any) => {
          frames.push({
            total: t.totalMs,
            update: t.updateMs,
            render: t.renderMs,
            rendered: t.rendered,
            calls: renderer.info.render.calls,
            tris: renderer.info.render.triangles,
          });
        };
        view.on("frame", onFrame);
        const rect = renderer.domElement.getBoundingClientRect();
        const gl0 = snapGl();
        const glMs0 = { ...bench.gl.ms };
        const t0 = performance.now();
        view.setCamera(poses[0]);
        await new Promise<void>((resolve) => {
          let i = 0;
          const step = () => {
            if (++i >= poses.length) return resolve();
            view.setCamera(poses[i]);
            if (hover) {
              const x =
                rect.left + rect.width * (0.3 + (0.4 * ((i * 7) % 100)) / 100);
              const y =
                rect.top + rect.height * (0.3 + (0.4 * ((i * 13) % 100)) / 100);
              renderer.domElement.dispatchEvent(
                new PointerEvent("pointermove", {
                  clientX: x,
                  clientY: y,
                  buttons: 0,
                  bubbles: true,
                }),
              );
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        });
        const pathMs = performance.now() - t0;
        const pathFrames = frames.length;
        // waitIdle also reads the idle flag, so a view already idle when the
        // path ends (its idle event fired during the path) settles at once.
        idleAt = -1;
        const tSettle = performance.now();
        const settled: boolean = await bench.waitIdle(settleTimeoutMs);
        const settleMs = (idleAt > 0 ? idleAt : performance.now()) - tSettle;
        view.off?.("frame", onFrame);
        const glMs: Record<string, number> = {};
        for (const k of Object.keys(bench.gl.ms))
          glMs[k] = bench.gl.ms[k] - (glMs0[k] || 0);
        const perf = performance as any;
        return {
          pathMs,
          pathFrames,
          settleMs,
          settled,
          frames,
          glAll: diff(gl0, snapGl()),
          glMs,
          ledger: view.memoryStats(),
          rendererMemory: {
            ...renderer.info.memory,
            programs: renderer.info.programs?.length,
          },
          jsHeapMB: perf.memory
            ? perf.memory.usedJSHeapSize / 1048576
            : undefined,
        };
      },
      {
        poses,
        hover: values.hover,
        settleTimeoutMs: scenario.settleTimeoutMs ?? 30000,
      },
    );
    const { metrics } = await cdp.send("Performance.getMetrics");
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
    if (values.shot) await page.screenshot({ path: values.shot });
    const gpu = await page.evaluate(
      () => (globalThis as any).__navaraBench.env().renderer as string,
    );
    await opened.close();

    notRun = benchNotRun({
      warmIdle: warm.idle,
      settled: result.settled,
      ...opened,
    });
    const path = result.frames.slice(0, result.pathFrames);
    const col = (k: string) => path.map((f) => Number(f[k] ?? 0));
    const summary = {
      url,
      wasm: opened.wasm,
      ...(notRun.length && { notRun }),
      warm,
      gpu,
      missed: opened.net?.missed.slice(0, 50),
      errors: errors.slice(0, 10),
      failedRequests: opened.failedRequests.slice(0, 10),
      net: opened.net && { ...opened.net, missed: opened.net.missed.length },
      path: {
        frames: result.pathFrames,
        ms: result.pathMs,
        fps: (1000 * result.pathFrames) / result.pathMs,
        totalMs: {
          mean: mean(col("total")),
          p50: quantile(col("total"), 0.5),
          p95: quantile(col("total"), 0.95),
        },
        updateMs: mean(col("update")),
        renderMs: mean(col("render")),
        callsPerFrame: mean(col("calls")),
        renderedFrac: mean(path.map((f) => (f.rendered ? 1 : 0))),
        trisPerFrame: mean(col("tris")),
      },
      settle: {
        ms: result.settleMs,
        settled: result.settled,
        frames: result.frames.length - result.pathFrames,
      },
      gl: result.glAll,
      glMs: result.glMs,
      ledger: result.ledger,
      rendererMemory: result.rendererMemory,
      jsHeapMB: result.jsHeapMB,
      cdp: {
        JSHeapUsedSize: m.JSHeapUsedSize / 1048576,
        TaskDuration: m.TaskDuration,
        ScriptDuration: m.ScriptDuration,
      },
    };
    writeFileSync(out, JSON.stringify(summary, null, 2));
    console.log(
      JSON.stringify({
        warm,
        rf: summary.path.renderedFrac.toFixed(2),
        fps: summary.path.fps.toFixed(1),
        p50: summary.path.totalMs.p50?.toFixed(2),
        calls: summary.path.callsPerFrame.toFixed(0),
        settle: summary.settle.ms.toFixed(0),
        net: summary.net,
        gpu,
        errors: errors.length,
        failedRequests: opened.failedRequests.length,
        ...(notRun.length && { notRun }),
      }),
    );
  } finally {
    await browser.close();
  }
  return measuredExit(notRun.length ? 0 : 1);
}
