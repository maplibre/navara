// Generate the traces a Rust model-based test replays, from a Quint model:
// runs `quint run --mbt --out-itf` for each instance and writes one compact
// JSONL file per instance, `<out-dir>/<model stem>.<instance>.jsonl`.
//
// The first line is a header: the model's SHA-256 and the settings used. Each
// further line is one trace, an array of steps `[action, picks, vars]`: the
// action taken, its nondeterministic picks (`None` picks left out), and the
// listed state variables whose value changed in that step (all of them in
// the first step). Empty trailing parts are left out, and a step with
// neither is the action name alone. Values are plain
// JSON: integers, sorted arrays for sets, arrays for tuples, `[key, value]`
// arrays for maps, the tag for a variant without a value, `{tag: value}`
// otherwise.
//
// Usage: node scripts/quint-traces.mjs <model.qnt> --main <instance>[,<instance>]
//          --vars <var>[,<var>] [--seed 7] [--traces 300] [--steps 30] [--out-dir <dir>]
// Exit: 0 written, 1 the model violates an invariant (nothing written),
//       2 usage error or a run or output that yields no traces.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const QUINT_VERSION = "0.34.0";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE =
  "Usage: node scripts/quint-traces.mjs <model.qnt> --main <instance>[,<instance>] " +
  "--vars <var>[,<var>] [--seed 7] [--traces 300] [--steps 30] [--out-dir <dir>]";

export class UsageError extends Error {}
/** The run or its output does not yield the traces asked for. */
export class ToolError extends Error {}
/** The model violates an invariant. */
export class ViolationError extends Error {}

function list(value, name) {
  const items = (value ?? "").split(",").filter((s) => s !== "");
  if (items.length === 0) throw new UsageError(`--${name} is required`);
  return items;
}

function positiveInt(value, name) {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new UsageError(`--${name} must be a positive integer (got ${value})`);
  }
  return Number(value);
}

export function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        main: { type: "string" },
        vars: { type: "string" },
        seed: { type: "string", default: "7" },
        traces: { type: "string", default: "300" },
        steps: { type: "string", default: "30" },
        "out-dir": { type: "string" },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) throw new UsageError("expected exactly one model file");
  const model = resolve(positionals[0]);
  return {
    model,
    mains: list(values.main, "main"),
    vars: list(values.vars, "vars"),
    seed: values.seed,
    traces: positiveInt(values.traces, "traces"),
    steps: positiveInt(values.steps, "steps"),
    outDir: resolve(values["out-dir"] ?? dirname(model)),
  };
}

/** An ITF value as plain JSON (see the file comment). */
export function fromItf(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(fromItf);
  if ("#bigint" in value) {
    const n = Number(value["#bigint"]);
    if (!Number.isSafeInteger(n)) throw new ToolError(`integer out of range: ${value["#bigint"]}`);
    return n;
  }
  if ("#set" in value) return value["#set"].map(fromItf).sort(compareJson);
  if ("#tup" in value) return value["#tup"].map(fromItf);
  if ("#map" in value) return value["#map"].map(([k, v]) => [fromItf(k), fromItf(v)]);
  if ("#unserializable" in value) throw new ToolError(`unserializable value: ${value["#unserializable"]}`);
  if ("tag" in value && "value" in value && Object.keys(value).length === 2) {
    const inner = fromItf(value.value);
    return Array.isArray(inner) && inner.length === 0 ? value.tag : { [value.tag]: inner };
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromItf(v)]));
}

function compareJson(a, b) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The state key of `name`: an instance's variables carry its module path. */
function stateKey(keys, name) {
  const matches = keys.filter((k) => k === name || k.endsWith(`::${name}`));
  if (matches.length !== 1) {
    throw new ToolError(`state variable ${name}: ${matches.length} matches in ${keys.join(", ")}`);
  }
  return matches[0];
}

/** One ITF trace (parsed JSON) as an array of compact steps. */
export function compactTrace(itf, vars) {
  const states = itf.states ?? [];
  if (states.length === 0) throw new ToolError("a trace has no states");
  const keys = vars.map((v) => stateKey(Object.keys(states[0]), v));
  const previous = new Map();
  return states.map((state, i) => {
    const action = state["mbt::actionTaken"];
    if (typeof action !== "string" || action === "") {
      throw new ToolError(`state ${i} has no action name: run quint with --mbt`);
    }
    const picks = {};
    for (const [name, pick] of Object.entries(state["mbt::nondetPicks"] ?? {})) {
      if (pick.tag === "Some") picks[name] = fromItf(pick.value);
    }
    const changed = {};
    vars.forEach((name, j) => {
      const value = fromItf(state[keys[j]]);
      const text = JSON.stringify(value);
      if (previous.get(name) !== text) changed[name] = value;
      previous.set(name, text);
    });
    if (Object.keys(changed).length > 0) return [action, picks, changed];
    return Object.keys(picks).length > 0 ? [action, picks] : action;
  });
}

/** The `<name> was observed in <n> trace(s)` lines of `quint run`. */
export function parseObservations(stdout) {
  const observations = {};
  for (const [, name, count] of stdout.matchAll(/^(\S+) was observed in (\d+) trace\(s\)/gm)) {
    observations[name] = Number(count);
  }
  return observations;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The ITF files `quint run` wrote, in trace order. */
function readItfDir(dir) {
  const seq = (f) => Number(/_(\d+)\.itf\.json$/.exec(f)[1]);
  return readdirSync(dir)
    .filter((f) => /_\d+\.itf\.json$/.test(f))
    .sort((a, b) => seq(a) - seq(b))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
}

/** Runs the pinned Quint CLI; returns its exit status and output. */
export function runQuint(args) {
  const result = spawnSync("npx", ["-y", `@informalsystems/quint@${QUINT_VERSION}`, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (result.error) throw new ToolError(`cannot run quint: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Generates and writes the trace file of each instance. `run` runs Quint
 * with the given arguments (tests pass a fake). Returns the written paths.
 */
export function generate(options, run = runQuint) {
  const modelBytes = readFileSync(options.model);
  const written = [];
  for (const main of options.mains) {
    const dir = mkdtempSync(join(tmpdir(), "quint-traces-"));
    try {
      const { status, stdout, stderr } = run([
        "run",
        options.model,
        `--main=${main}`,
        `--seed=${options.seed}`,
        `--max-samples=${options.traces}`,
        `--n-traces=${options.traces}`,
        `--max-steps=${options.steps}`,
        "--mbt",
        `--out-itf=${join(dir, "trace_{seq}.itf.json")}`,
      ]);
      if (status === 1) throw new ViolationError(`${main}: the model violates an invariant\n${stdout}${stderr}`);
      if (status !== 0) throw new ToolError(`${main}: quint exited with ${status}\n${stdout}${stderr}`);
      const traces = readItfDir(dir);
      if (traces.length !== options.traces) {
        throw new ToolError(`${main}: quint wrote ${traces.length} traces, expected ${options.traces}`);
      }
      const header = {
        model: relative(REPO_ROOT, options.model),
        sha256: sha256(modelBytes),
        quint: QUINT_VERSION,
        main,
        seed: options.seed,
        traces: options.traces,
        steps: options.steps,
        vars: options.vars,
        observations: parseObservations(stdout),
      };
      const lines = [header, ...traces.map((t) => compactTrace(t, options.vars))];
      const stem = basename(options.model, extname(options.model));
      const path = join(options.outDir, `${stem}.${main}.jsonl`);
      writeFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
      written.push({ path, observations: header.observations });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return written;
}

export function main(argv) {
  try {
    for (const { path, observations } of generate(parseCli(argv))) {
      const counts = Object.entries(observations).map(([k, n]) => `${k}=${n}`);
      const shown = relative(process.cwd(), path);
      console.log(`${shown.startsWith("..") ? path : shown} (observations: ${counts.join(" ") || "none"})`);
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`quint-traces: ${error.message}\n${USAGE}`);
      return 2;
    }
    if (error instanceof ViolationError) {
      console.error(`quint-traces: ${error.message}`);
      return 1;
    }
    console.error(`quint-traces: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
