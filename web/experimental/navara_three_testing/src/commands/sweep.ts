/* eslint-disable @typescript-eslint/no-explicit-any */
import { writeFileSync } from "node:fs";

import { launchBrowser, openPage } from "../node/browser.js";
import { collectTilesetExpectations } from "../node/metadata.js";

import {
  browserOptions,
  checkDatasetIds,
  exitCode,
  intOption,
  judge,
  pageProblems,
  parse,
  parseGrid,
  problemsSince,
  required,
  type Verdict,
} from "./common.js";
import { clickGridPicks } from "./gridPicks.js";

export const usage =
  "sweep --url http://localhost:5173/examples/debug-3dtiles.html [--ids a,b] [--limit n] [--pick-grid 7x5] [--race 10] [--out out.json]";

export const help = `Dataset sweep through a probe page (exposeDebugProbe). Loads each dataset
once, records what renders and compares it with the dataset's expectation,
then races pairs of selections 30 ms apart: the camera must end framed for
the second (stale=0).

Expectations: "datasetUrls" entries may carry "expect": "renders" (at least
one feature appears) or "unsupported:<support table row>" (no feature
appears; the content is skipped without errors). They come from the docs
support table, not from what the page does. The outcome is "renders"
(features > 0), "none", or "fetch failed: ..." (from "asset").

Verdict per dataset: "fail" when its outcome differs from its expectation
(datasets without "expect" are only recorded) or the page logged an error or
a failed request (status >= 400, or no response) while it loaded; else "not
run" when settle(30000) returned false (the view never went idle); else
"pass". A race fails when the page logged an error or a failed request
during it, when its newest load's fetch failed (reported as such), or when
the camera ends framed for the older load (stale); it is "not run" when it
never settles. Exit 1 on any failure (errors or failed requests of the page's own
load included), else 2 on any "not run" or no dataset, else 0.

Pickability: for a dataset that renders, the grid of --pick-grid is clicked
(after setMaterial({ pointSize: 20 }) when the page has that action) and the
distinct features picked are counted. When none is picked, a 19x15 grid is
tried, and the dataset's data is decoded independently (as pick-oracle
does: batch tables, property tables, feature ID sets). A dataset whose data
declares features but where none can be picked is listed as a support-table
overclaim candidate (not a failure); one whose data declares none is listed
separately.

The probe's page state must give "datasets" (ids), "datasetUrls"
([{ id, url, expect? }]), "features", "asset", "picked" (JSON string of the
last clicked feature, empty when none), "loadSeq" and "framedSeq"; its
actions select(id) and settle(ms), which resolves true once the view is idle
(waitIdle).

Options:
  --url <url>         probe page (required)
  --ids <list>        comma-separated dataset ids instead of page.datasets;
                      an id the page does not list is a usage error (exit 2)
  --limit <n>         first n datasets only
  --pick-grid <c>x<r> click grid of the pickability check, default 7x5;
                      0 skips it
  --race <n>          racing pairs of two distinct datasets, default 10;
                      with fewer than two datasets a usage error (exit 2)
                      unless 0
  --out <file>        { loadProblems, rows, failed, notRun, notPickable,
                      nothingDeclared, race }`;

export type SweepRow = {
  id: string;
  expect?: string;
  features: number;
  asset: string;
};

/** A dataset's verdict from what its load did (see the command's help). */
export function judgeDataset(r: {
  settled: boolean;
  expect?: string;
  outcome: string;
  problems: string[];
}): Verdict {
  return judge(
    [
      ...r.problems,
      r.settled &&
        !meetsExpectation(r.expect, r.outcome) &&
        `outcome "${r.outcome}" differs from expect "${r.expect}"`,
    ],
    [!r.settled && "did not settle"],
  );
}

/**
 * One race (two selections 30 ms apart). It fails on a page error or failed
 * request while it ran, on a newest load whose fetch failed (reported as
 * that, not as stale: the page never settles a failed load), and on a camera
 * framed for an older load; it did not run when the view never settled.
 */
export function judgeRace(r: {
  settled: boolean;
  loadSeq: number;
  framedSeq: number;
  asset?: string;
  problems: string[];
}): Verdict {
  const fetchFailed = r.asset?.startsWith("fetch failed") ?? false;
  return judge(
    [
      ...r.problems,
      r.settled && fetchFailed && `newest load: ${r.asset}`,
      r.settled &&
        !fetchFailed &&
        r.framedSeq !== r.loadSeq &&
        `stale: framed ${r.framedSeq}, loaded ${r.loadSeq}`,
    ],
    [!r.settled && "did not settle"],
  );
}

/** What a dataset did: `renders`, `none`, or the page's fetch failure. */
export function outcomeOf(row: Pick<SweepRow, "features" | "asset">): string {
  if (row.asset?.startsWith("fetch failed")) return row.asset;
  return row.features > 0 ? "renders" : "none";
}

/** Whether an outcome meets an expectation; no expectation always does. */
export function meetsExpectation(
  expect: string | undefined,
  outcome: string,
): boolean {
  if (!expect) return true;
  if (expect === "renders") return outcome === "renders";
  if (expect.startsWith("unsupported:")) return outcome === "none";
  return false;
}

/**
 * The `count` races of a sweep over `ids`: pairs of two distinct datasets,
 * spread over every dataset. Throws (exit 2) with fewer than two datasets,
 * which leave nothing to race.
 */
export function racePairs(
  ids: readonly string[],
  count: number,
): [string, string][] {
  const n = ids.length;
  if (count > 0 && n < 2) {
    throw new Error(
      `--race needs two datasets to race, not ${n}; pass --race 0 to sweep one`,
    );
  }
  const pairs: [string, string][] = [];
  for (let i = 0; i < count; i++) {
    const first = (i * 7) % n;
    // An offset in 1..n-1, so the second is never the first.
    const second = (first + 1 + ((i * 3) % (n - 1))) % n;
    pairs.push([ids[first], ids[second]]);
  }
  return pairs;
}

/**
 * Features the dataset's data declares: batch-table and property-table rows,
 * plus each feature ID set's `featureCount`. `undefined` (counted as
 * declared) when the data cannot be read.
 */
async function declaredFeatures(url?: string): Promise<number | undefined> {
  if (!url) return undefined;
  try {
    const want = await collectTilesetExpectations(url);
    let n = want.rows.length;
    for (const g of want.gltf) {
      for (const set of g.featureIdSets) n += set.featureCount;
    }
    return n;
  } catch {
    return undefined;
  }
}

/**
 * Dataset sweep through a probe page: per dataset, outcome against the
 * support-table expectation and whether declared features can be picked;
 * then races pairs of selections 30 ms apart.
 */
export async function run(argv: string[]) {
  const { values } = parse(argv, {
    url: { type: "string" },
    ids: { type: "string" },
    limit: { type: "string" },
    "pick-grid": { type: "string", default: "7x5" },
    race: { type: "string", default: "10" },
    out: { type: "string" },
  });
  const [cols, gridRows] = parseGrid(values["pick-grid"], "pick-grid", true);
  const url = required(values.url, "url");
  const limit =
    values.limit === undefined ? undefined : intOption(values.limit, "limit");
  const races = intOption(values.race, "race", 0);
  const browser = await launchBrowser(browserOptions(values));
  const verdicts: Verdict[] = [];
  try {
    const opened = await openPage(browser, url, {
      viewport: { width: 1024, height: 768 },
      waitFor: "probe",
    });
    const { page } = opened;
    const loadProblems = pageProblems(opened);
    if (loadProblems.length) {
      verdicts.push(judge(loadProblems));
      console.log(`page load: ${loadProblems.join("; ")}`);
    }
    let logs: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") {
        logs.push(`${m.type()[0]}:${m.text().slice(0, 160)}`);
      }
    });
    page.on("pageerror", (e) => logs.push(`x:${String(e).slice(0, 160)}`));
    const meta: {
      datasets: string[];
      urls: { id: string; expect?: string }[];
    } = await page.evaluate(() => {
      const s = (globalThis as any).__navaraProbe.state().page;
      return { datasets: s.datasets ?? [], urls: s.datasetUrls ?? [] };
    });
    const expects = new Map(meta.urls.map((u) => [u.id, u.expect]));
    const urls = new Map(
      (meta.urls as { id: string; url?: string }[]).map((u) => [u.id, u.url]),
    );
    if (!meta.datasets.length) {
      throw new Error("no datasets: page.datasets is empty");
    }
    let ids: string[] = values.ids?.split(",") ?? meta.datasets;
    checkDatasetIds(ids, meta.datasets);
    if (limit !== undefined) ids = ids.slice(0, limit);
    const pairs = racePairs(ids, races);
    if (cols) {
      // Points large enough to hit on the grid.
      await page.evaluate(() =>
        (globalThis as any).__navaraProbe.actions.setMaterial?.({
          pointSize: 20,
        }),
      );
    }
    const rows: Record<string, unknown>[] = [];
    const failed: Record<string, unknown>[] = [];
    const notRun: string[] = [];
    const notPickable: string[] = [];
    const nothingDeclared: string[] = [];
    for (const id of ids) {
      logs = [];
      const problems = problemsSince(opened);
      const r = await page.evaluate(async (id) => {
        const pr = (globalThis as any).__navaraProbe;
        const t0 = performance.now();
        pr.actions.select(id);
        const settled = await pr.actions.settle(30000);
        await new Promise((r) => setTimeout(r, 1000));
        const s = pr.state();
        return {
          id,
          settled: settled === true,
          ms: Math.round(performance.now() - t0),
          features: s.page.features as number,
          asset: s.page.asset as string,
          errors: s.errors.length as number,
        };
      }, id);
      const expect = expects.get(id);
      const outcome = outcomeOf(r);
      let picked: number | undefined;
      let declared: number | undefined;
      if (r.settled && cols && r.features > 0) {
        picked = (await clickGridPicks(page, cols, gridRows)).size;
        if (picked === 0) picked = (await clickGridPicks(page, 19, 15)).size;
        if (picked === 0) {
          declared = await declaredFeatures(urls.get(id));
          if (declared === 0) nothingDeclared.push(id);
          else notPickable.push(id);
        }
      }
      const verdict = judgeDataset({
        settled: r.settled,
        expect,
        outcome,
        problems: problems(),
      });
      verdicts.push(verdict);
      const row = {
        ...r,
        expect,
        outcome,
        ...verdict,
        picked,
        declared,
        logs: [...new Set(logs)].slice(0, 3).join(" | "),
      };
      rows.push(row);
      if (verdict.verdict === "fail") {
        failed.push({ id, expect, outcome, reasons: verdict.reasons });
      }
      if (verdict.verdict === "not run") notRun.push(id);
      console.log(JSON.stringify(row));
    }
    const race: Record<string, unknown>[] = [];
    const raceVerdicts: Verdict[] = [];
    for (const [first, second] of pairs) {
      const problems = problemsSince(opened);
      const r = await page.evaluate(
        async ({ first, second }) => {
          const pr = (globalThis as any).__navaraProbe;
          pr.actions.select(first);
          await new Promise((r) => setTimeout(r, 30));
          pr.actions.select(second);
          const settled = (await pr.actions.settle(30000)) === true;
          const s = pr.state().page;
          return {
            settled,
            loadSeq: s.loadSeq as number,
            framedSeq: s.framedSeq as number,
            asset: s.asset as string | undefined,
          };
        },
        { first, second },
      );
      const entry = { first, second, ...r, problems: problems() };
      const verdict = judgeRace(entry);
      race.push({ ...entry, ...verdict });
      raceVerdicts.push(verdict);
    }
    verdicts.push(...raceVerdicts);
    const count = (v: Verdict["verdict"]) =>
      raceVerdicts.filter((r) => r.verdict === v).length;
    console.log(
      "race",
      JSON.stringify(race),
      `failed=${count("fail")} notRun=${count("not run")}`,
    );
    if (notPickable.length) {
      console.log(
        "features declared by the data but none picked (support-table overclaim candidates):",
      );
      for (const id of notPickable) console.log(`  ${id}`);
    }
    if (nothingDeclared.length) {
      console.log(
        `rendered, nothing picked, and the data declares no features: ${nothingDeclared.join(", ")}`,
      );
    }
    if (failed.length) {
      console.log("failed:");
      for (const m of failed) console.log(`  ${JSON.stringify(m)}`);
    }
    if (notRun.length) {
      console.log(`not run (never went idle): ${notRun.join(", ")}`);
    }
    if (values.out) {
      writeFileSync(
        values.out,
        JSON.stringify(
          {
            loadProblems,
            rows,
            failed,
            notRun,
            notPickable,
            nothingDeclared,
            race,
          },
          null,
          1,
        ),
      );
    }
    await opened.close();
  } finally {
    await browser.close();
  }
  return exitCode(verdicts);
}
