#!/usr/bin/env node
// Runs the eval cases of skills with `claude plugin eval`: the same realistic
// task, repeated, with the skills as they are now and, with --old, as they
// were at a revision, each graded from its transcript. It costs model tokens,
// so it runs on demand only, never in lint or `pnpm test`.
//
//   node scripts/skill-eval.mjs [--old <rev>] [--runs <n>] [--model <model>]
//     [--max-cost-usd <usd>] [--allow-tools <tools>] [--case <glob>]
//     [--threshold <0..1>] [--out <dir>] <skill>...
//
// A case is `skills/evals/<name>/case.yaml` in the format of `claude plugin
// eval` (Claude Code's own runner; `claude plugin eval --help`), written as
// JSON, which YAML reads too, so the tests here parse it without a YAML
// library. Its `tags` name the skills it exercises, and a case runs when it
// names one of the given skills. Every case runs against one plugin per arm
// holding all of skills/, so the router chooses among the real neighbors; the
// skills are named `navara:<skill>` there. The arm's AGENTS.md is appended to
// the system prompt, standing in for the project instructions a session in
// the repository loads, and the repository's scripts/ sit at the plugin root
// for scaffold scripts to copy into their fixture.
//
// --old <rev>    also run the cases with the named skills and AGENTS.md as of
//                <rev> (a skill missing there is missing from that arm)
// --runs         runs per case and arm (default: the case's `runs`, else 3)
// --model        the model for the runs (default: Claude Code's default);
//                the model each run used is read from its transcript
// --max-cost-usd ceiling per arm (default 5); reaching it stops the arm
// --allow-tools  tools gated by `claude plugin eval` (Bash, Write, Edit,
//                WebFetch) that the cases may use, comma-separated
// --case         only cases whose name matches the glob
// --threshold    a case of the new arm below this score fails (default 1)
// --out          where the plugins, results and transcripts go: a missing or
//                empty directory, so nothing an earlier run left is scored or
//                run again (default: a new directory under the system temp
//                directory)
//
// Transcripts are kept as <out>/<arm>/traces/<case>/<run>.jsonl, and the run
// result as <out>/<arm>/result.json.
//
// Exit 0 when every case of the new arm reaches the threshold and none scores
// below the old arm; 1 otherwise, printing `skill-eval <case> <why>`; 2 on a
// usage error, a case that does not load or validate, a missing `claude`, an
// arm stopped by the cost ceiling or a tool error, or when no case of the new
// arm has a numeric score. A case without one is printed as not run.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { requireTool, systemTool, ToolsError } from "./tools.mjs";

const USAGE =
  "usage: skill-eval.mjs [--old <rev>] [--runs <n>] [--model <model>] [--max-cost-usd <usd>] [--allow-tools <tools>] [--case <glob>] [--threshold <0..1>] [--out <dir>] <skill>...";
const PLUGIN = "navara";
const EVALS = "skills/evals";

export class UsageError extends Error {}

/** Skill directories (with a SKILL.md) under skills/. */
export function skillNames(root) {
  return readdirSync(join(root, "skills")).filter((d) => existsSync(join(root, "skills", d, "SKILL.md")));
}

/** Every case under skills/evals/: `{name, dir, data}`, or `{name, dir, error}`. */
export function loadCases(root) {
  const dir = join(root, EVALS);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "case.yaml");
    if (!existsSync(file)) continue;
    try {
      out.push({ name, dir: join(dir, name), data: JSON.parse(readFileSync(file, "utf8")) });
    } catch (e) {
      out.push({ name, dir: join(dir, name), error: `${EVALS}/${name}/case.yaml is not JSON: ${e.message}` });
    }
  }
  return out;
}

/** What `claude plugin eval` cannot check about a case: the skills it names. */
export function caseProblems(c, skills) {
  if (c.error) return [c.error];
  const where = `${EVALS}/${c.name}/case.yaml`;
  const d = c.data;
  const problems = [];
  if (d.name !== c.name) problems.push(`${where}: name "${d.name}" differs from its directory`);
  if (!d.execution?.prompt?.trim()) problems.push(`${where}: execution.prompt is empty`);
  if (!Array.isArray(d.tags) || d.tags.length === 0)
    problems.push(`${where}: tags name no skill, so no run selects it`);
  for (const tag of d.tags ?? [])
    if (!skills.includes(tag)) problems.push(`${where}: tag "${tag}" is not a skill under skills/`);
  if (!Array.isArray(d.graders) || d.graders.length === 0) problems.push(`${where}: has no grader`);
  for (const g of d.graders ?? []) {
    for (const key of ["pattern", "input_match"]) {
      if (g[key] === undefined) continue;
      try {
        new RegExp(g[key]);
      } catch (e) {
        problems.push(`${where}: grader "${g.name}" ${key} is not a regular expression: ${e.message}`);
      }
    }
    // `claude plugin eval` counts a tool_used grader's calls within min..max,
    // with min 1 by default, so a bare `max: 0` can never pass.
    if (g.type === "tool_used" && (g.min ?? 1) > (g.max ?? Number.POSITIVE_INFINITY))
      problems.push(`${where}: grader "${g.name}" can never pass: min ${g.min ?? "1 (the default)"} exceeds max ${g.max}; give "min": 0 for a tool that must not be called`);
    // The grader matches the call's JSON input, so the whole `"skill":"<name>"`
    // pins one skill; a skill under skills/ is `navara:<skill>` in the plugin.
    if (g.type === "tool_used" && g.tool === "Skill") {
      const match = g.input_match ?? "";
      const name = /^"skill":"([\w:-]+)"$/.exec(match)?.[1];
      const own = name?.startsWith(`${PLUGIN}:`) ? name.slice(PLUGIN.length + 1) : null;
      if (!name || (own !== null && !skills.includes(own)) || (own === null && skills.includes(name)))
        problems.push(
          `${where}: grader "${g.name}" must match one skill as \`"skill":"${PLUGIN}:<skill>"\` for a skill under skills/, or \`"skill":"<name>"\` for another, not \`${match}\``,
        );
    }
  }
  const scaffold = d.context?.scaffold_script;
  if (scaffold && !existsSync(join(c.dir, scaffold)))
    problems.push(`${where}: scaffold_script ${scaffold} does not exist`);
  return problems;
}

const globToRegExp = (glob) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);

const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** Writes `path` (a directory or a symlink to one) as of `rev` to `dest`; false when missing there. */
function extractAtRev(root, rev, path, dest) {
  const entry = git(root, "ls-tree", rev, "--", path).trim();
  if (!entry) return false;
  const [mode] = entry.split(/\s/);
  let source = path;
  if (mode === "120000") source = normalize(join(dirname(path), git(root, "show", `${rev}:${path}`).trim()));
  const tmp = mkdtempSync(join(tmpdir(), "skill-eval-rev-"));
  try {
    const tar = execFileSync("git", ["archive", "--format=tar", rev, "--", source], { cwd: root, maxBuffer: 1 << 28 });
    execFileSync("tar", ["-x", "-C", tmp], { input: tar });
    cpSync(join(tmp, source), dest, { recursive: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return true;
}

/**
 * Writes one arm's plugin to `dest`: every skill, the repository's scripts,
 * and the cases with the arm's AGENTS.md appended to their system prompt.
 */
export function materialize(root, dest, { cases, skills = [], rev = null }) {
  mkdirSync(join(dest, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(dest, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name: PLUGIN, version: "0.0.0", description: "Navara's repository skills under evaluation" }, null, 2)}\n`,
  );
  for (const name of skillNames(root))
    cpSync(join(root, "skills", name), join(dest, "skills", name), { recursive: true, dereference: true });
  const missing = [];
  if (rev)
    for (const name of skills) {
      rmSync(join(dest, "skills", name), { recursive: true, force: true });
      if (!extractAtRev(root, rev, `skills/${name}`, join(dest, "skills", name))) missing.push(name);
    }
  mkdirSync(join(dest, "scripts"), { recursive: true });
  for (const f of readdirSync(join(root, "scripts")))
    if (f.endsWith(".mjs") && !f.endsWith(".test.mjs")) copyFileSync(join(root, "scripts", f), join(dest, "scripts", f));
  const agents = rev ? git(root, "show", `${rev}:AGENTS.md`) : readFileSync(join(root, "AGENTS.md"), "utf8");
  for (const c of cases) {
    const caseDir = join(dest, "evals", c.name);
    copyFollowingLinks(c.dir, caseDir);
    const data = structuredClone(c.data);
    data.execution.append_system_prompt ??= `Contents of AGENTS.md (project instructions, checked into the codebase):\n\n${agents}`;
    writeFileSync(join(caseDir, "case.yaml"), `${JSON.stringify(data, null, 2)}\n`);
  }
  return { missing };
}

/**
 * Copies `src` to `dest` with each symbolic link replaced by what it points
 * to: a case may share a file with another case through a link, and only the
 * selected cases are copied, so the link would dangle. (cpSync's
 * `dereference` follows only `src` itself.)
 */
function copyFollowingLinks(src, dest, seen = new Set()) {
  const real = realpathSync(src);
  if (seen.has(real)) throw new Error(`${src} links back into a directory being copied`);
  seen.add(real);
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const from = join(src, entry);
    if (!existsSync(from)) throw new Error(`${from} is a link to nothing`);
    if (statSync(from).isDirectory()) copyFollowingLinks(from, join(dest, entry), seen);
    else copyFileSync(from, join(dest, entry));
  }
  seen.delete(real);
}

/** Removes a directory `claude plugin eval --keep-temp` kept, sealed parts included. */
function removeKept(dir) {
  const open = (d) => {
    chmodSync(d, 0o700);
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (lstatSync(p).isDirectory()) open(p);
    }
  };
  open(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Copies each run's transcript into `armDir/traces` and drops the kept sandbox. */
export function collectTraces(result, armDir) {
  const models = new Set();
  for (const c of result.cases ?? [])
    for (const [arm, runs] of Object.entries(c.arms ?? {}))
      runs.forEach((run, i) => {
        if (!run.tracePath || !existsSync(run.tracePath)) return;
        const target = join(armDir, "traces", c.name, `${arm}-${i + 1}.jsonl`);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(run.tracePath, target);
        const init = readFileSync(target, "utf8")
          .split("\n")
          .find((l) => l.includes('"subtype":"init"'));
        if (init) models.add(JSON.parse(init).model);
        // The kept sandbox is <tmp>/e-<id>/out/trace.jsonl.
        const sandbox = dirname(dirname(run.tracePath));
        if (basename(dirname(run.tracePath)) === "out" && /^e-[\w-]+$/.test(basename(sandbox))) removeKept(sandbox);
        run.tracePath = target;
      });
  return [...models];
}

function runArm({ claude, plugin, armDir, values }) {
  mkdirSync(armDir, { recursive: true });
  const resultFile = join(armDir, "result.json");
  const args = [
    "plugin",
    "eval",
    plugin,
    "--trust-plugin",
    "--no-publish",
    "--scaffold",
    "--keep-temp",
    "--ablation",
    "none",
    "--threshold",
    "0",
    "--max-cost-usd",
    values["max-cost-usd"],
    "--json",
    resultFile,
    "--output-dir",
    join(armDir, "report"),
  ];
  if (values.runs) args.push("--runs", values.runs);
  if (values.model) args.push("--model", values.model);
  if (values["allow-tools"]) args.push("--allow-tools", ...values["allow-tools"].split(","));
  const r = spawnSync(claude, args, { stdio: ["ignore", "inherit", "inherit"] });
  if (r.error) throw new UsageError(`cannot run ${claude}: ${r.error.message}`);
  if (!existsSync(resultFile))
    throw new UsageError(`claude plugin eval exited ${r.status} without writing ${resultFile}`);
  return JSON.parse(readFileSync(resultFile, "utf8"));
}

const fmt = (n) => (typeof n === "number" ? n.toFixed(2) : "-");

/** Grader pass counts of a case: `name -> "passed/runs"`. */
function graderCounts(c) {
  const runs = c?.arms?.with ?? [];
  const counts = new Map();
  for (const run of runs)
    for (const g of run.graders ?? []) {
      const [p, n] = counts.get(g.name) ?? [0, 0];
      counts.set(g.name, [p + (g.passed ? 1 : 0), n + 1]);
    }
  return counts;
}

/** Compares the arms; returns `{lines, failures}`. */
export function compare({ selected, results, threshold }) {
  const lines = [];
  const failures = [];
  const byName = (arm) => new Map((results[arm]?.cases ?? []).map((c) => [c.name, c]));
  const now = byName("new");
  const old = results.old ? byName("old") : null;
  let counted = 0;
  for (const name of selected) {
    for (const [arm, map] of [["new", now], ["old", old]]) {
      if (map && !map.has(name)) failures.push({ code: 2, line: `skill-eval ${name} did not load in the ${arm} arm (see the claude output above)` });
      // A case whose runs all errored has no score: it measured nothing.
      else if (map && typeof map.get(name).aggregates?.score !== "number")
        lines.push(`skill-eval ${name} not run in the ${arm} arm (no numeric score)`);
    }
    const n = now.get(name)?.aggregates?.score;
    const o = old?.get(name)?.aggregates?.score;
    const delta = typeof n === "number" && typeof o === "number" ? ` ${n - o >= 0 ? "+" : ""}${(n - o).toFixed(2)}` : "";
    lines.push(`${name.padEnd(36)} ${old ? `old ${fmt(o)}  ` : ""}new ${fmt(n)}${delta}`);
    const gNew = graderCounts(now.get(name));
    const gOld = graderCounts(old?.get(name));
    for (const [g, [p, r]] of gNew) {
      const before = gOld.get(g);
      lines.push(`  ${g.padEnd(34)} ${before ? `old ${before[0]}/${before[1]}  ` : ""}new ${p}/${r}`);
    }
    if (typeof n !== "number") continue;
    counted += 1;
    if (n < threshold) failures.push({ code: 1, line: `skill-eval ${name} scores ${fmt(n)}, below the threshold ${threshold}` });
    if (typeof o === "number" && n < o) failures.push({ code: 1, line: `skill-eval ${name} scores ${fmt(n)}, below the old arm's ${fmt(o)}` });
  }
  if (counted === 0)
    failures.push({ code: 2, line: "skill-eval no case of the new arm has a numeric score: nothing was measured" });
  return { lines, failures };
}

/** Runs the CLI; returns the exit code. */
export function main(argv, { root, claude, log = console.log, err = console.error } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        old: { type: "string" },
        runs: { type: "string" },
        model: { type: "string" },
        "max-cost-usd": { type: "string", default: "5" },
        "allow-tools": { type: "string" },
        case: { type: "string" },
        threshold: { type: "string", default: "1" },
        out: { type: "string" },
      },
    });
  } catch (e) {
    err(`${e.message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  try {
    if (positionals.length === 0) throw new UsageError("name at least one skill");
    if (values.runs && !/^[1-9]\d*$/.test(values.runs)) throw new UsageError(`--runs must be a positive integer: ${values.runs}`);
    const threshold = Number(values.threshold);
    if (!(threshold >= 0 && threshold <= 1)) throw new UsageError(`--threshold must be within 0..1: ${values.threshold}`);
    if (!(Number(values["max-cost-usd"]) > 0)) throw new UsageError(`--max-cost-usd must be positive: ${values["max-cost-usd"]}`);
    const skills = skillNames(root);
    for (const s of positionals) if (!skills.includes(s)) throw new UsageError(`${s} is not a skill under skills/`);
    const all = loadCases(root);
    const problems = all.flatMap((c) => caseProblems(c, skills));
    if (problems.length) throw new UsageError(problems.join("\n"));
    const pattern = values.case ? globToRegExp(values.case) : null;
    const cases = all.filter((c) => c.data.tags.some((t) => positionals.includes(t)) && (!pattern || pattern.test(c.name)));
    if (cases.length === 0)
      throw new UsageError(`no case in ${EVALS}/ is tagged with ${positionals.join(", ")}${values.case ? ` and matches ${values.case}` : ""}`);
    if (values.old) {
      try {
        git(root, "rev-parse", "--verify", `${values.old}^{commit}`);
      } catch {
        throw new UsageError(`--old ${values.old} is not a commit`);
      }
    }
    if (values.out && existsSync(values.out) && (!lstatSync(values.out).isDirectory() || readdirSync(values.out).length > 0))
      throw new UsageError(`--out ${values.out} is not empty: an earlier run's result.json and cases would be scored or run again; name a new directory`);
    // Looked up without exiting, so main reports it through `err`.
    const bin = claude ?? requireTool("claude", { optional: true, root });
    if (!bin) throw new UsageError(`claude is missing: ${systemTool("claude", root).install}`);
    const out = resolve(values.out ?? mkdtempSync(join(tmpdir(), "navara-skill-eval-")));
    const arms = values.old ? ["old", "new"] : ["new"];
    const results = {};
    const models = {};
    let stopped = false;
    for (const arm of arms) {
      const armDir = join(out, arm);
      const plugin = join(armDir, "plugin");
      const { missing } = materialize(root, plugin, { cases, skills: positionals, rev: arm === "old" ? values.old : null });
      for (const s of missing) log(`skill-eval: ${s} does not exist at ${values.old}; the old arm runs without it`);
      log(`skill-eval: ${arm} arm, ${cases.length} case(s), plugin ${plugin}`);
      results[arm] = runArm({ claude: bin, plugin, armDir, values });
      models[arm] = collectTraces(results[arm], armDir);
      writeFileSync(join(armDir, "result.json"), `${JSON.stringify(results[arm], null, 2)}\n`);
      if (results[arm].partial) {
        err(`skill-eval: the ${arm} arm stopped early: ${results[arm].partialReason ?? "see the claude output above"}`);
        stopped = true;
      }
    }
    const { lines, failures } = compare({ selected: cases.map((c) => c.name), results, threshold });
    log("");
    for (const arm of arms)
      log(
        `skill-eval: ${arm}: claude ${results[arm].claudeVersion ?? "?"}, model ${models[arm].join(", ") || "?"}, cost $${(results[arm].costUsd ?? 0).toFixed(2)}`,
      );
    log(`skill-eval: transcripts and results in ${out}`);
    for (const l of lines) log(l);
    for (const f of failures) log(f.line);
    if (stopped || failures.some((f) => f.code === 2)) return 2;
    return failures.length ? 1 : 0;
  } catch (e) {
    if (!(e instanceof UsageError || e instanceof ToolsError)) throw e;
    err(`skill-eval: ${e.message}`);
    return 2;
  }
}

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2), {
      root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    });
  } catch (e) {
    console.error(`skill-eval: ${e.stack ?? e.message}`);
    process.exitCode = 2;
  }
}
