#!/usr/bin/env node
// Checks the test-harness conventions of navara-verify that a script can
// decide, so they hold without anyone re-reading the skill.
//
//   node scripts/check-harness.mjs [--base <ref>] [--all]
//
// Repository-wide checks:
//   oracle-independent    an oracle or expectation model does not import the
//                         code it checks: an oracle no `@navaramap/` package
//                         but three-testing (an import, re-export,
//                         side-effect or dynamic import, or require), an
//                         expectation model no `crate::` or `super::super`
//                         path and no path into a crate of the workspace,
//                         in a `use` or inline. Opt out per path root with
//                         a comment line `oracle-independent: <root>[,
//                         <root>...]: <why>` in the file
//   oracle-has-reference  every module of an oracle directory is compared
//                         with an existing tool (`<name>.reference.test.ts`)
//                         or states why it cannot be (`reference: none, ...`)
//   regressions-tracked   proptest-regressions files are in git
// Checks on the change (files changed since the merge base of HEAD and --base,
// by default upstream/main, origin/main or main; --all checks every file;
// without a base they are skipped, and under CI, `CI` set and not "0" or
// "false", that exits 2):
//   spec-header           a property test (`proptest!`, `fc.assert` or
//                         `fc.property`, a fuzz target), an exploration (a
//                         function running `TestRunner::`) or a known-bug
//                         test (`#[ignore = "bug: ..."]`, `it.fails`) the
//                         change adds is in a file that names
//                         `standard: <spec>` with `ref: <URL>`, or reads as
//                         its spec: its nearest doc comment (its own, Rust
//                         `///` or a TS comment right above the call, else
//                         that of the innermost `describe` or inline `mod`
//                         around it, else a test file's header and its
//                         directory's mod.rs) has a first sentence that
//                         opens with no tag (a `<word>: ` lead, such as
//                         `ref:`) and holds three words or more
//   user-label            a line the change adds holds no `user: <rule-name>`
//                         label (`user:` after a mark such as `//`, `(` or a
//                         list dash, or after `and` / `or`, then a hyphenated
//                         lowercase name): the labels named
//                         rules of user-spec.md, which was removed, so the
//                         test's name or doc comment states the behaviour
//   skip-has-reason       an added `ignore` attribute (`#[ignore]`,
//                         `#[ignore = ""]`, inside `cfg_attr`) gives a
//                         reason, and TS tests use `it.fails` instead of
//                         `.skip` or `.fixme` (in any chain, `.skip.each`
//                         included); a conditional skip
//                         (`test.skip(<condition>, "<why>")`) passes
//   test-floor            the change keeps the bar its tests set (needs a
//                         base, so not under --all): a kept file does not
//                         end with fewer test cases or assertions in its test
//                         code; a deleted test file's cases are made up
//                         elsewhere in the change (a move); no added
//                         `Stryker disable` or `mutants::skip` hides a
//                         mutant. Opt out with an added `test-floor: <why>`
//                         line in that file (for a deleted file: in any
//                         file, naming it; for a suppression: on its line or
//                         the line above)
//
// Listed on stderr in one line when the change has a base, without changing
// the exit code, each a spec change for the user to decide: every test (a
// test attribute, an `it` / `test` call), check (test code that asserts,
// panics or returns an `Err`), expectation-model item, TS assertion and
// Quint definition whose code lines the change removes or changes, as
// `<file>::<name>` (function, or describe titles and title) or
// `<file>:<line>`, and a trace beside a model (`<model>.<instance>.jsonl`).
// Comments, imports and helpers without an expectation are left out.
//
// Exit 1 when a check fails, printing `<check> <file>:<line> <why>`; exit 2 on
// an unknown option, an unknown --base, no base under CI, a tool error, a diff
// header it cannot read, or when an input yields nothing to check (no source
// file, no module in an oracle directory, no expectation model, no crate
// name in the workspace's Cargo.toml files).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// A tool error (git missing, an unreadable file) is not a finding.
process.on("uncaughtException", (e) => {
  console.error(`check-harness: ${e.message}`);
  process.exit(2);
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// This script and its tests hold the patterns it looks for as data.
const SELF = new Set([
  "scripts/check-harness.mjs",
  "scripts/check-harness.test.mjs",
]);
// Directories whose modules are oracles: test-side reimplementations of a
// standard that the engine's output is compared with.
const ORACLE_DIRS = ["web/experimental/navara_three_testing/src/node"];
// Engine packages an oracle must not import: `from`, a side-effect or dynamic
// `import`, or `require`, across lines.
const ENGINE_IMPORT =
  /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](@navaramap\/(?!three-testing["'/])[^"']+)["']/g;
/** A line that is a comment (`//`, or a block comment's `*` line). */
const COMMENT_LINE = /^\s*(\/\/|\*)/;

let values;
try {
  ({ values } = parseArgs({
    options: { base: { type: "string" }, all: { type: "boolean" } },
  }));
} catch (e) {
  console.error(
    `${e.message}\nusage: check-harness.mjs [--base <ref>] [--all]`,
  );
  process.exit(2);
}
const option = (name) => values[name.slice(2)];
// stderr is piped so a ref that does not exist prints no `fatal:` line; a git
// call that is not expected to fail exits 2 through the exception handler.
// Paths unquoted and a/ b/ prefixes fixed, whatever the user's git config.
const git = (...a) =>
  execFileSync(
    "git",
    [
      ...["-c", "core.quotePath=false", "-c", "diff.noprefix=false"],
      ...["-c", "diff.mnemonicPrefix=false", "-c", "diff.relative=false"],
      ...a,
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
// `git diff` options that keep its output independent of the user's config.
const PLAIN_DIFF = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const failures = [];
const fail = (check, where, why) => failures.push(`${check} ${where} ${why}`);
const read = (f) => readFileSync(join(ROOT, f), "utf8");
/** Exits 2 when an input the checks depend on yields nothing. */
const requireSome = (count, what) => {
  if (count > 0) return;
  console.error(`check-harness: found no ${what}; nothing would be checked`);
  process.exit(2);
};
/** The 1-based line of offset `at` in `text`. */
const lineAt = (text, at) => text.slice(0, at).split("\n").length;
/**
 * Rust source with its comments, strings and char literals blanked at the
 * same length (newlines kept), so offsets and lines stay those of the source.
 */
const maskRust = (text) =>
  text.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^\\'\n])'/g,
    (m) => m.replace(/[^\n]/g, " "),
  );
/** The offset of the bracket that closes the one at `open` in masked text, or -1. */
function closing(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if ("([{".includes(masked[i])) depth++;
    else if (")]}".includes(masked[i]) && --depth === 0) return i;
  }
  return -1;
}

// Tracked, staged and new (not ignored) files, minus deleted ones.
const tracked = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
  .split("\0")
  .filter((f) => f && existsSync(join(ROOT, f)) && !SELF.has(f));
const isSource = (f) =>
  /\.(rs|ts|mts|mjs|qnt)$/.test(f) && !f.endsWith(".d.ts");
// Rust tests live beside the code; TS tests in `*.test.*` / `*.spec.*`.
const isTest = (f) => f.endsWith(".rs") || /\.(test|spec)\.[cm]?[jt]s$/.test(f);
// Test code: TS test files, Rust files under a test path, and Rust items
// under `#[cfg(test)]`.
const RUST_TEST_PATH =
  /(^|\/)(tests|benches)\/|(^|[/_])(prop)?tests?(\/|\.rs$)/;
// `#[cfg(test)]`, also inside `all(...)` or `any(...)`, and the inner
// `#![cfg(test)]` that makes the whole file test code.
const CFG_TEST = /^\s*#\s*(!?)\s*\[\s*cfg\s*\(\s*(?:(?:all|any)\s*\(\s*)?test\b/;

/** The merge base of HEAD and --base (default: the first main that exists). */
function base() {
  const given = option("--base");
  if (given) {
    try {
      git("rev-parse", "--verify", "--quiet", `${given}^{commit}`);
    } catch {
      console.error(`check-harness: --base ${given} is not a commit`);
      process.exit(2);
    }
    try {
      return git("merge-base", "HEAD", given);
    } catch {
      console.error(`check-harness: --base ${given} shares no history with HEAD`);
      process.exit(2);
    }
  }
  for (const ref of ["upstream/main", "origin/main", "main"]) {
    try {
      return git("merge-base", "HEAD", ref);
    } catch {
      // try the next remote
    }
  }
  return undefined;
}

const sources = tracked.filter(isSource);
requireSome(sources.length, "source file");

// --- oracle-independent and oracle-has-reference ----------------------------

/**
 * Path roots a file exempts from oracle-independent, each named on a comment
 * line `oracle-independent: <root>[, <root>...]: <why>` with its reason.
 */
const independenceOptOuts = (text) => {
  const roots = new Set();
  for (const m of text.matchAll(
    /^[ \t]*(?:\/\/[/!]?|\*)[ \t]*oracle-independent:[ \t]*([\w@/-]+(?:[ \t]*,[ \t]*[\w@/-]+)*)[ \t]*:[ \t]*\S/gm,
  ))
    for (const r of m[1].split(",")) roots.add(r.trim());
  return roots;
};

let oracleModules = 0;
for (const dir of ORACLE_DIRS) {
  const modules = tracked.filter(
    (f) =>
      dirname(f) === dir &&
      f.endsWith(".ts") &&
      basename(f) !== "index.ts" &&
      !/\.(test|spec|test-helper)\.ts$/.test(f),
  );
  requireSome(modules.length, `oracle module in ${dir}`);
  oracleModules += modules.length;
  for (const f of modules) {
    const text = read(f);
    const lines = text.split("\n");
    const optOut = independenceOptOuts(text);
    for (const m of text.matchAll(ENGINE_IMPORT)) {
      const line = lineAt(text, m.index);
      if (COMMENT_LINE.test(lines[line - 1])) continue;
      if (optOut.has(m[1].split("/").slice(0, 2).join("/"))) continue;
      fail(
        "oracle-independent",
        `${f}:${line}`,
        `imports ${m[1]}, the code the oracle checks`,
      );
    }
    const reference = f.replace(/\.ts$/, ".reference.test.ts");
    if (
      !tracked.includes(reference) &&
      !/^\/\/ reference: none, \S/m.test(text)
    )
      fail(
        "oracle-has-reference",
        f,
        `has no ${basename(reference)} comparing it with an existing tool, and no \`// reference: none, <why>\` line`,
      );
  }
}
// An expectation model of a state exploration is an oracle too.
const models = tracked.filter((f) => basename(f) === "expectation.rs");
requireSome(models.length, "expectation.rs");
// The workspace's crates, by their `[package]` name as Rust spells it.
const crateNames = new Set();
for (const f of tracked.filter((f) => basename(f) === "Cargo.toml")) {
  const pkg = /^\[package\][^\S\n]*(?:#[^\n]*)?\n([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(
    read(f),
  );
  const name = pkg && /^\s*name\s*=\s*["']([\w-]+)["']/m.exec(pkg[1]);
  if (name) crateNames.add(name[1].replace(/-/g, "_"));
}
requireSome(crateNames.size, "crate name in a Cargo.toml [package]");
// `crate::` and `super::super` anywhere in code, and a path that starts at a
// workspace crate (not a segment further down a path, `super::<name>::`).
const crateList = [...crateNames].join("|");
const IMPLEMENTATION_PATH = new RegExp(
  `\\b(crate)\\s*::|\\b(super)\\s*::\\s*super\\b|(?<![\\w>]::\\s*)\\b(${crateList})\\s*::|\\bextern\\s+crate\\s+(${crateList})\\b`,
  "g",
);
for (const f of models) {
  const text = read(f);
  const optOut = independenceOptOuts(text);
  for (const m of maskRust(text).matchAll(IMPLEMENTATION_PATH)) {
    const root = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (optOut.has(root)) continue;
    fail(
      "oracle-independent",
      `${f}:${lineAt(text, m.index)}`,
      `the expectation model reaches the implementation through \`${m[0].replace(/\s*::\s*/g, "::")}\`: compute it in the model, or add an \`oracle-independent: ${root}: <why>\` comment line`,
    );
  }
}

// --- regressions-tracked ----------------------------------------------------

const untracked = git("ls-files", "--others", "--exclude-standard")
  .split("\n")
  .filter((f) => f.includes("proptest-regressions/"));
for (const f of untracked)
  fail("regressions-tracked", f, "add it to git with the change it belongs to");

// --- checks on the change ---------------------------------------------------

const all = values.all === true;
const from = all ? undefined : base();
let changed;
let added = new Map();
if (all) {
  changed = tracked.filter(isSource);
} else if (from) {
  changed = git("diff", "--name-only", "-z", "--diff-filter=AMR", from)
    .split("\0")
    .filter(
      (f) => f && isSource(f) && existsSync(join(ROOT, f)) && !SELF.has(f),
    );
  // `git diff` leaves out files not yet added; every line of one is new.
  const fresh = git("ls-files", "-z", "--others", "--exclude-standard")
    .split("\0")
    .filter((f) => f && isSource(f) && !SELF.has(f));
  for (const f of fresh) {
    added.set(
      f,
      read(f)
        .split("\n")
        .map((l, i) => [i + 1, l]),
    );
  }
  // Added lines per file, with their line numbers in the new file. Hunk
  // lengths are counted, so an added line starting with "++ " is never read
  // as a header.
  const diff = changed.length
    ? git("diff", "-U0", "--text", ...PLAIN_DIFF, from, "--", ...changed)
    : "";
  let file;
  let lineNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) {
        added.get(file).push([lineNo, line.slice(1)]);
        lineNo += 1;
        newLeft -= 1;
      } else if (line.startsWith("-")) oldLeft -= 1;
      else if (line.startsWith(" ")) {
        lineNo += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      file = line.slice(6);
      // A path git quotes (a tab, a quote) is not one the listing gave.
      if (!line.startsWith("+++ b/") || !changed.includes(file))
        throw new Error(`cannot read the diff header "${line}"`);
      added.set(file, []);
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      lineNo = Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    }
  }
  changed.push(...fresh);
} else if (!["", "0", "false"].includes(process.env.CI ?? "")) {
  // CI needs the change checks: a checkout without the history to find a
  // base fails instead of passing on the repository-wide part.
  console.error(
    "check-harness: no base found under CI (upstream/main, origin/main or main): fetch the history (fetch-depth: 0) or pass --base",
  );
  process.exit(2);
} else {
  console.log("no base found: skipping the checks on the change (pass --base)");
  changed = [];
}
const addedLines = (f) =>
  all
    ? read(f)
        .split("\n")
        .map((l, i) => [i + 1, l])
    : (added.get(f) ?? []);

// A skip in any chain of a test function (`it.concurrent.skip(`,
// `test.describe.skip(`, `it["skip"](`, Playwright's `fixme`), across
// lines; what follows it before the call (`.each`) declares a skipped test.
const TS_SKIP =
  /\b(?:it|test|describe|suite|bench)\b(?:\s*\.\s*\w+)*?\s*(?:\.\s*(?:skip|fixme)\b|\[\s*(["'`])(?:skip|fixme)\1\s*\])((?:\s*\.\s*\w+)*)\s*\(/g;

/**
 * The top-level arguments of the call whose `(` is at `open`, trimmed and
 * without their comments, or null when the call does not close. A candidate
 * generator, not a parser: a call it cannot read is a finding.
 */
function callArguments(text, open) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = open + 1;
  // The current argument's text before the last comment skipped.
  let kept = "";
  const cut = (to) => {
    const arg = (kept + text.slice(start, to)).trim();
    kept = "";
    return arg;
  };
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const end = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2) + 1;
      if (end <= 0) return null;
      kept += `${text.slice(start, i)} `;
      start = end + 1;
      i = end;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (c === "," && depth === 1) {
      args.push(cut(i));
      start = i + 1;
    } else if (")]}".includes(c) && --depth === 0) {
      args.push(cut(i));
      // A trailing comma leaves an empty last argument.
      if (args.at(-1) === "") args.pop();
      return args;
    }
  }
  return null;
}

const STRING = /^(["'`])[\s\S]*\S[\s\S]*\1$/;
/** Why a TS `.skip(...)` call breaks skip-has-reason, or null. */
function skipFinding(args, chained) {
  if (chained)
    return "a known bug is `it.fails(...)`, which turns red once it is fixed";
  if (args === null)
    return "cannot read this `.skip(` call's arguments; write it on balanced brackets";
  // `it.skip("name", fn)` declares a skipped test; `test.skip()` skips the
  // running one without a condition.
  if (args.length === 0 || /^["'`]/.test(args[0]))
    return "a known bug is `it.fails(...)`, which turns red once it is fixed";
  if (!STRING.test(args[1] ?? ""))
    return 'a conditional skip states why as its second argument: `test.skip(<condition>, "<why>")`';
  return null;
}

/**
 * Whether an attribute (the text inside `#[...]`, and the same masked by
 * maskRust) ignores a test without a reason: `ignore`, `ignore = ""`, or
 * either among the attributes of a `cfg_attr`.
 */
function ignoreWithoutReason(attr, masked) {
  const lead = /^\s*/.exec(masked)[0].length;
  const cfg = /^cfg_attr\s*\(/.exec(masked.slice(lead));
  if (cfg) {
    const open = lead + cfg[0].length - 1;
    const close = closing(masked, open);
    if (close < 0) return true;
    // Its attributes follow the condition, split at top-level commas.
    const parts = [];
    let depth = 0;
    let start = open + 1;
    for (let i = open + 1; i < close; i++) {
      if ("([{".includes(masked[i])) depth++;
      else if (")]}".includes(masked[i])) depth--;
      else if (masked[i] === "," && depth === 0) {
        parts.push([start, i]);
        start = i + 1;
      }
    }
    parts.push([start, close]);
    return parts
      .slice(1)
      .some(([a, b]) => ignoreWithoutReason(attr.slice(a, b), masked.slice(a, b)));
  }
  const a = attr.trim();
  if (!/^ignore\b/.test(a)) return false;
  const reason = /^ignore\s*=\s*(?:r(#*)"([\s\S]*)"\1|"((?:\\[\s\S]|[^"\\])*)")$/.exec(a);
  return !reason || (reason[2] ?? reason[3]).trim() === "";
}

// A property test, an exploration or a known-bug test, by the construct that
// makes it one: `proptest!`, a function running `TestRunner::`, a fuzz
// target, `fc.assert` / `fc.property`, `it.fails`, `#[ignore = "bug: ..."]`.
// `prop_compose!` defines a generator, not a test.
const TEST_MARKER =
  /\b(proptest)!|\bTestRunner::|\bprop_compose!|\b(fuzz_target)!|\bfc\s*\.\s*(?:assert|property|asyncProperty)\s*\(|\b(?:it|test)\b(?:\s*\.\s*\w+)*?\s*\.\s*(fails)\s*\(|\b(ignore)\s*=\s*r?#*"bug:/g;

/**
 * TS source with its comments and string or template literals blanked at the
 * same length (newlines kept). A candidate reader, not a parser: a template
 * literal nested in `${}` or a regex literal holding a quote is misread.
 */
const maskTs = (text) =>
  text.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g,
    (m) => m.replace(/[^\n]/g, " "),
  );

/** The 0-based line of an offset; `.start(line)` is the line's first offset. */
function lineIndex(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    starts.push(i + 1);
  const lineOf = (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  lineOf.start = (line) => starts[line];
  return lineOf;
}

/** A block comment's text without its markers and leading `*`. */
const blockText = (block) =>
  block
    .replace(/^\s*\/\*+!?|\*+\/\s*$/g, "")
    .split("\n")
    .map((l) => l.replace(/^\s*\*?\s?/, ""))
    .join("\n");

/**
 * The doc comment directly above line `i` (0-based): in Rust `///` lines and
 * `/**` blocks, read past the item's attributes (`skip`) and plain comments;
 * in TS any comment lines; "" when there is none.
 */
function docAbove(lines, i, rust, skip = new Set()) {
  const doc = [];
  for (let j = i - 1; j >= 0; j--) {
    const t = lines[j].trim();
    if (skip.has(j)) continue;
    if (t.endsWith("*/")) {
      let k = j;
      while (k >= 0 && !lines[k].includes("/*")) k--;
      // Code before the comment ends the doc.
      if (k < 0 || !lines[k].trim().startsWith("/*")) break;
      if (!rust || /^\s*\/\*\*(?![*/])/.test(lines[k]))
        doc.unshift(blockText(lines.slice(k, j + 1).join("\n")));
      j = k;
    } else if (rust ? /^\/\/\/(?!\/)/.test(t) : t.startsWith("//"))
      doc.unshift(t.replace(/^\/\/\/?\s?/, ""));
    else if (!(rust && t.startsWith("//"))) break;
  }
  return doc.join("\n").trim();
}

/** The `//!` lines from line `i` (0-based) on, joined; "" when there are none. */
function innerDoc(lines, i) {
  const doc = [];
  for (let j = i; j < lines.length && /^\s*\/\/!/.test(lines[j]); j++)
    doc.push(lines[j].trim().replace(/^\/\/!\s?/, ""));
  return doc.join("\n").trim();
}

/**
 * The functions, inline modules and `proptest!` bodies of Rust source, each
 * `{ name, start, open, end }` (offsets of its first token, its body's `{`
 * and its closing bracket), and the lines that hold attributes.
 */
function rustItems(text) {
  const masked = maskRust(text);
  const lineOf = lineIndex(text);
  const attributes = new Set();
  for (const m of masked.matchAll(/#\s*!?\s*\[/g)) {
    const end = closing(masked, m.index + m[0].length - 1);
    for (let l = lineOf(m.index); l <= lineOf(end < 0 ? m.index : end); l++)
      attributes.add(l);
  }
  const items = { fns: [], mods: [], macros: [], attributes, lineOf };
  for (const m of masked.matchAll(/\bfn\s+(\w+)/g)) {
    // The body opens at the first `{` outside the signature's brackets; a
    // `;` first is a declaration without one.
    let depth = 0;
    for (let i = m.index + m[0].length; i < masked.length; i++) {
      const c = masked[i];
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (depth === 0 && c === ";") break;
      else if (depth === 0 && c === "{") {
        items.fns.push({ name: m[1], start: m.index, open: i, end: closing(masked, i) });
        break;
      }
    }
  }
  for (const m of masked.matchAll(/\bmod\s+(\w+)\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    items.mods.push({ name: m[1], start: m.index, open, end: closing(masked, open) });
  }
  for (const m of masked.matchAll(/\bproptest!\s*[({[]/g)) {
    const open = m.index + m[0].length - 1;
    items.macros.push({ start: m.index, open, end: closing(masked, open) });
  }
  return items;
}

/**
 * The `it` / `test` / `describe` calls of TS source, each `{ start, open,
 * end, suite }`: `open` is the `(` of the call that holds the body (the last
 * of `it.each(table)(title, fn)`), `end` its closing `)`.
 */
function tsCalls(text) {
  const masked = maskTs(text);
  const calls = [];
  for (const m of masked.matchAll(
    /(?<![.\w$])(it|test|describe|suite|bench)\b((?:\s*\.\s*\w+)*)\s*\(/g,
  )) {
    let open = m.index + m[0].length - 1;
    let end = closing(masked, open);
    if (end < 0) continue;
    for (let next = /^\s*\(/.exec(masked.slice(end + 1)); next; ) {
      open = end + next[0].length;
      const e = closing(masked, open);
      if (e < 0) break;
      end = e;
      next = /^\s*\(/.exec(masked.slice(end + 1));
    }
    const words = [m[1], ...m[2].split(".").map((w) => w.trim())];
    calls.push({
      start: m.index,
      open,
      end,
      suite: words.includes("describe") || m[1] === "suite",
    });
  }
  return calls;
}

/** The innermost of `spans` around offset `at`, or undefined. */
const innermost = (spans, at) =>
  spans
    .filter((s) => s.start <= at && at <= s.end)
    .reduce((a, s) => (a && a.start > s.start ? a : s), undefined);

/** The header of a test file: Rust its `//!` lines, TS its leading comments. */
function fileHeader(lines, rust) {
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  if (rust) return innerDoc(lines, i);
  const doc = [];
  for (; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "") continue;
    if (t.startsWith("//")) doc.push(t.replace(/^\/\/\s?/, ""));
    else if (t.startsWith("/*")) {
      let k = i;
      while (k < lines.length && !lines[k].includes("*/")) k++;
      doc.push(blockText(lines.slice(i, k + 1).join("\n")));
      i = k;
    } else break;
  }
  return doc.join("\n").trim();
}

/**
 * The property, exploration and known-bug tests of `f` whose marker
 * `isAdded(first, last)` (1-based lines) accepts, each `{ line, name, docs }`
 * with its doc comments nearest first: its own, those of the suites or
 * modules around it, the test file's header.
 */
function markedTests(f, text, isAdded) {
  if (!new RegExp(TEST_MARKER.source).test(text)) return [];
  const rust = f.endsWith(".rs");
  const masked = rust ? maskRust(text) : maskTs(text);
  const lines = text.split("\n");
  const rs = rust ? rustItems(text) : null;
  const calls = rust ? null : tsCalls(text);
  const lineOf = rs?.lineOf ?? lineIndex(text);
  const testFile =
    !rust || RUST_TEST_PATH.test(f) || lines.some((l) => CFG_TEST.exec(l)?.[1] === "!");
  const modRs = join(dirname(f), "mod.rs");
  const header = (always) => {
    if (!testFile && !always) return [];
    const docs = [fileHeader(lines, rust)];
    if (rust && RUST_TEST_PATH.test(f) && basename(f) !== "mod.rs" && existsSync(join(ROOT, modRs)))
      docs.push(fileHeader(read(modRs).split("\n"), true));
    return docs;
  };
  const tests = new Map();
  const add = (at, name, docs) => {
    if (!tests.has(at)) tests.set(at, { line: lineOf(at) + 1, name, docs: docs.filter(Boolean) });
  };
  const rustTest = (fn) => {
    const docs = [docAbove(lines, lineOf(fn.start), true, rs.attributes)];
    for (const mod of rs.mods
      .filter((m) => m.start < fn.start && fn.start < m.end)
      .sort((a, b) => b.start - a.start)) {
      docs.push(docAbove(lines, lineOf(mod.start), true, rs.attributes), innerDoc(lines, lineOf(mod.open) + 1));
      // The modules around a `#[cfg(test)]` one are the code under test.
      let j = lineOf(mod.start) - 1;
      while (j >= 0 && (rs.attributes.has(j) || lines[j].trim().startsWith("//")) && !CFG_TEST.test(lines[j]))
        j--;
      if (j >= 0 && CFG_TEST.test(lines[j])) break;
    }
    add(fn.start, fn.name, [...docs, ...header(false)]);
  };
  for (const m of text.matchAll(TEST_MARKER)) {
    if (m[0].startsWith("prop_compose")) continue;
    // A marker in a comment or a string is prose.
    if (masked[m.index] !== text[m.index]) continue;
    if (!isAdded(lineOf(m.index) + 1, lineOf(m.index + m[0].length - 1) + 1)) continue;
    if (rust) {
      if (m[2]) {
        add(m.index, "the fuzz target", [docAbove(lines, lineOf(m.index), true, rs.attributes), ...header(true)]);
        continue;
      }
      const macro = m[1] && rs.macros.find((x) => x.start === m.index);
      const inMacro = macro
        ? rs.fns.filter((fn) => fn.start > macro.open && fn.end < macro.end)
        : [];
      // The tests of a `proptest!` block are its outermost functions.
      const fns = macro
        ? inMacro.filter((fn) => !inMacro.some((o) => o !== fn && o.start < fn.start && fn.end < o.end))
        : m[4]
          ? [rs.fns.find((fn) => fn.start > m.index)].filter(Boolean)
          : [innermost(rs.fns, m.index)].filter(Boolean);
      if (fns.length === 0) {
        const fn = innermost(rs.fns, m.index);
        if (fn) rustTest(fn);
        else add(lineOf.start(lineOf(m.index)), "this test", [docAbove(lines, lineOf(m.index), true, rs.attributes), ...header(false)]);
      }
      for (const fn of fns) rustTest(fn);
      continue;
    }
    const call = m[3]
      ? calls.find((c) => c.start === m.index)
      : (innermost(calls.filter((c) => !c.suite), m.index) ?? innermost(calls, m.index));
    const start = call?.start ?? lineOf.start(lineOf(m.index));
    const docs = [docAbove(lines, lineOf(start), false)];
    for (const suite of calls
      .filter((c) => c.suite && c !== call && c.start < start && start < c.end)
      .sort((a, b) => b.start - a.start))
      docs.push(docAbove(lines, lineOf(suite.start), false));
    add(start, "this test", [...docs, ...header(false)]);
  }
  return [...tests.values()];
}

/** Why the first sentence of a doc comment states no behaviour, or null. */
function sentenceProblem(doc) {
  const text = doc.replace(/\s+/g, " ").trim();
  const first = /^.*?(?:[.!?](?= |$)|$)/.exec(text)[0];
  const tag = /^([a-z][a-z-]*):(?= )/.exec(first);
  if (tag) return `opens with the tag \`${tag[1]}:\``;
  if (first.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w)).length < 3)
    return `holds no sentence ("${first}")`;
  return null;
}

// A `user: <rule-name>` label: `user:` after a mark (a comment marker, a
// bracket, a quote, a list dash and a space) or after `and` / `or`, then a
// hyphenated lowercase name. "Check with the user: tile-404", "end-user:"
// and a parameter `(user: string)` are not labels.
const USER_LABEL =
  /(?:[^\p{L}\p{N}_\s-]\s*|[^\p{L}\p{N}_]\s*(?:and|or)\s+|-\s+)(user: [a-z][a-z0-9]*(?:-[a-z0-9]+)+)/u;

let specTests = 0;
let labelLines = 0;
for (const f of changed) {
  const text = read(f);
  const lines = addedLines(f);
  labelLines += lines.length;
  for (const [n, l] of lines) {
    const label = USER_LABEL.exec(l);
    if (label)
      fail(
        "user-label",
        `${f}:${n}`,
        `\`${label[1]}\` names a rule of user-spec.md, which was removed, so it points to no file: state the behaviour in the test's name or the first sentence of its doc comment instead`,
      );
  }
  const addedAt = new Set(lines.map(([n]) => n));
  // A construct counts as added when any of its lines is.
  const touches = (from, to) => {
    for (let n = from; n <= to; n++) if (addedAt.has(n)) return true;
    return false;
  };
  const marked = isTest(f) ? markedTests(f, text, touches) : [];
  specTests += marked.length;
  // A file that names its standard covers its tests; a Rust test module may
  // name it once, in its mod.rs.
  const modRs = join(dirname(f), "mod.rs");
  const header =
    f.endsWith(".rs") && existsSync(join(ROOT, modRs))
      ? `${text}\n${read(modRs)}`
      : text;
  if (marked.length && /\bstandard: \S/.test(header)) {
    if (!/\bref: https?:\/\//.test(header))
      fail("spec-header", f, "`standard:` without a `ref: <URL>`");
  } else
    for (const t of marked) {
      const where = `${f}:${t.line}`;
      const name = /^\w+$/.test(t.name) ? `\`${t.name}\`` : t.name;
      if (t.docs.length === 0)
        fail(
          "spec-header",
          where,
          `${name} has no doc comment: state the behaviour it checks in the first sentence of one (its own, or its suite's or module's), or name \`standard: <spec> <section>\` with \`ref: <URL>\``,
        );
      else {
        const why = sentenceProblem(t.docs[0]);
        if (why)
          fail(
            "spec-header",
            where,
            `the doc comment nearest ${name} ${why}: its first sentence states the behaviour the test checks`,
          );
      }
    }
  if (f.endsWith(".rs")) {
    const masked = maskRust(text);
    for (const m of masked.matchAll(/#\s*!?\s*\[/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(masked, open);
      const first = lineAt(text, m.index);
      if (!touches(first, close < 0 ? first : lineAt(text, close))) continue;
      if (close < 0) {
        fail("skip-has-reason", `${f}:${first}`, "cannot read this attribute: its `[` never closes");
        continue;
      }
      if (ignoreWithoutReason(text.slice(open + 1, close), masked.slice(open + 1, close)))
        fail(
          "skip-has-reason",
          `${f}:${first}`,
          'give a reason: #[ignore = "bug: <what> (<issue>)"] for a known bug',
        );
    }
    continue;
  }
  const fileLines = text.split("\n");
  for (const m of text.matchAll(TS_SKIP)) {
    const first = lineAt(text, m.index);
    const open = m.index + m[0].length - 1;
    if (!touches(first, lineAt(text, open))) continue;
    // A commented-out line runs nothing.
    if (COMMENT_LINE.test(fileLines[first - 1])) continue;
    const why = skipFinding(callArguments(text, open), m[2] !== "");
    if (why) fail("skip-has-reason", `${f}:${first}`, why);
  }
}

// --- test-floor -------------------------------------------------------------

const CASE = {
  rs: /#\[\s*(test|wasm_bindgen_test|tokio\s*::\s*test)\b/g,
  // A call (`it(`, `test.fails(`), or one `.each` table or `.skipIf(...)` /
  // `.runIf(...)` case; `test.skip(` and `test.describe(` are not cases.
  ts: /(^|[^.\w])(it|test)(\.(only|fails|concurrent|sequential))*\(|(^|[^.\w])(it|test)(\.\w+)*\.(each|skipIf|runIf)\b/g,
};
const ASSERTION = {
  rs: /\b(debug_)?assert(_eq|_ne|_matches)?!|\bprop_assert\w*!/g,
  ts: /\bexpect(TypeOf)?(\.(soft|poll))?\(|\bassert(\.\w+)?\(/g,
};

/** Per line, whether it is test code; strings are blanked before braces count. */
function testLines(f, lines) {
  if (!f.endsWith(".rs")) return lines.map(() => isTest(f));
  if (RUST_TEST_PATH.test(f)) return lines.map(() => true);
  if (lines.some((l) => CFG_TEST.exec(l)?.[1] === "!")) return lines.map(() => true);
  const mask = lines.map(() => false);
  for (let i = 0; i < lines.length; i++) {
    if (!CFG_TEST.test(lines[i])) continue;
    // The item ends at its balanced closing brace, or at `;` (`mod x;`).
    let depth = 0;
    let opened = false;
    for (; i < lines.length; i++) {
      mask[i] = true;
      const code = lines[i]
        .replace(/"(\\.|[^"\\])*"|'(\\.|[^'\\])'|\/\/.*/g, "")
        .split("");
      for (const c of code) {
        if (c === "{") {
          depth++;
          opened = true;
        } else if (c === "}") depth--;
      }
      if (opened ? depth <= 0 : /;\s*$/.test(lines[i])) break;
    }
  }
  return mask;
}

/** Test cases and assertions in the test code of `text` (null: no file). */
function testCounts(f, text) {
  const counts = { cases: 0, assertions: 0 };
  if (text === null || !isSource(f) || SELF.has(f)) return counts;
  const kind = f.endsWith(".rs") ? "rs" : "ts";
  if (kind === "ts" && !isTest(f)) return counts;
  const lines = text.split("\n");
  const mask = testLines(f, lines);
  lines.forEach((l, i) => {
    if (!mask[i] || /^\s*(\/\/|\*|\/\*)/.test(l)) return;
    counts.cases += [...l.matchAll(CASE[kind])].length;
    counts.assertions += [...l.matchAll(ASSERTION[kind])].length;
  });
  return counts;
}

const FLOOR_OPT_OUT = /\btest-floor: \S/;
const MUTANT_HIDDEN = /Stryker disable|\bmutants::skip\b/;
let floorFiles = 0;
// Old and new path of every changed file, renames paired; `-z` keeps a
// name git would quote as it is.
const pairs = [];
if (from) {
  const fields = git("diff", "-M", "--name-status", "-z", from).split("\0");
  for (let i = 0; i + 1 < fields.length; ) {
    const s = fields[i];
    const a = fields[i + 1];
    if (/^[RC]/.test(s)) {
      pairs.push([s.startsWith("R") ? fields[i + 1] : null, fields[i + 2]]);
      i += 3;
    } else {
      pairs.push(s === "D" ? [a, null] : s === "A" ? [null, a] : [a, a]);
      i += 2;
    }
  }
}
for (const f of added.keys())
  if (!pairs.some(([, n]) => n === f)) pairs.push([null, f]);
/** A file's text at the base, or null when it is not there. */
const show = (f) => {
  try {
    return git("show", `${from}:${f}`);
  } catch {
    return null;
  }
};
if (from) {
  const markers = (f) =>
    (added.get(f) ?? []).filter(([, l]) => FLOOR_OPT_OUT.test(l));
  let net = 0;
  const deleted = [];
  // TS test files the change touches, and what they hold together.
  let tsTests = 0;
  let tsCounted = 0;
  let selfTouched = false;
  for (const [o, n] of pairs) {
    if (!(o && isSource(o)) && !(n && isSource(n))) continue;
    // This script's own test holds the patterns as data and is not counted.
    if ([o, n].some((f) => f && SELF.has(f))) {
      selfTouched = true;
      continue;
    }
    const before =
      o && isSource(o) ? testCounts(o, show(o)) : { cases: 0, assertions: 0 };
    const after =
      n && existsSync(join(ROOT, n))
        ? testCounts(n, read(n))
        : { cases: 0, assertions: 0 };
    const held =
      before.cases + before.assertions + after.cases + after.assertions;
    if ([o, n].some((f) => f && !f.endsWith(".rs") && isTest(f))) {
      tsTests += 1;
      tsCounted += held;
    }
    if (held === 0) continue;
    floorFiles += 1;
    net += after.cases - before.cases;
    if (!n) {
      if (before.cases > 0) deleted.push([o, before.cases]);
      continue;
    }
    const lost = ["cases", "assertions"]
      .filter((k) => after[k] < before[k])
      .map((k) => `${before[k]} → ${after[k]} test ${k}`);
    if (lost.length && markers(n).length === 0)
      fail(
        "test-floor",
        n,
        `${lost.join(", ")}: keep what the removed ones checked, or add a \`// test-floor: <why>\` line saying why the bar holds`,
      );
  }
  if (tsTests > 0)
    requireSome(tsCounted, "test case or assertion in the changed TS tests");
  else if (selfTouched)
    console.log(
      "test-floor: the change touches no TS test but check-harness's own, which it does not count",
    );
  // A deleted file whose cases the change makes up elsewhere was moved.
  if (net < 0)
    for (const [o, cases] of deleted) {
      const named = [...added.keys()].some((f) =>
        markers(f).some(([, l]) => l.includes(basename(o))),
      );
      if (!named)
        fail(
          "test-floor",
          o,
          `deleted with ${cases} test cases that the change does not make up: restore them, or add a \`// test-floor: ${basename(o)} <why>\` line to a changed file`,
        );
    }
  for (const [f, lines] of added) {
    if (SELF.has(f) || !existsSync(join(ROOT, f))) continue;
    const fileLines = read(f).split("\n");
    for (const [n, l] of lines) {
      if (!MUTANT_HIDDEN.test(l)) continue;
      if (FLOOR_OPT_OUT.test(l) || FLOOR_OPT_OUT.test(fileLines[n - 2] ?? ""))
        continue;
      fail(
        "test-floor",
        `${f}:${n}`,
        "hides a mutant from `pnpm mutants`: add the assertion that kills it, or a `test-floor: <why>` comment on this line or the line above",
      );
    }
  }
} else if (all) {
  console.log("test-floor compares with a base: skipped under --all");
}

// --- existing tests the change alters (a list, not a finding) ---------------

/** A trace committed beside a Quint model: `<model>.<instance>.jsonl`. */
const isTrace = (f) => {
  const m = /^((?:.*\/)?[^/.]+)\.[^/]+\.jsonl$/.exec(f);
  return m !== null && (tracked.includes(`${m[1]}.qnt`) || show(`${m[1]}.qnt`) !== null);
};
/**
 * The lines the change removes or changes, per path at the base, each
 * `[line, text]`; a hunk's lengths are counted, so a removed line starting
 * with "-- " is never read as a header.
 */
function removedLines(paths) {
  const out = new Map();
  if (paths.length === 0) return out;
  const diff = git("diff", "-U0", "-M", "--text", ...PLAIN_DIFF, from, "--", ...paths);
  let file = null;
  let lineNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("-")) {
        if (file) out.get(file).push([lineNo, line.slice(1)]);
        lineNo += 1;
        oldLeft -= 1;
      } else if (line.startsWith("+")) newLeft -= 1;
      continue;
    }
    if (line.startsWith("--- ")) {
      file = line === "--- /dev/null" ? null : line.slice(6);
      if (file !== null && (!line.startsWith("--- a/") || !paths.includes(file)))
        throw new Error(`cannot read the diff header "${line}"`);
      if (file !== null && !out.has(file)) out.set(file, []);
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      lineNo = Number(hunk[1]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    }
  }
  return out;
}

/** A comment line, a block comment's first line included. */
const ANY_COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

/**
 * The tests, checks and model definitions around the removed lines of `o`:
 * a test (a function with a test attribute, an `it` / `test` call), a check
 * (a function in test code that asserts, panics or returns an `Err`), any
 * item of an expectation model, a Quint definition. Comment lines and
 * helpers that hold no expectation (drivers, generators, data) are left out.
 */
function alteredIn(o, shown, removed) {
  if (isTrace(o)) return [shown];
  const text = show(o) ?? "";
  const lines = text.split("\n");
  const names = [];
  // Lines outside any named item are named by the first of each run.
  let last = -2;
  const unnamed = (l) => {
    if (l !== last + 1) names.push(`${shown}:${l}`);
    last = l;
  };
  if (o.endsWith(".qnt")) {
    for (const [l, t] of removed) {
      if (t.trim() === "" || ANY_COMMENT_LINE.test(t)) continue;
      let def;
      for (let j = l - 1; j >= 0 && !def; j--)
        def = /^\s*(?:pure\s+)?(?:def|val|action|invariant|temporal|observation|run|const|var|type|module)\s+(\w+)/.exec(
          lines[j],
        )?.[1];
      if (def) names.push(`${shown}::${def}`);
      else unnamed(l);
    }
    return names;
  }
  const model = models.includes(o);
  const mask = testLines(o, lines);
  const lineOf = lineIndex(text);
  const rust = o.endsWith(".rs");
  const items = rust ? rustItems(text) : null;
  const spans = rust ? items.fns : tsCalls(text);
  const masked = rust ? maskRust(text) : null;
  // A Rust function holds an expectation when it is a test or a check.
  const expects = (fn) => {
    if (model) return true;
    let j = lineOf(fn.start) - 1;
    const above = [];
    const kept = (k) => items.attributes.has(k) || ANY_COMMENT_LINE.test(lines[k]);
    for (; j >= 0 && kept(j); j--) above.push(lines[j]);
    if (new RegExp(CASE.rs.source).test(above.join("\n"))) return true;
    const body = masked.slice(fn.open, fn.end + 1);
    return (
      new RegExp(ASSERTION.rs.source).test(body) ||
      /\bpanic!|\bErr\s*\(/.test(body)
    );
  };
  const title = (c) => {
    const arg = callArguments(text, c.open)?.[0] ?? "";
    return /^(["'`])([\s\S]*)\1$/.exec(arg)?.[2];
  };
  // An attribute line belongs to the function below it, past comments.
  const below = (i) => {
    let j = i;
    const kept = (k) => items?.attributes.has(k) || ANY_COMMENT_LINE.test(lines[k]);
    while (j < lines.length && kept(j)) j++;
    return j > i ? spans.find((s) => lineOf(s.start) === j) : undefined;
  };
  for (const [l, t] of removed) {
    // An import, a comment or a lone bracket states no expectation.
    if (
      !mask[l - 1] ||
      !/\w/.test(t) ||
      /^\s*(use|import)\b/.test(t) ||
      ANY_COMMENT_LINE.test(t)
    )
      continue;
    const at = lineOf.start(l - 1) + /^\s*/.exec(t)[0].length;
    const own =
      innermost(spans, at) ??
      spans.find((s) => lineOf(s.start) === l - 1) ??
      below(l - 1);
    // Outside a test, an expectation model's items and a TS assertion count.
    const asserts = !rust && new RegExp(ASSERTION.ts.source).test(t);
    if (!own || (!rust && own.suite)) {
      if (model || asserts) unnamed(l);
      continue;
    }
    if (rust) {
      if (expects(own)) names.push(`${shown}::${own.name}`);
      continue;
    }
    const titles = spans
      .filter((c) => c === own || (c.start < own.start && own.start < c.end))
      .sort((a, b) => a.start - b.start)
      .map(title)
      .filter((x) => x !== undefined);
    if (titles.length) names.push(`${shown}::${titles.join(" > ")}`);
    else unnamed(l);
  }
  return names;
}

const altered = new Set();
if (from) {
  const listed = pairs.filter(
    ([o, n]) =>
      o &&
      ![o, n].some((f) => f && SELF.has(f)) &&
      (o.endsWith(".qnt") || isTrace(o) || (isSource(o) && isTest(o))),
  );
  const removed = removedLines([...new Set(listed.flat().filter(Boolean))]);
  for (const [o, n] of listed) {
    const lines = removed.get(o) ?? [];
    if (lines.length === 0) continue;
    for (const name of alteredIn(o, n && existsSync(join(ROOT, n)) ? n : o, lines))
      altered.add(name);
  }
  // Each is the user's decision, even when every check passes
  // (navara-verify, "Reviewing a change").
  if (altered.size)
    console.error(
      `check-harness: existing tests changed since the base (each a spec change for the user to decide, or say why it is not): ${[...altered].join(", ")}`,
    );
}

for (const f of failures) console.log(f);
const scope = from
  ? `change since ${option("--base") ? `${option("--base")} (merge base ${from.slice(0, 9)})` : from.slice(0, 9)}`
  : all
    ? "all files"
    : "repository-wide only";
const counts = `${sources.length} source files, ${oracleModules} oracle modules, ${models.length} expectation models, ${changed.length} files under the change checks, ${specTests} tests under spec-header, ${labelLines} lines under user-label, ${floorFiles} test files under test-floor${from ? `, ${altered.size} existing tests changed` : ""}`;
console.log(
  failures.length === 0
    ? `harness checks passed (${scope}; ${counts})`
    : `${failures.length} harness check(s) failed (${scope}; ${counts})`,
);
process.exit(failures.length === 0 ? 0 : 1);
