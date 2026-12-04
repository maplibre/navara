import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";

import type { LaunchBrowserOptions } from "../node/browser.js";
import type { Pose } from "../node/harness.js";

/** One entry of a cases file. */
export type Case = {
  name: string;
  /** Path (and query) on each variant's origin. */
  path: string;
  pose?: Pose;
  /** Freeze cloud drift again after setting the pose. */
  freeze?: boolean;
  minMs?: number;
  shots?: number;
};

export type Variant = { name: string; origin: string };

const BROWSER_OPTIONS = {
  channel: { type: "string" },
  "executable-path": { type: "string" },
  headed: { type: "boolean", default: false },
} as const;

export function parse<O extends NonNullable<ParseArgsConfig["options"]>>(
  argv: string[],
  options: O,
) {
  return parseArgs({
    args: argv,
    options: { ...BROWSER_OPTIONS, ...options },
    allowPositionals: true,
  });
}

export function browserOptions(values: {
  channel?: string;
  "executable-path"?: string;
  headed?: boolean;
}): LaunchBrowserOptions {
  return {
    channel: values.channel,
    executablePath: values["executable-path"],
    headless: !values.headed,
  };
}

/** Throws (exit 2) when a required option is missing. */
export function required<T>(value: T | undefined, flag: string): T {
  if (value === undefined) throw new Error(`missing --${flag}`);
  return value;
}

/**
 * `a=5173,b=http://host:5174`: a bare port means `http://localhost:<port>`.
 * Names are distinct and made of letters, digits, `_`, `.` and `-`, so a
 * capture tag (`captureTag`) never collides with another variant's.
 */
export function parseVariants(spec: string): Variant[] {
  const variants = spec.split(",").map((kv) => {
    const at = kv.indexOf("=");
    if (at < 1) throw new Error(`variant "${kv}" is not name=port|origin`);
    const name = kv.slice(0, at);
    if (!/^[\w.-]+$/.test(name)) {
      throw new Error(`variant name "${name}" may use only [A-Za-z0-9_.-]`);
    }
    const target = kv.slice(at + 1);
    const origin = /^\d+$/.test(target) ? `http://localhost:${target}` : target;
    return { name, origin: origin.replace(/\/$/, "") };
  });
  const seen = new Set<string>();
  for (const v of variants) {
    if (seen.has(v.name)) throw new Error(`variant "${v.name}" is repeated`);
    seen.add(v.name);
  }
  return variants;
}

/**
 * The tag of repeat `r` (0-based) of a variant: its name, then `name~2`,
 * `name~3`; `~` is not allowed in a variant name, so tags are unique.
 */
export const captureTag = (variant: string, r: number) =>
  r === 0 ? variant : `${variant}~${r + 1}`;

/** An integer option of at least `min`; anything else is a usage error. */
export function intOption(value: string, flag: string, min = 1): number {
  const n = Number(value);
  if (!/^-?\d+$/.test(value.trim()) || !Number.isSafeInteger(n) || n < min) {
    throw new Error(`--${flag} must be an integer >= ${min}, not "${value}"`);
  }
  return n;
}

export const readJson = <T>(file: string): T =>
  JSON.parse(readFileSync(file, "utf8")) as T;

/**
 * The cases of `file`, or those named in `only`; throws when none is left or
 * a name in `only` is not in the file, so a mistyped name cannot drop a case
 * silently.
 */
export function readCases(file: string, only?: string): Case[] {
  const all = readJson<Case[]>(file);
  if (!all.length) throw new Error(`no cases in ${file}`);
  if (only === undefined) return all;
  const names = only.split(",");
  const unknown = names.filter((n) => !all.some((c) => c.name === n));
  if (unknown.length) {
    throw new Error(
      `${unknown.map((n) => `"${n}"`).join(", ")} not in ${file}: ${all.map((c) => c.name).join(", ")}`,
    );
  }
  return all.filter((c) => names.includes(c.name));
}

/**
 * Throws (exit 2) naming the ids that are not among the page's `datasets`,
 * so a mistyped id cannot load nothing and pass. A page that lists no
 * datasets throws too: none of its ids can be checked.
 */
export function checkDatasetIds(
  ids: readonly string[],
  datasets: readonly string[] | undefined,
): void {
  if (!datasets?.length) {
    throw new Error("the page lists no datasets (state().page.datasets)");
  }
  const unknown = ids.filter((id) => !datasets.includes(id));
  if (unknown.length) {
    throw new Error(
      `${unknown.map((id) => `"${id}"`).join(", ")} not in the page's datasets: ${datasets.join(", ")}`,
    );
  }
}

/** `<cols>x<rows>` with positive integers, or `0` where `allowZero`. */
export function parseGrid(
  spec: string,
  flag: string,
  allowZero = false,
): [number, number] {
  if (allowZero && spec === "0") return [0, 0];
  const m = /^([1-9]\d*)x([1-9]\d*)$/.exec(spec);
  if (!m) throw new Error(`--${flag} must be <cols>x<rows>, not "${spec}"`);
  return [Number(m[1]), Number(m[2])];
}

/**
 * Exit codes of every command: findings 1; usage and tool errors, and a run
 * where nothing could be judged, 2.
 */
export const EXIT = { pass: 0, findings: 1, notRun: 2 } as const;

/**
 * A row's verdict: "fail" with any finding, else "not run" with any reason
 * the row could not be judged (a page that never went idle, no pick), else
 * "pass".
 */
export type Verdict = {
  verdict: "pass" | "fail" | "not run";
  reasons: string[];
};

export function judge(
  findings: (string | false | undefined)[],
  notRun: (string | false | undefined)[] = [],
): Verdict {
  const f = findings.filter((x): x is string => !!x);
  if (f.length) return { verdict: "fail", reasons: f };
  const n = notRun.filter((x): x is string => !!x);
  if (n.length) return { verdict: "not run", reasons: n };
  return { verdict: "pass", reasons: [] };
}

/** 1 when a row failed, else 2 when a row did not run or there is none, else 0. */
export function exitCode(rows: readonly Verdict[]): number {
  if (rows.some((r) => r.verdict === "fail")) return EXIT.findings;
  if (!rows.length || rows.some((r) => r.verdict === "not run")) {
    return EXIT.notRun;
  }
  return EXIT.pass;
}

/**
 * Why one page run of a measuring command does not count: the view never
 * went idle, or the page logged errors or failed requests (a tile that never
 * arrived makes a capture or a timing look different). `[]` when it counts.
 */
export function runNotCounted(
  label: string,
  run: {
    idle: boolean;
    errors: readonly string[];
    failedRequests: readonly string[];
  },
): string[] {
  return [...(run.idle ? [] : ["did not settle"]), ...pageProblems(run)].map(
    (r) => `${label} ${r}`,
  );
}

/** A measuring command's exit code: 0 when any run counted, else 2. */
export const measuredExit = (counted: number) =>
  counted > 0 ? EXIT.pass : EXIT.notRun;

/**
 * The errors and failed requests a page logged, as findings: navara-page-testing
 * counts both in the verdict, so any one fails. `[]` when there are none.
 */
export function pageProblems(page: {
  errors: readonly string[];
  failedRequests: readonly string[];
}): string[] {
  const out: string[] = [];
  const one = (n: number, what: string, first: string) =>
    `${n} ${what}${n > 1 ? "s" : ""} (first: ${first})`;
  if (page.failedRequests.length) {
    out.push(
      one(page.failedRequests.length, "failed request", page.failedRequests[0]),
    );
  }
  if (page.errors.length) {
    out.push(one(page.errors.length, "page error", page.errors[0]));
  }
  return out;
}

/**
 * The errors and failed requests a page added since `mark()`, so a run over
 * many datasets on one page charges each to the dataset that caused it.
 */
export function problemsSince(page: {
  errors: readonly string[];
  failedRequests: readonly string[];
}) {
  const at = { errors: page.errors.length, failed: page.failedRequests.length };
  return () =>
    pageProblems({
      errors: page.errors.slice(at.errors),
      failedRequests: page.failedRequests.slice(at.failed),
    });
}

export const round = (x: number | undefined, digits = 2) =>
  x === undefined || !Number.isFinite(x) ? x : +x.toFixed(digits);

/** Drops undefined fields, which `console.table` would print as "undefined". */
export const defined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
