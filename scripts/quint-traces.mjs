// Generate the traces a Rust model-based test replays, from a Quint model:
// runs `quint run --mbt --out-itf` for each instance and writes one compact
// JSONL file per instance, `<out-dir>/<model stem>.<instance>.jsonl`.
//
// The first line is a header: the SHA-256 of the model (CRLF line ends read
// as LF) and the settings used. Each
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
// Quint is the `@informalsystems/quint` the root package.json pins, installed
// by `pnpm install`. It runs on its `typescript` backend: the default `rust`
// backend downloads an evaluator binary at run time, outside the lockfile.
// The version and the backend go into the header.
//
// Exit: 0 written, 1 the model violates an invariant, 2 usage error, Quint
//       missing or not the pinned version, or a run that fails otherwise or
//       prints no observation counts (the model's reachability probes).
//       Nothing is written unless every instance ran.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const QUINT_PACKAGE = "@informalsystems/quint";
const BACKEND = "typescript";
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

/** The model's hash, the same for a CRLF checkout. */
export function modelHash(bytes) {
  return sha256(Buffer.from(bytes.toString("utf8").replaceAll("\r\n", "\n")));
}

/** The ITF files `quint run` wrote, in trace order. */
function readItfDir(dir) {
  const seq = (f) => Number(/_(\d+)\.itf\.json$/.exec(f)[1]);
  return readdirSync(dir)
    .filter((f) => /_\d+\.itf\.json$/.test(f))
    .sort((a, b) => seq(a) - seq(b))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
}

/**
 * Runs `command` (Quint's CLI) without colour, which would break the parsing
 * of its output; returns its exit status and output.
 */
export function runQuint(args, command) {
  const result = spawnSync(command[0], [...command.slice(1), ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  if (result.error) throw new ToolError(`cannot run quint: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * The Quint installed under `root`: its version and a `run(args)` that runs
 * its CLI. Fails unless it is installed at the version `root`'s package.json
 * pins.
 */
export function installedQuint(root = REPO_ROOT) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const pinned = manifest.devDependencies?.[QUINT_PACKAGE];
  if (!pinned) throw new ToolError(`${join(root, "package.json")} does not list ${QUINT_PACKAGE}`);
  let packageJson;
  try {
    packageJson = createRequire(join(root, "package.json")).resolve(`${QUINT_PACKAGE}/package.json`);
  } catch {
    throw new ToolError(`${QUINT_PACKAGE} is not installed: run \`pnpm install\``);
  }
  const { version, bin } = JSON.parse(readFileSync(packageJson, "utf8"));
  if (version !== pinned) {
    throw new ToolError(`${QUINT_PACKAGE} ${version} is installed, package.json pins ${pinned}: run \`pnpm install\``);
  }
  const cli = join(dirname(packageJson), typeof bin === "string" ? bin : bin.quint);
  return { version, run: (args) => runQuint(args, [process.execPath, cli]) };
}

/**
 * Generates the trace file of each instance and writes them all once every
 * run succeeded. `quint` is `installedQuint()` (tests pass a fake). Returns
 * the written paths.
 */
export function generate(options, quint = installedQuint()) {
  const hash = modelHash(readFileSync(options.model));
  const files = [];
  for (const main of options.mains) {
    const dir = mkdtempSync(join(tmpdir(), "quint-traces-"));
    try {
      const { status, stdout, stderr } = quint.run([
        "run",
        options.model,
        `--backend=${BACKEND}`,
        `--main=${main}`,
        `--seed=${options.seed}`,
        `--max-samples=${options.traces}`,
        `--n-traces=${options.traces}`,
        `--max-steps=${options.steps}`,
        "--mbt",
        `--out-itf=${join(dir, "trace_{seq}.itf.json")}`,
      ]);
      const output = `${stdout}${stderr}`;
      if (status === 1 && /^\[violation\]/m.test(output)) {
        throw new ViolationError(`${main}: the model violates an invariant\n${output}`);
      }
      if (status !== 0) throw new ToolError(`${main}: quint exited with ${status}\n${output}`);
      const traces = readItfDir(dir);
      if (traces.length !== options.traces) {
        throw new ToolError(`${main}: quint wrote ${traces.length} traces, expected ${options.traces}`);
      }
      const header = {
        model: relative(REPO_ROOT, options.model),
        sha256: hash,
        quint: quint.version,
        backend: BACKEND,
        main,
        seed: options.seed,
        traces: options.traces,
        steps: options.steps,
        vars: options.vars,
        observations: parseObservations(stdout),
      };
      if (Object.keys(header.observations).length === 0) {
        throw new ToolError(`${main}: quint printed no observation counts\n${output}`);
      }
      const lines = [header, ...traces.map((t) => compactTrace(t, options.vars))];
      const stem = basename(options.model, extname(options.model));
      const path = join(options.outDir, `${stem}.${main}.jsonl`);
      const text = lines.map((l) => `${JSON.stringify(l)}\n`).join("");
      files.push({ path, text, observations: header.observations });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  mkdirSync(options.outDir, { recursive: true });
  for (const { path, text } of files) writeFileSync(path, text);
  return files.map(({ path, observations }) => ({ path, observations }));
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

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
