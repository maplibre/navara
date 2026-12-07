// node --test scripts/mutants.test.mjs
//
// The script runs on a temporary repository with fake `cargo` and `stryker`
// executables, so no mutation runs. Faults planted by hand in mutants.mjs,
// grouped by what they break, each caught here:
//
// The base and the changed files
//   an uncaught "no base" or bad --base (exit 1), the base order
//   upstream/main → origin/main → main changed, untracked files left out,
//   ignored files counted as untracked, untracked Rust files missing from
//   the --in-diff file, `git diff --no-index`'s exit 1 taken as a failure,
//   git's "fatal:" for a missing upstream/main passed through (caught by
//   "the base is the merge base with upstream/main ...");
//   --base used as given (its tip, not the merge base), caught by "--base
//   takes the merge base ...". Caught by "git config does not change what is
//   read ...": `--no-ext-diff` dropped, `--no-color` dropped (with or
//   without `color.ui=never`), the a/ b/ prefix flags and
//   `diff.noprefix=false` both dropped, `core.quotePath=false` and `-z` both
//   dropped from the untracked list; `-z` dropped from the changed list
//   (that test and 8 others).
// Targets
//   zero targets exiting 0, --files naming an unchanged file accepted,
//   --files ignored, TS tests / .d.ts / files outside src/ mutated (3),
//   --rust or --ts ignored (2), files not grouped per crate or per package
//   (2), mutate paths not relative to the package, the browser-mode skip
//   removed, a crate without a package name dropped silently. Caught by
//   "Stryker mutates only the lines the change adds ...": zero-count hunks
//   kept, an empty mutate list passed to Stryker, whole files mutated (and
//   6 others); untracked files given ranges, caught by "committed, staged,
//   unstaged and untracked ...".
// Running the tools and reading their reports
//   a run where nothing was tested exiting 0, a target with no mutant
//   reported as run, NoCoverage not counted as missed, timeouts not
//   counted, cargo-mutants exit 4 accepted, Stryker's exit status or missing
//   report not checked (2), mutants.out or a Stryker report left by an
//   earlier run read as this run's (2), cargo-mutants missing or of another
//   version accepted (2), StrykerJS missing accepted while Rust targets
//   pass, a bad --timeout-multiplier accepted, test-management.md installing
//   cargo-mutants another way than tools.mjs.
// The version from tools.json: a literal version in place of tools.json's,
//   caught by "exit codes follow cargo-mutants' outcome" (the fixture's
//   tools.json names another version than the repository's); a tools.json
//   without cargo-mutants run as if it had one, caught by "a tools.json
//   without cargo-mutants exits 2 before running it".
// Stryker's sandbox
//   ignorePatterns left out, git ls-files run at the repository root instead
//   of the package, its --directory, --ignored or -z dropped, the leading /
//   dropped, the escaping dropped, and each of * ? [ ] { } ( ) \ left
//   unescaped (9), caught by "Stryker's sandbox leaves out what git ignores
//   ..."; --others or --exclude-standard dropped (git exits 128), caught by
//   that test and 9 others. Caught by "Stryker's sandbox stands where the
//   package stands ...": the sandbox back in the package (.stryker-tmp), only
//   the package's parent mirrored, the sandbox one level too deep, every
//   level listing the repository root, the mirror left behind, tsconfigFile
//   left out (Stryker rewrites the tsconfig paths again); the package itself
//   linked (that test and 9 others), the cleanup removing what the links
//   point to (that test and 3 others). Caught by "Vite rooted at Stryker's
//   sandbox loads ...": the mirror outside the repository (under tmpdir()),
//   pnpm-workspace.yaml linked into the mirror; .stryker-tmp not created
//   (that test and 10 others).
// Equivalent, so not caught: `core.quotePath=false` alone (`-z` never
// quotes), the prefix flags alone or `diff.noprefix=false` alone (each sets
// the prefixes), `color.ui=never` alone (`--no-color`).
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { toolVersion } from "./tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "mutants.mjs");
// The fixture's tools.json names a version the repository's does not, so a
// version written into the script fails here.
const VERSION = "0.0.1";
const TOOLS = JSON.stringify({ cargo: { "cargo-mutants": { version: VERSION, for: "pnpm mutants" } }, system: {} });

const FAKE_CARGO = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const env = process.env;
if (args[0] !== "mutants") process.exit(101);
if (args[1] === "--version") {
  if (env.FAKE_CARGO_VERSION === "missing") process.exit(101);
  console.log("cargo-mutants " + (env.FAKE_CARGO_VERSION || ${JSON.stringify(VERSION)}));
  process.exit(0);
}
const diff = fs.readFileSync(args[args.indexOf("--in-diff") + 1], "utf8");
const pkg = args[args.indexOf("--package") + 1];
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ tool: "cargo", pkg, args, diff }) + "\\n");
// "none" is cargo-mutants finding no mutant in the diff: it exits before
// creating mutants.out. Otherwise it moves an earlier mutants.out aside.
const kind = env.FAKE_CARGO_OUT || "caught";
if (kind !== "none") {
  const outDir = path.join(args[args.indexOf("--output") + 1], "mutants.out");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, kind + ".txt"), "src/lib.rs:1:1: replace f -> 0\\n");
}
process.exit(Number(env.FAKE_CARGO_EXIT || 0));
`;

const FAKE_STRYKER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const env = process.env;
(async () => {
const config = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
// Like Stryker: a sandbox made inside tempDirName, removed with tempDirName
// if that is left empty. FAKE_STRYKER_RESOLVE names paths to resolve from it.
const tempDirName = path.resolve(config.tempDirName);
fs.mkdirSync(tempDirName, { recursive: true });
const tempDirIsReal = fs.realpathSync(tempDirName) === tempDirName;
const sandbox = fs.mkdtempSync(path.join(tempDirName, "sandbox-"));
const real = (p) => { try { return fs.realpathSync(path.join(sandbox, p)); } catch { return null; } };
const resolved = (env.FAKE_STRYKER_RESOLVE || "").split(",").filter(Boolean).map(real);
const self = real(path.join("..", path.basename(process.cwd())));
// FAKE_VITE is Vite's entry: whether Vite, rooted at the sandbox as vitest is,
// loads the sandbox and each resolved path (the check behind "Denied ID").
let loadable = null;
if (env.FAKE_VITE) {
  const vite = await import(env.FAKE_VITE);
  const viteConfig = await vite.resolveConfig({ root: sandbox, configFile: false, logLevel: "silent" }, "serve");
  loadable = [sandbox, ...resolved].map((p) => p !== null && vite.isFileLoadingAllowed(viteConfig, p));
}
// Stryker rewrites the tsconfig paths that leave the package for a sandbox two
// levels below it, starting from the file tsconfigFile names.
const tsconfig = path.resolve(config.tsconfigFile ?? "tsconfig.json");
const rewritesTsconfig = fs.existsSync(tsconfig) && fs.statSync(tsconfig).isFile();
fs.rmSync(sandbox, { recursive: true });
if (fs.readdirSync(tempDirName).length === 0) fs.rmdirSync(tempDirName);
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ tool: "stryker", cwd: process.cwd(), mutate: config.mutate, ignorePatterns: config.ignorePatterns, tempDirName, tempDirIsReal, resolved, self, rewritesTsconfig, loadable }) + "\\n");
if (env.FAKE_STRYKER_NO_REPORT) process.exit(0);
const statuses = (env.FAKE_STRYKER_STATUSES || "Killed").split(",");
const mutants = statuses.map((status, i) => ({
  location: { start: { line: i + 1 } }, mutatorName: "M", replacement: "r", status,
}));
fs.writeFileSync(config.jsonReporter.fileName, JSON.stringify({ files: { [config.mutate[0].replace(/:\\d+-\\d+$/, "")]: { mutants } } }));
process.exit(Number(env.FAKE_STRYKER_EXIT || 0));
})();
`;

const BASE = {
  ".gitignore": "node_modules/\n.mutants/\n.fakebin/\nlog.jsonl\n",
  "README.md": "readme\n",
  "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
  "tools.json": TOOLS,
  "crates/a/Cargo.toml": '[package]\nname = "a"\n',
  "crates/a/src/lib.rs": "pub fn f() -> u32 { 1 }\n",
  "crates/b/Cargo.toml": '[package]\nname = "b"\n',
  "crates/b/src/lib.rs": "pub fn g() -> u32 { 2 }\n",
  "web/p/package.json": "{}\n",
  "web/p/src/x.ts": "export const x = 1;\n",
  "web/q/package.json": "{}\n",
  "web/q/vitest.config.ts": "export default { test: {} };\n",
  "web/q/src/y.ts": "export const y = 1;\n",
  "web/br/package.json": "{}\n",
  "web/br/vitest.config.ts": "export default { test: { browser: { enabled: true } } };\n",
  "web/br/src/z.ts": "export const z = 1;\n",
};

/** A repository committed with BASE on `branch`, a `work` branch with
 * `committed` committed on it, then `files` written over the tree. */
function repo(t, { committed = {}, files = {}, branch = "main", stryker = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mutants-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text, mode) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (mode) chmodSync(join(root, path), mode);
  };
  for (const [p, text] of Object.entries(BASE)) write(p, text);
  mkdirSync(join(root, "scripts"));
  copyFileSync(SCRIPT, join(root, "scripts/mutants.mjs"));
  copyFileSync(join(HERE, "tools.mjs"), join(root, "scripts/tools.mjs"));
  write(".fakebin/cargo", FAKE_CARGO, 0o755);
  if (stryker) write("node_modules/.bin/stryker", FAKE_STRYKER, 0o755);
  const git = (...a) =>
    execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (msg) =>
    git(
      ...["-c", "user.name=t", "-c", "user.email=t@t"],
      ...["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "commit", "-qm", msg],
    );
  git("init", "-q", "-b", branch);
  git("add", "-A");
  commit("base");
  git("checkout", "-q", "-b", "work");
  if (Object.keys(committed).length) {
    for (const [p, text] of Object.entries(committed)) write(p, text);
    git("add", "-A");
    commit("change");
  }
  for (const [p, text] of Object.entries(files)) write(p, text);

  const run = (args = [], env = {}) => {
    const log = join(root, "log.jsonl");
    rmSync(log, { force: true });
    const r = spawnSync("node", ["scripts/mutants.mjs", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(root, ".fakebin")}:${process.env.PATH}`, FAKE_LOG: log, ...env },
    });
    const calls = existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
    return { status: r.status, out: r.stdout, err: r.stderr, calls };
  };
  return { root, git, write, run };
}

const tsChange = { "web/p/src/x.ts": "export const x = 2;\n" };

test("an unknown option, a positional argument or a bad --timeout-multiplier exits 2 with the usage", (t) => {
  const { run } = repo(t, { files: tsChange });
  for (const args of [["--bogus"], ["--help"], ["extra"], ["--timeout-multiplier", "x"], ["--timeout-multiplier", "0"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.err, /usage: mutants\.mjs/, args.join(" "));
    assert.deepEqual(r.calls, [], args.join(" "));
  }
});

test("no base exits 2 with a message instead of a stack trace", (t) => {
  const { run } = repo(t, { branch: "trunk", files: tsChange });
  const r = run();
  assert.equal(r.status, 2);
  assert.match(r.err, /no base found .*pass --base <ref>/);
  assert.doesNotMatch(r.err, /at defaultBase/);
});

test("a --base that is not a commit exits 2", (t) => {
  const { run } = repo(t, { files: tsChange });
  const r = run(["--base", "no-such-ref"]);
  assert.equal(r.status, 2);
  assert.match(r.err, /--base no-such-ref is not a commit that shares history with HEAD/);
});

test("the base is the merge base with upstream/main, else origin/main, else main", (t) => {
  const { git, run } = repo(t, { committed: tsChange, files: { "web/q/src/y.ts": "export const y = 2;\n" } });
  const main = git("rev-parse", "main");
  const work = git("rev-parse", "work");
  const first = run();
  assert.match(first.out, new RegExp(`^base ${main} \\(merge base with main\\); 2 changed files`, "m"));
  // The refs that do not exist are tried quietly.
  assert.doesNotMatch(first.err, /fatal:/);
  git("update-ref", "refs/remotes/origin/main", work);
  assert.match(run().out, new RegExp(`^base ${work} \\(merge base with origin/main\\); 1 changed files`, "m"));
  git("update-ref", "refs/remotes/upstream/main", main);
  assert.match(run().out, new RegExp(`^base ${main} \\(merge base with upstream/main\\); 2 changed files`, "m"));
});

test("--base takes the merge base with the named ref, not its tip", (t) => {
  const { git, write, run } = repo(t, { committed: tsChange });
  const fork = git("merge-base", "main", "work");
  git("checkout", "-q", "main");
  write("web/q/src/y.ts", "export const y = 2;\n");
  git("add", "-A");
  git(...["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"], "commit", "-qm", "main moves on");
  git("checkout", "-q", "work");
  const r = run(["--base", "main"]);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, new RegExp(`^base ${fork} \\(merge base with main\\); 1 changed files`, "m"));
  assert.deepEqual(r.calls.map((c) => c.mutate), [["src/x.ts:1-1"]]);
});

test("committed, staged, unstaged and untracked changes are all targets", (t) => {
  const { git, write, run } = repo(t, { committed: tsChange });
  write("web/p/src/staged.ts", "export const s = 1;\n");
  git("add", "web/p/src/staged.ts");
  write("crates/a/src/lib.rs", "pub fn f() -> u32 { 3 }\n");
  write("crates/a/src/new.rs", "pub fn h() -> u32 { 4 }\n");
  write("web/p/src/new.ts", "export const n = 1;\n");
  const r = run();
  assert.equal(r.status, 0, r.err);
  const ts = r.calls.filter((c) => c.tool === "stryker");
  assert.equal(ts.length, 1);
  // An untracked file is new whole; a tracked one by the lines it adds.
  assert.deepEqual(ts[0].mutate.toSorted(), ["src/new.ts", "src/staged.ts:1-1", "src/x.ts:1-1"]);
  const rust = r.calls.filter((c) => c.tool === "cargo");
  assert.deepEqual(rust.map((c) => c.pkg), ["a"]);
  assert.match(rust[0].diff, /^\+\+\+ b\/crates\/a\/src\/lib\.rs$/m);
  assert.match(rust[0].diff, /^\+\+\+ b\/crates\/a\/src\/new\.rs$/m);
  assert.match(rust[0].diff, /^\+pub fn h\(\) -> u32 \{ 4 \}$/m);
});

test("a change with no mutable source exits 2 without starting a tool", (t) => {
  const { run } = repo(t, {
    files: {
      "README.md": "changed\n",
      "web/p/src/x.test.ts": "test\n",
      "web/p/src/types.d.ts": "declare const d: 1;\n",
      "web/p/test/helper.ts": "export {};\n",
      "web/p/lib/outside.ts": "export {};\n",
    },
  });
  const r = run();
  assert.equal(r.status, 2);
  assert.match(r.err, /nothing to mutate: none of the 5 changed files/);
  assert.deepEqual(r.calls, []);
});

test("--files naming a file the change does not touch exits 2", (t) => {
  const { run } = repo(t, { files: tsChange });
  for (const files of ["web/q/src/y.ts", "web/p/src/x.ts,web/q/src/y.ts"]) {
    const r = run(["--files", files]);
    assert.equal(r.status, 2, files);
    assert.match(r.err, /does not touch: web\/q\/src\/y\.ts$/m, files);
    assert.deepEqual(r.calls, [], files);
  }
});

test("--files keeps only the named files", (t) => {
  const { run } = repo(t, { files: { ...tsChange, "web/q/src/y.ts": "export const y = 2;\n" } });
  const r = run(["--files", "web/p/src/x.ts"]);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.calls.map((c) => c.mutate), [["src/x.ts:1-1"]]);
});

test("files group per crate and per package; --rust and --ts select one language", (t) => {
  const { run } = repo(t, {
    files: {
      ...tsChange,
      "web/q/src/y.ts": "export const y = 2;\n",
      "crates/a/src/lib.rs": "pub fn f() -> u32 { 3 }\n",
      "crates/b/src/lib.rs": "pub fn g() -> u32 { 3 }\n",
    },
  });
  const both = run();
  assert.equal(both.status, 0, both.err);
  assert.deepEqual(both.calls.filter((c) => c.tool === "cargo").map((c) => c.pkg), ["a", "b"]);
  assert.deepEqual(
    both.calls.filter((c) => c.tool === "stryker").map((c) => [c.cwd.replace(/.*\/web\//, ""), c.mutate]),
    [["p", ["src/x.ts:1-1"]], ["q", ["src/y.ts:1-1"]]],
  );
  assert.match(both.out, /^rust a: 1 caught, 0 missed, 0 timeout/m);
  assert.match(both.out, /^ts web\/q: 1 caught, 0 missed, 0 timeout/m);
  assert.deepEqual([...new Set(run(["--rust"]).calls.map((c) => c.tool))], ["cargo"]);
  assert.deepEqual([...new Set(run(["--ts"]).calls.map((c) => c.tool))], ["stryker"]);
});

test("--rust on a change without Rust exits 2", (t) => {
  const { run } = repo(t, { files: tsChange });
  const r = run(["--rust"]);
  assert.equal(r.status, 2);
  assert.match(r.err, /is Rust source$/m);
});

test("a vitest browser-mode package is skipped; a run where every target is skipped exits 2", (t) => {
  const { run, write } = repo(t, { files: { "web/br/src/z.ts": "export const z = 2;\n" } });
  const alone = run();
  assert.equal(alone.status, 2);
  assert.match(alone.out, /^ts web\/br: skipped \(vitest browser mode\)$/m);
  assert.match(alone.err, /nothing was mutated/);
  assert.deepEqual(alone.calls, []);
  write("web/p/src/x.ts", "export const x = 2;\n");
  const mixed = run();
  assert.equal(mixed.status, 0, mixed.err);
  assert.match(mixed.out, /^ts web\/br: skipped/m);
});

test("a crate without a package name is reported as skipped", (t) => {
  const { run } = repo(t, { files: { "src/root.rs": "fn r() {}\n" } });
  const r = run();
  assert.equal(r.status, 2);
  assert.match(r.out, /^rust \.: skipped \(Cargo\.toml has no package name\)$/m);
  assert.deepEqual(r.calls, []);
});

test("exit codes follow cargo-mutants' outcome", (t) => {
  const { run } = repo(t, { files: { "crates/a/src/lib.rs": "pub fn f() -> u32 { 3 }\n" } });
  const cases = [
    [{}, 0, /^rust a: 1 caught/m],
    [{ FAKE_CARGO_OUT: "missed", FAKE_CARGO_EXIT: "2" }, 1, /^ {2}src\/lib\.rs:1:1: replace f -> 0$/m],
    [{ FAKE_CARGO_OUT: "timeout", FAKE_CARGO_EXIT: "3" }, 1, /0 missed, 1 timeout/],
    [{ FAKE_CARGO_OUT: "none", FAKE_CARGO_EXIT: "4" }, 2, /^rust a: not run/m],
    // mutants.out left by the previous run is not read as this run's.
    [{}, 0, /^rust a: 1 caught/m],
    [{ FAKE_CARGO_OUT: "none" }, 2, /^rust a: not run \(no mutant in the changed code\)/m],
  ];
  for (const [env, status, pattern] of cases) {
    const r = run([], env);
    assert.equal(r.status, status, JSON.stringify(env));
    assert.match(r.out, pattern, JSON.stringify(env));
  }
  const missing = run([], { FAKE_CARGO_VERSION: "missing" });
  assert.equal(missing.status, 2);
  assert.match(missing.err, /^cargo-mutants is missing: node scripts\/tools\.mjs install cargo-mutants$/m);
  const other = run([], { FAKE_CARGO_VERSION: "1.0.0" });
  assert.equal(other.status, 2);
  assert.match(other.err, /cargo-mutants 1\.0\.0 is installed, this script reads cargo-mutants 0\.0\.1: node scripts\/tools\.mjs install cargo-mutants/);
  assert.deepEqual(other.calls, []);
});

test("a tools.json without cargo-mutants exits 2 before running it", (t) => {
  const { write, run } = repo(t, { files: { "crates/a/src/lib.rs": "pub fn f() -> u32 { 3 }\n" } });
  write("tools.json", JSON.stringify({ cargo: { "cargo-make": { version: "1.0.0", for: "x" } }, system: {} }));
  const r = run();
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.err, /^mutants: tools\.json has no cargo tool cargo-mutants$/m);
  assert.deepEqual(r.calls, []);
});

test("exit codes follow Stryker's outcome", (t) => {
  const { run } = repo(t, { files: tsChange });
  const cases = [
    [{ FAKE_STRYKER_STATUSES: "Killed,Killed" }, 0, /2 caught, 0 missed, 0 timeout/],
    [{ FAKE_STRYKER_STATUSES: "Killed,Survived" }, 1, /^ {2}web\/p\/src\/x\.ts:2: M -> "r" \(Survived\)$/m],
    [{ FAKE_STRYKER_STATUSES: "NoCoverage" }, 1, /\(NoCoverage\)$/m],
    [{ FAKE_STRYKER_STATUSES: "Timeout" }, 1, /0 missed, 1 timeout/],
    [{ FAKE_STRYKER_STATUSES: "CompileError" }, 2, /^ts web\/p: not run/m],
    [{ FAKE_STRYKER_EXIT: "1" }, 2, /^base /],
    // A report left by the previous run is not read as this run's.
    [{}, 0, /1 caught/],
    [{ FAKE_STRYKER_NO_REPORT: "1" }, 2, /^base /, /^StrykerJS failed for web\/p \(exit 0\)$/m],
  ];
  for (const [env, status, pattern, errPattern] of cases) {
    const r = run([], env);
    assert.equal(r.status, status, JSON.stringify(env));
    assert.match(r.out, pattern, JSON.stringify(env));
    if (errPattern) assert.match(r.err, errPattern, JSON.stringify(env));
  }
});

test("a missing StrykerJS exits 2, also when the Rust targets pass", (t) => {
  const { run } = repo(t, {
    files: { ...tsChange, "crates/a/src/lib.rs": "pub fn f() -> u32 { 3 }\n" },
    stryker: false,
  });
  const r = run();
  assert.equal(r.status, 2);
  assert.match(r.out, /^rust a: 1 caught/m);
  assert.match(r.err, /StrykerJS is missing/);
});

test("Stryker's sandbox leaves out what git ignores in the package, such as a fixture checkout", (t) => {
  // Stryker copies every file it does not ignore, and its copyFile fails on a
  // symlink to a directory, as in the MapLibre render tests' checkout.
  const odd = "a*b?[c]{d}(e)\\f.log";
  const { root, run } = repo(t, {
    files: {
      ...tsChange,
      "web/p/.gitignore": "checkout/\n*.log\n",
      "web/p/checkout/tiles/sparse/0.mvt": "tile\n",
      [`web/p/${odd}`]: "log\n",
      "web/p/src/new/n.ts": "export const n = 1;\n",
      "web/p/src/new/debug.log": "log\n",
    },
  });
  symlinkSync("sparse", join(root, "web/p/checkout/tiles/sparse204"));
  const r = run(["--ts"]);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.calls.length, 1);
  // Anchored at the package, an ignored directory as one entry, glob
  // characters escaped; the new source beside an ignored file stays in.
  assert.deepEqual(r.calls[0].ignorePatterns?.toSorted(), [
    "/a\\*b\\?\\[c\\]\\{d\\}\\(e\\)\\\\f.log",
    "/checkout/",
    "/src/new/debug.log",
  ]);
  assert.deepEqual(r.calls[0].mutate.toSorted(), ["src/new/n.ts", "src/x.ts:1-1"]);
});

test("Stryker's sandbox stands where the package stands, so paths out of the package reach the repository", (t) => {
  // A package's vite config imports ../vite.config.common, its tsconfig
  // extends ../tsconfig.common.json, and its tests may import
  // ../../<other package>/src.
  const { root, run } = repo(t, {
    files: {
      ...tsChange,
      "web/q/src/y.ts": "export const y = 2;\n",
      "web/p/tsconfig.json": '{ "extends": "../tsconfig.common.json" }\n',
      "web/tsconfig.common.json": "{}\n",
    },
  });
  const paths = ["../br/src/z.ts", "../tsconfig.common.json", "../../README.md", "../../crates/a/src/lib.rs"];
  const r = run(["--ts"], { FAKE_STRYKER_RESOLVE: paths.join(",") });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.calls.length, 2);
  for (const call of r.calls) {
    assert.deepEqual(
      call.resolved,
      ["web/br/src/z.ts", "web/tsconfig.common.json", "README.md", "crates/a/src/lib.rs"].map((p) => realpathSync(join(root, p))),
    );
    // Those paths stay as they are: Stryker would rewrite them for a sandbox
    // inside the package.
    assert.equal(call.rewritesTsconfig, false);
    // vitest finds the tests related to a mutated file by its real path.
    assert.equal(call.tempDirIsReal, true);
    // The package itself is not linked: the sandbox stands in for it.
    assert.equal(call.self, null);
    // The links are gone after the run, and what they pointed to is kept.
    assert.equal(existsSync(dirname(call.tempDirName)), false);
  }
  for (const p of ["web/p/src/x.ts", "web/q/src/y.ts", "README.md", "crates/a/src/lib.rs", "node_modules/.bin/stryker"]) {
    assert.ok(existsSync(join(root, p)), p);
  }
});

test("Vite rooted at Stryker's sandbox loads the repository files the package reaches, as from the package", (t) => {
  // Vite loads a `?raw` or `?url` import only inside the workspace root it
  // finds from its root, and reaches a linked file by its real path: from a
  // sandbox whose workspace root is not the repository, navara_three's
  // `../../shaders/*.glsl?raw` and `@navaramap/font/fontWorker?worker&url`
  // fail with "Denied ID".
  const { run } = repo(t, { files: { ...tsChange, "pnpm-workspace.yaml": "packages:\n  - web/*\n" } });
  const r = run(["--ts"], {
    FAKE_STRYKER_RESOLVE: "../br/src/z.ts,../../README.md",
    FAKE_VITE: import.meta.resolve("vite"),
  });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.calls.length, 1);
  // The sandbox, a sibling package's source, a file at the repository root.
  assert.deepEqual(r.calls[0].loadable, [true, true, true]);
});

test("test-management.md installs cargo-mutants through tools.mjs, at a version the repository's tools.json gives", () => {
  const doc = readFileSync(join(HERE, "../skills/navara-verify/references/test-management.md"), "utf8");
  assert.ok(doc.includes("`node scripts/tools.mjs install cargo-mutants`"));
  assert.match(toolVersion("cargo-mutants", join(HERE, "..")), /^\d+\.\d+\.\d+$/);
});

// Line ranges for Stryker, and git config that must not change what is read.

test("Stryker mutates only the lines the change adds, like --in-diff for Rust", (t) => {
  const lines = (n, edit = {}) => Array.from({ length: n }, (_, i) => edit[i + 1] ?? `export const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  const { git, write, run } = repo(t);
  write("web/p/src/long.ts", lines(8));
  write("web/q/src/gone.ts", lines(4));
  git("add", "-A");
  git(...["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"], "commit", "-qm", "long");
  git("update-ref", "refs/heads/main", "HEAD");
  // Lines 2 and 6-7 changed; gone.ts only loses a line.
  write("web/p/src/long.ts", lines(8, { 2: "export const v2 = 20;", 6: "export const v6 = 60;", 7: "export const v7 = 70;" }));
  write("web/q/src/gone.ts", lines(3));
  const r = run(["--ts"]);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.calls.map((c) => c.mutate), [["src/long.ts:2-2", "src/long.ts:6-7"]]);
  assert.match(r.out, /^ts web\/q: skipped \(no line added\)$/m);
});

test("git config does not change what is read: quoted paths, prefixes, colour, external diff", (t) => {
  const { root, write, run } = repo(t, {
    files: {
      "web/p/src/\u00fc.ts": "export const u = 1;\n",
      "web/p/src/\u00f6.ts": "export const o = 1;\n",
      "crates/a/src/lib.rs": "pub fn f() -> u32 { 3 }\n",
    },
  });
  const { git } = { git: (...a) => execFileSync("git", a, { cwd: root, stdio: "ignore" }) };
  git("add", "web/p/src/\u00fc.ts");
  write(".fakebin/extdiff", "#!/bin/sh\necho EXTERNAL\n", 0o755);
  const config = {
    "core.quotePath": "true",
    "diff.noprefix": "true",
    "color.diff": "always",
    "color.ui": "always",
    "diff.external": join(root, ".fakebin/extdiff"),
  };
  const env = { GIT_CONFIG_COUNT: String(Object.keys(config).length) };
  Object.entries(config).forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  const r = run([], env);
  assert.equal(r.status, 0, r.out + r.err);
  // One staged, one untracked.
  assert.deepEqual(r.calls.filter((c) => c.tool === "stryker").map((c) => c.mutate.toSorted()), [["src/\u00f6.ts", "src/\u00fc.ts:1-1"]]);
  const diff = r.calls.find((c) => c.tool === "cargo").diff;
  assert.match(diff, /^\+\+\+ b\/crates\/a\/src\/lib\.rs$/m);
  assert.doesNotMatch(diff, /EXTERNAL|\x1b\[/);
});
