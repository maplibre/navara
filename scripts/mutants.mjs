#!/usr/bin/env node
// Mutation run over the code a change touches: cargo-mutants for Rust crates,
// StrykerJS for TypeScript packages. A mutant no test notices is a missing
// assertion or an equivalent mutant; the run lists each one for a person to
// judge.
//
//   node scripts/mutants.mjs [--base <ref>] [--rust] [--ts] [--files <a,b>]
//                            [--timeout-multiplier <n>] [--out <dir>]
//
// --base     the change is measured from the merge base of HEAD and this ref
//            (default: upstream/main, else origin/main, else main).
// --rust / --ts  only that language (default: both).
// --files    only these changed files (repository-relative, comma-separated).
// --out      where reports go (default: .mutants/).
//
// The change is every file added, modified or renamed since the base, staged
// or not, plus untracked files git does not ignore. Only the lines it adds
// are mutated: cargo-mutants reads the diff (`--in-diff`), Stryker a line
// range per hunk (`file.ts:10-20`); an untracked file is added whole.
//
// Exit codes: 0 every mutant was caught, 1 a mutant survived or timed out,
// 2 nothing was mutated (no base, no mutable source, --files naming a file
// the change does not touch, no mutant generated), a usage error, or a tool
// that is missing, of another version or failed. Prints one summary line per
// package.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { toolVersion } from "./tools.mjs";

// cargo-mutants' exit codes and output files are read below; another version
// may change them, so only the version tools.json gives runs.
// test-management.md gives the same install command.
const CARGO_MUTANTS_INSTALL = "node scripts/tools.mjs install cargo-mutants";
const USAGE =
  "usage: mutants.mjs [--base <ref>] [--rust] [--ts] [--files <a,b>] [--timeout-multiplier <n>] [--out <dir>]";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Paths unquoted, a/ b/ prefixes, no colour and no external diff or textconv,
// whatever the user's git config.
const GIT_CONFIG = [
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "-c",
  "color.ui=never",
];
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
const git = (...a) =>
  execFileSync("git", [...GIT_CONFIG, ...a], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).trim();
// Its stderr is kept: a ref that does not exist is the expected case.
const gitQuiet = (...a) =>
  execFileSync("git", [...GIT_CONFIG, ...a], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const nul = (out) => out.split("\0").filter(Boolean);

/** The merge base of HEAD and `given` (default: the first main that exists), with the ref. */
function mergeBase(given) {
  for (const ref of given ? [given] : ["upstream/main", "origin/main", "main"]) {
    try {
      return { base: gitQuiet("merge-base", "HEAD", ref), ref };
    } catch {
      // try the next remote
    }
  }
  throw new Error(
    given
      ? `--base ${given} is not a commit that shares history with HEAD`
      : "no base found (upstream/main, origin/main, main); pass --base <ref>",
  );
}

/** The nearest ancestor directory of `file` that holds `manifest`. */
function owner(file, manifest) {
  let dir = dirname(join(ROOT, file));
  while (dir.startsWith(ROOT)) {
    if (existsSync(join(dir, manifest))) return dir;
    if (dir === ROOT) break;
    dir = dirname(dir);
  }
  return undefined;
}

const groupBy = (files, key) => {
  const groups = new Map();
  for (const f of files) {
    const k = key(f);
    if (!k) continue;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  return groups;
};

const isTsTest = (f) =>
  /\.(test|spec|bench)\.ts$/.test(f) || /(^|\/)(test|tests|e2e)\//.test(f);

function have(cmd, probe) {
  return spawnSync(cmd, probe, { cwd: ROOT, stdio: "ignore" }).status === 0;
}

/** The base diff of tracked `files`, plus a creation diff per untracked one. */
function rustDiff(base, files, untracked) {
  let diff = execFileSync("git", [...GIT_CONFIG, "diff", ...DIFF_FLAGS, base, "--", ...files], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  for (const f of files.filter((f) => untracked.has(f))) {
    // `--no-index` exits 1 when the files differ, which they always do here.
    const run = spawnSync("git", [...GIT_CONFIG, "diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", f], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    if (run.status !== 1) throw new Error(`git diff --no-index failed for ${f}`);
    diff += run.stdout;
  }
  return diff;
}

function runRust({ base, files, untracked, out, timeoutMultiplier, results }) {
  const wanted = toolVersion("cargo-mutants", ROOT);
  const version = spawnSync("cargo", ["mutants", "--version"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (version.status !== 0) {
    console.error(`cargo-mutants is missing: ${CARGO_MUTANTS_INSTALL}`);
    return false;
  }
  const installed = version.stdout.trim();
  if (installed !== `cargo-mutants ${wanted}`) {
    console.error(
      `${installed} is installed, this script reads cargo-mutants ${wanted}: ${CARGO_MUTANTS_INSTALL}`,
    );
    return false;
  }
  let ok = true;
  const diffFile = join(out, "rust.diff");
  writeFileSync(diffFile, rustDiff(base, files, untracked));
  const crates = groupBy(files, (f) => owner(f, "Cargo.toml"));
  for (const dir of crates.keys()) {
    const manifest = readFileSync(join(dir, "Cargo.toml"), "utf8");
    const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(manifest)?.[1];
    if (!name) {
      results.push({
        lang: "rust",
        target: relative(ROOT, dir) || ".",
        skipped: "Cargo.toml has no package name",
      });
      continue;
    }
    const outDir = join(out, "rust", name);
    // cargo-mutants exits 0 without writing mutants.out when the diff holds
    // no mutant, so one left by an earlier run would be read as this run's.
    rmSync(join(outDir, "mutants.out"), { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const run = spawnSync(
      "cargo",
      [
        "mutants",
        "--in-diff",
        diffFile,
        "--package",
        name,
        "--timeout-multiplier",
        timeoutMultiplier,
        "--output",
        outDir,
        "--no-shuffle",
      ],
      { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] },
    );
    const read = (file) => {
      const p = join(outDir, "mutants.out", file);
      return existsSync(p)
        ? readFileSync(p, "utf8").split("\n").filter(Boolean)
        : [];
    };
    // cargo-mutants exits 2 for missed mutants, 3 for timeouts, 4 when the
    // tree fails to build or test before mutation.
    if (run.status !== 0 && run.status !== 2 && run.status !== 3) {
      console.error(`cargo-mutants failed for ${name} (exit ${run.status})`);
      ok = false;
    }
    results.push({
      lang: "rust",
      target: name,
      caught: read("caught.txt").length,
      missed: read("missed.txt"),
      timeout: read("timeout.txt"),
      unviable: read("unviable.txt").length,
      report: relative(ROOT, join(outDir, "mutants.out")),
    });
  }
  return ok;
}

function usesBrowserMode(dir) {
  for (const name of [
    "vitest.config.ts",
    "vitest.config.mts",
    "vite.config.ts",
    "vitest.workspace.ts",
  ]) {
    const p = join(dir, name);
    if (existsSync(p) && /browser\s*:\s*\{/.test(readFileSync(p, "utf8")))
      return true;
  }
  return false;
}

/**
 * Stryker `mutate` entries of a package's changed files: a line range per
 * hunk that adds lines (`src/x.ts:3-5`), the whole path for an untracked file.
 */
function mutateRanges(base, dir, files, untracked) {
  const entries = [];
  for (const f of files) {
    const path = relative(dir, join(ROOT, f));
    if (untracked.has(f)) {
      entries.push(path);
      continue;
    }
    const diff = git("diff", ...DIFF_FLAGS, "--unified=0", base, "--", `:(literal)${f}`);
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) entries.push(`${path}:${m[1]}-${Number(m[1]) + count - 1}`);
    }
  }
  return entries;
}

/**
 * Stryker `ignorePatterns` for what git ignores in a package. Stryker copies
 * every other file into its sandbox, and its copyFile fails on a symlink to a
 * directory, which fixture checkouts hold (the MapLibre render tests').
 */
function gitIgnored(dir) {
  const out = execFileSync(
    "git",
    [...GIT_CONFIG, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  return nul(out).map((p) => `/${p.replace(/[*?[\]{}()\\]/g, "\\$&")}`);
}

/**
 * Stryker's `tempDirName` for a package: the package's parent in a copy of the
 * repository under `mirror` made of symlinks, without the package itself.
 * Stryker makes its sandbox there, so paths that leave the package (a vite
 * config's `../vite.config.common`, a test's `../../navara_three/src`) reach
 * the repository from the sandbox as they do from the package. `mirror` lies
 * inside the repository and links no pnpm-workspace.yaml, so Vite's workspace
 * root from the sandbox is the repository: Vite reaches a linked file by its
 * real path and loads a `?raw` or `?url` import only inside that root.
 */
function sandboxParent(dir, mirror) {
  let real = ROOT;
  let link = mirror;
  for (const segment of relative(ROOT, dir).split(sep)) {
    mkdirSync(link, { recursive: true });
    for (const entry of readdirSync(real)) {
      // No pnpm-workspace.yaml (above), and no .stryker-tmp: the mirror lies
      // in it, and a link back to it would loop.
      if (entry !== segment && entry !== "pnpm-workspace.yaml" && entry !== ".stryker-tmp")
        symlinkSync(join(real, entry), join(link, entry));
    }
    real = join(real, segment);
    link = join(link, segment);
  }
  return dirname(link);
}

function runTs({ base, files, untracked, out, timeoutMultiplier, results }) {
  const stryker = join(ROOT, "node_modules/.bin/stryker");
  if (!existsSync(stryker)) {
    console.error("StrykerJS is missing: pnpm install at the repository root");
    return false;
  }
  let ok = true;
  const packages = groupBy(files, (f) => owner(f, "package.json"));
  for (const [dir, packageFiles] of packages) {
    const target = relative(ROOT, dir);
    if (usesBrowserMode(dir)) {
      results.push({ lang: "ts", target, skipped: "vitest browser mode" });
      continue;
    }
    const mutate = mutateRanges(base, dir, packageFiles, untracked);
    if (mutate.length === 0) {
      results.push({ lang: "ts", target, skipped: "no line added" });
      continue;
    }
    const reportFile = join(out, "ts", `${target.replaceAll("/", "_")}.json`);
    mkdirSync(dirname(reportFile), { recursive: true });
    rmSync(reportFile, { force: true });
    const configFile = reportFile.replace(/\.json$/, ".stryker.json");
    const ignorePatterns = gitIgnored(dir);
    // A real path, as Node resolves the script's links: vitest finds the
    // tests related to a mutated file by it. .stryker-tmp is git-ignored.
    const mirrors = join(ROOT, ".stryker-tmp");
    mkdirSync(mirrors, { recursive: true });
    const mirror = mkdtempSync(join(mirrors, "navara-mutants-"));
    writeFileSync(
      configFile,
      JSON.stringify({
        testRunner: "vitest",
        plugins: ["@stryker-mutator/vitest-runner"],
        mutate,
        ignorePatterns,
        reporters: ["json", "clear-text"],
        jsonReporter: { fileName: reportFile },
        clearTextReporter: { reportMutants: false },
        timeoutFactor: Number(timeoutMultiplier),
        tempDirName: sandboxParent(dir, mirror),
        // Names no file, so Stryker leaves the tsconfig paths that leave the
        // package as they are: it would rewrite them for a sandbox two
        // levels below the package.
        tsconfigFile: "",
        concurrency: 2,
      }),
    );
    const run = spawnSync(stryker, ["run", configFile], {
      cwd: dir,
      stdio: ["ignore", "inherit", "inherit"],
    });
    // Removes the links, not what they point to.
    rmSync(mirror, { recursive: true, force: true });
    if (run.status !== 0 || !existsSync(reportFile)) {
      console.error(`StrykerJS failed for ${target} (exit ${run.status})`);
      ok = false;
      continue;
    }
    const report = JSON.parse(readFileSync(reportFile, "utf8"));
    const survived = [];
    const timeout = [];
    let caught = 0;
    for (const [file, { mutants }] of Object.entries(report.files)) {
      for (const m of mutants) {
        const where = `${relative(ROOT, resolve(dir, file))}:${m.location.start.line}: ${m.mutatorName} -> ${JSON.stringify(m.replacement ?? "")}`;
        if (m.status === "Killed") caught += 1;
        else if (m.status === "Survived" || m.status === "NoCoverage")
          survived.push(`${where} (${m.status})`);
        else if (m.status === "Timeout") timeout.push(where);
      }
    }
    results.push({
      lang: "ts",
      target,
      caught,
      missed: survived,
      timeout,
      report: relative(ROOT, reportFile),
    });
  }
  return ok;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        base: { type: "string" },
        rust: { type: "boolean" },
        ts: { type: "boolean" },
        files: { type: "string" },
        "timeout-multiplier": { type: "string" },
        out: { type: "string" },
      },
    }));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    return 2;
  }
  const timeoutMultiplier = values["timeout-multiplier"] ?? "3";
  if (!(Number(timeoutMultiplier) > 0)) {
    console.error(
      `--timeout-multiplier takes a positive number, got "${timeoutMultiplier}"\n${USAGE}`,
    );
    return 2;
  }
  const { base, ref } = mergeBase(values.base);
  const out = resolve(ROOT, values.out ?? ".mutants");
  const only = values.files?.split(",").filter(Boolean);
  const wantRust = values.rust || !values.ts;
  const wantTs = values.ts || !values.rust;

  const untracked = new Set(nul(git("ls-files", "-z", "--others", "--exclude-standard")));
  const changed = [
    ...nul(git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base, "--")),
    ...untracked,
  ].filter((f) => existsSync(join(ROOT, f)));
  const unchanged = only?.filter((f) => !changed.includes(f)) ?? [];
  if (unchanged.length) {
    console.error(
      `--files names files the change since ${base} does not touch: ${unchanged.join(", ")}`,
    );
    return 2;
  }
  const selected = only ? changed.filter((f) => only.includes(f)) : changed;

  const rustFiles = wantRust ? selected.filter((f) => f.endsWith(".rs")) : [];
  const tsFiles = wantTs
    ? selected.filter(
        (f) =>
          /\.(ts|mts)$/.test(f) &&
          !f.endsWith(".d.ts") &&
          !isTsTest(f) &&
          /(^|\/)src\//.test(f),
      )
    : [];

  console.log(`base ${base} (merge base with ${ref}); ${selected.length} changed files`);
  if (rustFiles.length + tsFiles.length === 0) {
    const kinds = [wantRust && "Rust source", wantTs && "TypeScript under src/ outside tests"];
    console.error(
      `nothing to mutate: none of the ${selected.length} changed files is ${kinds.filter(Boolean).join(" or ")}`,
    );
    return 2;
  }

  mkdirSync(out, { recursive: true });
  const results = [];
  let ok = true;
  if (rustFiles.length) {
    ok =
      runRust({ base, files: rustFiles, untracked, out, timeoutMultiplier, results }) &&
      ok;
  }
  if (tsFiles.length) {
    ok = runTs({ base, files: tsFiles, untracked, out, timeoutMultiplier, results }) && ok;
  }

  let missedAny = false;
  let tested = 0;
  for (const r of results) {
    if (r.skipped) {
      console.log(`${r.lang} ${r.target}: skipped (${r.skipped})`);
      continue;
    }
    const count = r.caught + r.missed.length + r.timeout.length;
    tested += count;
    if (count === 0) {
      console.log(`${r.lang} ${r.target}: not run (no mutant in the changed code) — ${r.report}`);
      continue;
    }
    console.log(
      `${r.lang} ${r.target}: ${r.caught} caught, ${r.missed.length} missed, ${r.timeout.length} timeout — ${r.report}`,
    );
    for (const m of [...r.missed, ...r.timeout]) console.log(`  ${m}`);
    if (r.missed.length || r.timeout.length) missedAny = true;
  }
  if (!ok) return 2;
  if (tested === 0) {
    console.error("nothing was mutated: no target produced a tested mutant");
    return 2;
  }
  return missedAny ? 1 : 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`mutants: ${e.message}`);
  process.exit(2);
}
