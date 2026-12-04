/* eslint-disable @typescript-eslint/no-explicit-any */
import { writeFileSync } from "node:fs";

import type { Page } from "playwright";

import { launchBrowser, openPage } from "../node/browser.js";

import {
  browserOptions,
  checkDatasetIds,
  exitCode,
  intOption,
  judge,
  pageProblems,
  parse,
  problemsSince,
  required,
  round,
  type Verdict,
} from "./common.js";

export const usage =
  "leak --url http://localhost:5173/examples/debug-3dtiles.html [--cycles 6] [--baseline <id>] [--scale tiles|none] [--out out.json] <dataset id>...";

export const help = `Load/clear cycles of each dataset through a probe page whose actions
include select(id), clear() and settle(ms), and whose page state lists its
dataset ids in "datasets". Prints the probe's memory
counters after every clear; without a leak they return to the same values.
Each resource kind's growth per cycle is the least-squares slope over the
cycles after the first (which may allocate shared resources once). Without
--baseline that growth is judged as it is, so a leak common to every
dataset flags each of them.

With --baseline <id>, the baseline dataset is cycled before and after the
others, and each dataset's growth minus the baseline's (the mean of its two
runs) is judged. A leak common to every dataset, such as tiles kept in a
retention pool on delete, then cancels out, and what remains is the
dataset's own. Such a leak grows with the dataset's size, so by default
(--scale tiles) the baseline's growth is first scaled by the ratio of the
tiles each dataset holds while loaded (retainedTiles3d while loaded minus
after the previous clear), which the dataset's own leak does not change;
--scale none subtracts it as is.
Kinds: textures, geometries, bufferCount, gpuBytesEst, retainedTiles3d.
When the probe has gl(), each dataset also gets a table of the WebGL textures (by
internal format and size) and buffers left per cycle, which tells a leak of
a new resource apart from one common to every dataset. A
kind is flagged when its excess is at least 0.5 per cycle (64 KiB
for gpuBytesEst).

Verdict per dataset: "fail" when a kind is flagged or the page logged an
error or a failed request (status >= 400, or no response) during its cycles;
else "not run" when a settle(30000) of its cycles (or, with --baseline, of
the baseline's) returned false, since a counter read before the view went
idle is not a leak; else "pass". Exit 1 on any failure (errors or failed
requests of the page's own load included), else 2 on any "not run", else 0.

Arguments: <dataset id>... (at least one; an id, or a --baseline, that the
page's datasets do not list is a usage error, exit 2)

Options:
  --url <url>         probe page (required)
  --cycles <n>        default 6, at least 3: the growth is a slope over
                      the cycles after the first
  --baseline <id>     dataset whose growth is subtracted
  --scale <mode>      tiles (default) | none
  --out <file>        { cycles, growth, excess, flagged, verdict, reasons }
                      per dataset, and the baseline's growth`;

export const LEAK_KINDS = [
  "textures",
  "geometries",
  "bufferCount",
  "gpuBytesEst",
  "retainedTiles3d",
] as const;
type Kind = (typeof LEAK_KINDS)[number];
export type Growth = Record<Kind, number>;

/**
 * Growth per cycle of each kind: the least-squares slope of the counters
 * after each clear, skipping the first cycle when there are at least three.
 */
export function growthPerCycle(rows: Record<string, number>[]): Growth {
  const xs = rows.length >= 3 ? rows.slice(1) : rows;
  const out = {} as Growth;
  for (const k of LEAK_KINDS) {
    const ys = xs.map((r) => r[k] ?? 0);
    const n = ys.length;
    const mx = (n - 1) / 2;
    const my = ys.reduce((a, b) => a + b, 0) / Math.max(1, n);
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - mx) * (ys[i] - my);
      den += (i - mx) ** 2;
    }
    out[k] = den ? num / den : 0;
  }
  return out;
}

/** `a - scale * b` per kind. */
export function subtractGrowth(a: Growth, b: Growth, scale = 1): Growth {
  const excess = {} as Growth;
  for (const k of LEAK_KINDS) excess[k] = a[k] - scale * b[k];
  return excess;
}

/**
 * The tiles a dataset holds while loaded: per cycle after the first, its
 * retainedTiles3d while loaded minus the count after the previous clear,
 * averaged. A leak of the dataset's own does not change it, so it can scale
 * the baseline without hiding that leak. 0 with fewer than two cycles.
 */
export function heldTiles(
  rows: readonly { loadedRetained: number; retainedTiles3d: number }[],
): number {
  let sum = 0;
  for (let i = 1; i < rows.length; i++) {
    sum += rows[i].loadedRetained - rows[i - 1].retainedTiles3d;
  }
  return rows.length > 1 ? sum / (rows.length - 1) : 0;
}

/** The baseline's factor: the ratio of held tiles, 1 when it holds none. */
export const tileScale = (held: number, baselineHeld: number) =>
  baselineHeld > 0 ? held / baselineHeld : 1;

/**
 * The growth to judge and the kinds it flags: the dataset's own growth
 * without a baseline, else minus the baseline's scaled by `scale`.
 */
export function judgeGrowth(
  growth: Growth,
  baseline?: { growth: Growth; scale: number },
): { excess: Growth; flagged: Kind[] } {
  const excess = baseline
    ? subtractGrowth(growth, baseline.growth, baseline.scale)
    : growth;
  return { excess, flagged: flaggedKinds(excess) };
}

/** Kinds whose excess growth reaches the flag threshold. */
export function flaggedKinds(excess: Growth): Kind[] {
  return LEAK_KINDS.filter(
    (k) => excess[k] >= (k === "gpuBytesEst" ? 65536 : 0.5),
  );
}

type GlSnapshot =
  | {
      textures: { kind: string; count: number; bytes: number }[];
      buffers: { count: number; bytes: number };
    }
  | undefined;

/**
 * Per format and size, the WebGL resources added per cycle between the
 * second snapshot and the last (the first cycle may allocate shared ones).
 * Rows that do not grow are omitted. Needs a probe with `gl()`.
 */
export function glGrowthPerCycle(snaps: GlSnapshot[]) {
  const xs = (snaps.length >= 3 ? snaps.slice(1) : snaps).filter(
    (s): s is NonNullable<GlSnapshot> => !!s,
  );
  if (xs.length < 2) return [];
  const first = xs[0];
  const last = xs[xs.length - 1];
  const n = xs.length - 1;
  const count = (s: NonNullable<GlSnapshot>, kind: string) =>
    s.textures.find((t) => t.kind === kind)?.count ?? 0;
  const kinds = new Set(
    [...first.textures, ...last.textures].map((t) => t.kind),
  );
  const rows: { resource: string; perCycle: number; bytesPerCycle: number }[] =
    [];
  for (const kind of kinds) {
    const d = (count(last, kind) - count(first, kind)) / n;
    if (d <= 0) continue;
    const per =
      (last.textures.find((t) => t.kind === kind)?.bytes ?? 0) /
      Math.max(1, count(last, kind));
    rows.push({
      resource: `texture ${kind}`,
      perCycle: Math.round(d * 100) / 100,
      bytesPerCycle: Math.round(d * per),
    });
  }
  const db = (last.buffers.count - first.buffers.count) / n;
  if (db > 0) {
    rows.push({
      resource: "buffer",
      perCycle: Math.round(db * 100) / 100,
      bytesPerCycle: Math.round((last.buffers.bytes - first.buffers.bytes) / n),
    });
  }
  return rows.sort((a, b) => b.bytesPerCycle - a.bytesPerCycle);
}

/**
 * The verdict of one dataset (see the command's help). A growth read before
 * the view went idle is not judged.
 */
export function judgeLeak(r: {
  unsettledCycles: number;
  baselineSettled: boolean;
  flagged: readonly string[];
  problems: string[];
}): Verdict {
  const settled = r.unsettledCycles === 0 && r.baselineSettled;
  return judge(
    [
      ...r.problems,
      settled && r.flagged.length > 0 && `flagged: ${r.flagged.join(", ")}`,
    ],
    [
      r.unsettledCycles > 0 && `${r.unsettledCycles} cycles did not settle`,
      !r.baselineSettled && "the baseline did not settle",
    ],
  );
}

async function cycle(page: Page, id: string, cycles: number) {
  return page.evaluate(
    async ({ id, cycles }) => {
      const pr = (globalThis as any).__navaraProbe;
      const out = [];
      for (let i = 0; i < cycles; i++) {
        pr.actions.select(id);
        const loadSettled = (await pr.actions.settle(30000)) === true;
        const loaded = pr.state();
        pr.actions.clear();
        const clearSettled = (await pr.actions.settle(30000)) === true;
        await new Promise((r) => setTimeout(r, 2000));
        out.push({
          i,
          settled: loadSettled && clearSettled,
          features: loaded.page.features,
          loadedRetained: loaded.memory.retainedTiles3d,
          ...pr.state().memory,
          gl: pr.gl ? pr.gl() : undefined,
        });
      }
      return out;
    },
    { id, cycles },
  );
}

const roundGrowth = (g: Growth) =>
  Object.fromEntries(LEAK_KINDS.map((k) => [k, round(g[k], 1)]));

/**
 * Load/clear cycles of each dataset through a probe page (`select`, `clear`,
 * `settle` actions); prints the probe's memory after every clear and, with a
 * baseline, each dataset's growth per cycle in excess of the baseline's.
 */
export async function run(argv: string[]) {
  const { values, positionals } = parse(argv, {
    url: { type: "string" },
    cycles: { type: "string", default: "6" },
    baseline: { type: "string" },
    scale: { type: "string", default: "tiles" },
    out: { type: "string" },
  });
  if (!["tiles", "none"].includes(values.scale)) {
    throw new Error(`--scale must be tiles or none, not "${values.scale}"`);
  }
  // The growth is a slope over the cycles after the first: two points at least.
  const cycles = intOption(values.cycles, "cycles", 3);
  const baseline = values.baseline;
  const url = required(values.url, "url");
  if (!positionals.length) throw new Error("missing <dataset id>");
  const browser = await launchBrowser(browserOptions(values));
  const report: Record<string, unknown> = {};
  const verdicts: Verdict[] = [];
  try {
    const opened = await openPage(browser, url, {
      viewport: { width: 1024, height: 768 },
      waitFor: "probe",
      bench: { trackGlResources: true },
    });
    const datasets: string[] | undefined = await opened.page.evaluate(
      () => (globalThis as any).__navaraProbe.state().page.datasets,
    );
    checkDatasetIds(
      baseline ? [baseline, ...positionals] : positionals,
      datasets,
    );
    const loadProblems = pageProblems(opened);
    if (loadProblems.length) {
      verdicts.push(judge(loadProblems));
      console.log(`page load: ${loadProblems.join("; ")}`);
    }
    const run = async (id: string, label = id) => {
      const problems = problemsSince(opened);
      const rows = await cycle(opened.page, id, cycles);
      console.log(label);
      console.table(rows.map(({ gl: _gl, ...r }) => r));
      const left = glGrowthPerCycle(rows.map((r) => r.gl as GlSnapshot));
      if (left.length) {
        console.log(`${label}: WebGL resources left per cycle`);
        console.table(left);
      }
      return {
        growth: growthPerCycle(rows as unknown as Record<string, number>[]),
        held: heldTiles(rows),
        rows,
        unsettledCycles: rows.filter((r) => !r.settled).length,
        problems: problems(),
      };
    };
    let base: Growth | undefined;
    let baseBefore: Awaited<ReturnType<typeof run>> | undefined;
    if (baseline) baseBefore = await run(baseline, `${baseline} (baseline)`);
    const runs = new Map<string, Awaited<ReturnType<typeof run>>>();
    for (const id of positionals) {
      const r = await run(id);
      runs.set(id, r);
      report[id] = { cycles: r.rows, growth: r.growth };
    }
    let baselineSettled = true;
    if (baseline && baseBefore) {
      const after = await run(baseline, `${baseline} (baseline, again)`);
      baselineSettled =
        baseBefore.unsettledCycles === 0 && after.unsettledCycles === 0;
      // Errors while the baseline cycles are charged to the run as a whole.
      if (baseBefore.problems.length || after.problems.length) {
        verdicts.push(judge([...baseBefore.problems, ...after.problems]));
      }
      const baseAfter = after.growth;
      base = {} as Growth;
      for (const k of LEAK_KINDS) {
        base[k] = (baseBefore.growth[k] + baseAfter[k]) / 2;
      }
      report.baseline = {
        id: baseline,
        before: baseBefore.growth,
        after: baseAfter,
        settled: baselineSettled,
      };
      const table: Record<string, unknown>[] = [
        { dataset: `${baseline} (baseline)`, ...roundGrowth(base) },
      ];
      const baseHeld = (baseBefore.held + after.held) / 2;
      for (const [id, { growth: g, held }] of runs) {
        const scale = values.scale === "tiles" ? tileScale(held, baseHeld) : 1;
        const { excess, flagged } = judgeGrowth(g, { growth: base, scale });
        Object.assign(report[id] as object, { excess, scale, flagged });
        table.push({ dataset: id, ...roundGrowth(g) });
        table.push({
          dataset: `  minus baseline x ${round(scale, 2)}`,
          ...roundGrowth(excess),
          flagged: flagged.join(" "),
        });
      }
      console.log("growth per cycle");
      console.table(table);
      console.log(
        `baseline drift: ${JSON.stringify(roundGrowth(baseBefore.growth))} before, ${JSON.stringify(roundGrowth(baseAfter))} after`,
      );
    }
    for (const [id, r] of runs) {
      const entry = report[id] as { flagged?: string[] };
      if (!baseline) {
        Object.assign(entry, judgeGrowth(r.growth));
      }
      const verdict = judgeLeak({
        unsettledCycles: r.unsettledCycles,
        baselineSettled,
        flagged: entry.flagged ?? [],
        problems: r.problems,
      });
      Object.assign(entry, verdict);
      verdicts.push(verdict);
      console.log(
        id,
        verdict.verdict,
        verdict.reasons.length ? verdict.reasons.join("; ") : "",
      );
    }
    await opened.close();
  } finally {
    await browser.close();
  }
  if (values.out) {
    writeFileSync(values.out, JSON.stringify(report, null, 1));
  }
  return exitCode(verdicts);
}
