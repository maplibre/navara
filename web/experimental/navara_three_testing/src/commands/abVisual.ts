import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Browser } from "playwright";

import { launchBrowser, openPage } from "../node/browser.js";
import type { PickPoint } from "../node/harness.js";
import {
  blindSheet,
  loadRgb,
  writePng,
  type BlindKey,
} from "../node/images.js";
import { compareImages } from "../node/metrics.js";
import {
  captureAveraged,
  pickGrid,
  settleAtPose,
  viewEnv,
} from "../node/page.js";

import {
  browserOptions,
  captureTag,
  intOption,
  measuredExit,
  parse,
  parseVariants,
  readCases,
  required,
  runNotCounted,
  type Case,
  type Variant,
} from "./common.js";

export const usage =
  "ab-visual --cases cases.json --variants a=5173,b=5174 --out dir [--repeats 2] [--only names] [--cache dir] [--offline]";

export const help = `Visual A/B of two or more builds or option sets. Every case is captured
--repeats times on every variant, each from a fresh page load. The pairs of
one variant with itself (A/A, B/B) are the noise floor; one outlier capture
(a basemap tile that arrived late) shows up as a self pair far above the
others, so both sides are measured, not only the first. Each capture waits for the page's own
setup to go idle, sets the pose, nudges the camera every second until the
view stays idle (streaming stalls at a static camera), then averages
screenshots while rendering continuously (cancels TAA jitter). Cloud drift
is frozen from the effect's first frame.

Options:
  --cases <file>      JSON array of cases (required):
                        [{ "name": "tokyo", "path": "/examples/terrain-mvt.html",
                           "pose"?: { "lng", "lat", "height", "heading",
                                      "pitch", "roll"? },
                           "freeze"?: true, "minMs"?: 6000, "shots"?: 8 }]
                      path is appended to each variant's origin. Without a
                      pose, the page's own camera is used once it is idle.
  --variants <list>   name=port (http://localhost:<port>) or name=origin,
                      comma-separated, distinct names of [A-Za-z0-9_.-]
                      (required, at least two)
  --out <dir>         output directory (required)
  --repeats <n>       captures per variant, at least 2 (default 2)
  --only <names>      comma-separated case names (a name the file lacks
                      is a usage error)
  --cache <dir>       external requests are recorded here and replayed, so
                      every variant sees the same bytes; default
                      .navara-testing/netcache
  --offline           answer cache misses with 404 instead of fetching

Verdict per case and variant against the first one: "not run" when a
capture of either variant never went idle or its page logged an error or a
failed request (status >= 400, or no response; a cache miss under
--offline is one); otherwise "differs" when every repeat differs by more
than the floor, "within floor" when none does, "inconsistent" when the
repeats disagree, and "unstable captures" when one variant's self pair is
over 10x another's (an outlier capture inflated the floor): retake with
--repeats 3 before reading anything else. Exits 0 whatever the verdicts
when one of them ran, 2 when every one is "not run".

Output, per case and pair (self pairs, then repeat i of the first variant
against repeat i of each other): <case>__<a>-vs-<b> blind sheet (the two crops labeled X and Y in
random order) and heatmap; <case>__<tag>.png captures, the tag being the
variant's name for the first repeat and <name>~2, <name>~3 for the others; report.json (SSIM,
PSNR, p99 and over-8 pixel difference, grid-pick distances, memory per
capture); blind-key.json, which reveals X and Y after judging.`;

/**
 * Captures every case `--repeats` times on every variant; the self pairs are
 * the noise floor. Compares images (SSIM/PSNR/p99) and grid picks, writes
 * blind X/Y sheets, heatmaps, report.json and blind-key.json, and prints a
 * verdict per case and variant.
 */
export async function run(argv: string[]) {
  const { values } = parse(argv, {
    cases: { type: "string" },
    variants: { type: "string" },
    out: { type: "string" },
    only: { type: "string" },
    cache: { type: "string", default: ".navara-testing/netcache" },
    offline: { type: "boolean", default: false },
    repeats: { type: "string", default: "2" },
  });
  const cases = readCases(required(values.cases, "cases"), values.only);
  const variants = parseVariants(required(values.variants, "variants"));
  if (variants.length < 2) {
    throw new Error(
      `--variants needs at least two variants to compare, not ${variants.length}`,
    );
  }
  const out = required(values.out, "out");
  const repeats = intOption(values.repeats, "repeats", 2);
  const tag = captureTag;
  mkdirSync(out, { recursive: true });
  const browser = await launchBrowser({
    ...browserOptions(values),
    uncappedFrameRate: true,
  });
  const netCache = {
    dir: values.cache,
    mode: values.offline ? ("replay" as const) : ("record" as const),
  };
  const report: Record<string, unknown>[] = [];
  const key: Record<string, BlindKey & { a: string; b: string }> = {};
  let counted = 0;
  try {
    for (const c of cases) {
      const caps: Record<string, Capture> = {};
      // Alternate variants within each round so drift over time (thermal,
      // a server warming up) hits every variant alike.
      for (let r = 0; r < repeats; r++) {
        for (const v of variants) {
          const t = tag(v.name, r);
          caps[t] = await capture(browser, c, v, t, out, netCache);
          const e = caps[t];
          console.log(
            c.name,
            t,
            JSON.stringify({
              settled: e.settledMs,
              idle: e.idle,
              reversed: e.env.reversed,
              errors: e.errors.length,
              failedRequests: e.failedRequests.length,
            }),
          );
        }
      }
      const ref = variants[0].name;
      // [capture a, capture b, kind, variant of b]
      const pairs: [string, string, "self" | "cross", string][] = [];
      for (const v of variants) {
        for (let r = 1; r < repeats; r++) {
          pairs.push([tag(v.name, 0), tag(v.name, r), "self", v.name]);
        }
      }
      for (const v of variants.slice(1)) {
        for (let r = 0; r < repeats; r++) {
          pairs.push([tag(ref, r), tag(v.name, r), "cross", v.name]);
        }
      }
      const rows: (PairScore & { kind: string; variant: string })[] = [];
      for (const [a, b, kind, variant] of pairs) {
        const A = await loadRgb(caps[a].file);
        const B = await loadRgb(caps[b].file);
        const m = compareImages(A, B);
        const stem = path.join(out, `${c.name}__${a}-vs-${b}`);
        key[`${c.name}__${a}-vs-${b}`] = {
          ...(await blindSheet(
            caps[a].file,
            caps[b].file,
            m.diff,
            A.width,
            A.height,
            stem,
          )),
          a,
          b,
        };
        const row = {
          case: c.name,
          pair: `${a} vs ${b}`,
          kind,
          variant,
          a,
          b,
          ssim: +m.ssim.toFixed(4),
          psnr: +m.psnr.toFixed(1),
          p99: m.p99,
          over8pct: +(100 * m.over8).toFixed(3),
          ...pickDiff(caps[a].picks, caps[b].picks),
        };
        rows.push(row);
        report.push(row);
      }
      for (const v of variants.slice(1)) {
        const of = (kind: string, names: string[]) =>
          rows.filter((r) => r.kind === kind && names.includes(r.variant));
        const notCounted = [ref, v.name].flatMap((name) =>
          Array.from({ length: repeats }, (_, r) =>
            runNotCounted(tag(name, r), caps[tag(name, r)]),
          ).flat(),
        );
        const judged = judgeAgainstFloor(
          of("self", [ref, v.name]),
          of("cross", [v.name]),
          notCounted,
        );
        if (!judged.verdict.startsWith("not run")) counted++;
        report.push({
          case: c.name,
          compare: `${ref} vs ${v.name}`,
          ...judged,
        });
      }
      const memory = Object.fromEntries(
        Object.entries(caps).map(([k, cap]) => [
          k,
          {
            fixedGpuMB: +(
              (cap.env.memory?.fixedGpuBytes ?? 0) / 1048576
            ).toFixed(1),
            gpuEstMB: +((cap.env.memory?.gpuBytesEst ?? 0) / 1048576).toFixed(
              1,
            ),
            textures: cap.env.info.textures,
            programs: cap.env.info.programs,
            errors: cap.errors,
            failedRequests: cap.failedRequests,
          },
        ]),
      );
      report.push({ case: c.name, memory });
      writeFileSync(
        path.join(out, "report.json"),
        JSON.stringify(report, null, 1),
      );
      writeFileSync(
        path.join(out, "blind-key.json"),
        JSON.stringify(key, null, 1),
      );
    }
  } finally {
    await browser.close();
  }
  console.table(report.filter((r) => r.pair));
  console.table(report.filter((r) => r.compare));
  for (const r of report.filter((r) => r.memory)) {
    console.log(r.case, JSON.stringify(r.memory));
  }
  return measuredExit(counted);
}

type Capture = {
  file: string;
  settledMs: number;
  /** Whether the view stayed idle before the capture. */
  idle: boolean;
  env: Awaited<ReturnType<typeof viewEnv>>;
  picks: PickPoint[];
  errors: string[];
  failedRequests: string[];
};

async function capture(
  browser: Browser,
  c: Case,
  v: Variant,
  tag: string,
  out: string,
  netCache: { dir: string; mode: "record" | "replay" },
): Promise<Capture> {
  const opened = await openPage(browser, v.origin + c.path, {
    netCache,
    bench: { freezeClouds: true },
  });
  try {
    const { page } = opened;
    const { settledMs, idle } = await settleAtPose(page, {
      pose: c.pose,
      freeze: c.freeze,
      minMs: c.minMs ?? 6000,
    });
    const env = await viewEnv(page);
    const picks = await pickGrid(page, { cols: 6, rows: 4 });
    const img = await captureAveraged(page, { shots: c.shots ?? 8 });
    const file = path.join(out, `${c.name}__${tag}.png`);
    await writePng(img, file);
    return {
      file,
      settledMs,
      idle,
      env,
      picks,
      errors: opened.errors,
      failedRequests: opened.failedRequests,
    };
  } finally {
    await opened.close();
  }
}

const dist = (a?: number[] | null, b?: number[] | null) =>
  a && b
    ? Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
    : a || b
      ? Infinity
      : 0;

/** Max distance between matching grid picks, and picks hit on only one side. */
export function pickDiff(P: PickPoint[], Q: PickPoint[]) {
  const t: number[] = [];
  const d: number[] = [];
  let terrainNullMismatch = 0;
  let depthNullMismatch = 0;
  for (let i = 0; i < P.length; i++) {
    const a = dist(P[i].terrain, Q[i].terrain);
    const b = dist(P[i].depth, Q[i].depth);
    if (a === Infinity) terrainNullMismatch++;
    else t.push(a);
    if (b === Infinity) depthNullMismatch++;
    else d.push(b);
  }
  const max = (xs: number[]) => (xs.length ? +Math.max(...xs).toFixed(3) : 0);
  return {
    terrainMaxM: max(t),
    terrainNullMismatch,
    depthMaxM: max(d),
    depthNullMismatch,
  };
}

type PairScore = { a: string; b: string; ssim: number; over8pct: number };

/**
 * Compares the cross pairs of two variants with the floor their self pairs
 * set. A self pair over 10x another (and above 0.05 % of pixels) means one
 * capture was an outlier, which would raise the floor or fake a difference.
 * With `notCounted` (why a capture does not count), the verdict is
 * "not run" and the scores are only reported.
 */
export function judgeAgainstFloor(
  self: PairScore[],
  cross: PairScore[],
  notCounted: readonly string[] = [],
) {
  const selfOver = self.map((p) => p.over8pct);
  const floorOver8pct = Math.max(...selfOver);
  const floorSsim = Math.min(...self.map((p) => p.ssim));
  const crossOver = cross.map((p) => p.over8pct);
  const minSelf = Math.min(...selfOver);
  let verdict: string;
  if (notCounted.length) {
    verdict = `not run: ${notCounted.join("; ")}`;
  } else if (
    floorOver8pct > 0.05 &&
    floorOver8pct > 10 * Math.max(minSelf, 0.005)
  ) {
    const odd = self.find((p) => p.over8pct === floorOver8pct);
    verdict = `unstable captures (${odd?.a} vs ${odd?.b}): retake with --repeats 3`;
  } else if (
    cross.every((p) => p.over8pct > floorOver8pct && p.ssim < floorSsim)
  ) {
    verdict = "differs";
  } else if (
    cross.every((p) => p.over8pct <= floorOver8pct || p.ssim >= floorSsim)
  ) {
    verdict = "within floor";
  } else {
    verdict = "inconsistent: retake with --repeats 3";
  }
  return {
    floorOver8pct,
    floorSsim,
    crossOver8pct: crossOver,
    verdict,
  };
}
