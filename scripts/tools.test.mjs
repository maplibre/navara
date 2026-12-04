// node --test scripts/tools.test.mjs
//
// tools.mjs runs on a temporary checkout with a fake `cargo` and fake tool
// binaries on a PATH that holds nothing else, so nothing is installed.
//
// Faults planted by hand in tools.mjs, one at a time, each caught by the
// test named:
// The table and Cargo.lock
//   a sub-table header, the table given twice (a dotted key, then the
//   header, included), an entry given twice, a value that is not a plain
//   string, a line in the table that is no key: accepted -> "a table it
//   cannot read exits 2 and names the line" (5);
//   the dotted form under [workspace.metadata] not read, a comment after the
//   value kept in it, quoted keys not read -> "the table is read in every
//   form of TOML that writes it" (3);
//   a non-exact version accepted, wasm-bindgen-cli accepted in the table,
//   no table accepted, Cargo.lock with two or no wasm-bindgen accepted, a
//   missing Cargo.lock accepted -> "exits 2 on a table or Cargo.lock it
//   cannot use" (6).
// list
//   the table order or wasm-bindgen-cli's place changed, a separator other
//   than ", ", names ignored, an unknown name or an option accepted, an
//   unknown command run -> "list prints the install-action form ..." and
//   "exits 2 on a usage error" (6).
// check
//   ENOENT read as installed, cargo's "no such command" read as installed,
//   `cargo-<sub> --version` run directly instead of `cargo <sub> --version`,
//   another version accepted, the `cargo install --list` fallback dropped,
//   the fallback used before the binary's own version, "cannot be read" read
//   as a match, the finding's place (Cargo.lock for wasm-bindgen-cli) or its
//   install command changed, exit 0 with a finding -> "check exits 0 when
//   every tool matches ...", "check names each missing or mismatched tool
//   ..." and "a binary that prints no version ..." (10).
// install
//   a matching tool installed again, no check after installing (exit 0
//   while a tool still differs), a failed cargo install going on to the next
//   tool -> "install runs cargo install ..." and "a failed cargo install
//   exits 2 ..." (3).
// requireTool and chromePaths
//   a required missing tool exiting 1 or without its hint, an optional one
//   exiting or returning a path, `paths` tried after PATH or not at all, a
//   file without the execute bit taken as the tool, a call without a hint
//   accepted, a platform's Chrome path changed -> "requireTool ..." and
//   "chromePaths names ..." (9).
// 42 faults, all caught; the two missed at first (a sub-table after the
// table, the fallback before the binary's version) made the tests stricter. The
// main-module guard is checked by entry-guard.test.mjs.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { chromePaths, lockedVersion, readToolTable } from "./tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const TOML = [
  "[workspace]",
  'members = ["crates/*"]',
  "",
  "[workspace.metadata.tools]",
  'cargo-mk = "1.0.0"',
  'plain = "2.0.0" # a comment',
  'silent = "3.0.0"',
  "",
].join("\n");
const lock = (...versions) =>
  [
    "version = 4",
    "",
    "[[package]]",
    'name = "serde"',
    'version = "9.9.9"',
    ...versions.flatMap((v) => ["", "[[package]]", 'name = "wasm-bindgen"', `version = "${v}"`, 'source = "registry+https://github.com/rust-lang/crates.io-index"']),
    "",
  ].join("\n");

// A tool binary: `<name> <version>` for --version. A cargo subcommand prints
// it only when called as cargo calls it (`cargo-<sub> <sub> --version`); a
// silent one prints no version.
function toolScript(name, version, silent) {
  const sub = /^cargo-(.+)$/.exec(name)?.[1] ?? null;
  return `#!/usr/bin/env node
const a = process.argv.slice(2);
if (${silent ? "true" : "false"}) { console.error("error: Unrecognized option"); process.exit(1); }
if (${JSON.stringify(sub)} !== null && a[0] !== ${JSON.stringify(sub)}) { console.error("Command does not match spec"); process.exit(1); }
console.log(${JSON.stringify(`${name} ${version}`)});
`;
}

// cargo: `install --list` from cargo-list.json, `install --locked <c>@<v>`
// writes the tool (unless FAKE_INSTALL_FAIL or FAKE_INSTALL_NOOP names it),
// `<sub> ...` runs bin/cargo-<sub> like cargo does. Every call is logged.
const FAKE_CARGO = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
${toolScript.toString()}
const args = process.argv.slice(2);
const bin = __dirname;
const listFile = path.join(bin, "..", "cargo-list.json");
const list = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, "utf8")) : {};
fs.appendFileSync(path.join(bin, "..", "cargo.log"), JSON.stringify(args) + "\\n");
if (args[0] === "install" && args[1] === "--list") {
  for (const [n, v] of Object.entries(list)) console.log(n + " v" + v + ":\\n    " + n);
  process.exit(0);
}
if (args[0] === "install") {
  const [name, version] = args.at(-1).split("@");
  if (process.env.FAKE_INSTALL_FAIL === name) { console.error("error: could not compile"); process.exit(101); }
  if (process.env.FAKE_INSTALL_NOOP === name) process.exit(0);
  const file = path.join(bin, name === "wasm-bindgen-cli" ? "wasm-bindgen" : name);
  fs.writeFileSync(file, toolScript(name, version, false));
  fs.chmodSync(file, 0o755);
  list[name] = version;
  fs.writeFileSync(listFile, JSON.stringify(list));
  process.exit(0);
}
const sub = path.join(bin, "cargo-" + args[0]);
if (!fs.existsSync(sub)) { console.error("error: no such command: \`" + args[0] + "\`"); process.exit(101); }
const r = spawnSync(sub, args, { encoding: "utf8" });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exit(r.status);
`;

/**
 * A checkout with tools.mjs, `files` over Cargo.toml and Cargo.lock, and a
 * bin directory holding node, the fake cargo and `tools` (name: version, or
 * { version, silent }); `cargoList` is what `cargo install --list` reports.
 */
function checkout(t, { files = {}, tools = {}, cargoList = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text, mode) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (mode) chmodSync(join(root, path), mode);
  };
  for (const [p, text] of Object.entries({ "Cargo.toml": TOML, "Cargo.lock": lock("0.2.127"), ...files }))
    if (text !== null) write(p, text);
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(HERE, "tools.mjs"), join(root, "scripts/tools.mjs"));
  mkdirSync(join(root, "bin"));
  symlinkSync(process.execPath, join(root, "bin/node"));
  write("bin/cargo", FAKE_CARGO, 0o755);
  for (const [name, v] of Object.entries(tools)) {
    const { version, silent } = typeof v === "string" ? { version: v } : v;
    write(`bin/${name}`, toolScript(name, version, silent), 0o755);
  }
  write("cargo-list.json", JSON.stringify(cargoList));
  const run = (args, env = {}) => {
    rmSync(join(root, "cargo.log"), { force: true });
    const r = spawnSync(process.execPath, [join(root, "scripts/tools.mjs"), ...args], {
      cwd: root,
      encoding: "utf8",
      env: { HOME: root, PATH: join(root, "bin"), ...env },
    });
    let calls = [];
    try {
      calls = readFileSync(join(root, "cargo.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      // no cargo call
    }
    return { status: r.status, out: r.stdout, err: r.stderr, calls };
  };
  return { root, write, run };
}

const ALL = { "cargo-mk": "1.0.0", plain: "2.0.0", silent: { version: "3.0.0", silent: true }, "wasm-bindgen": "0.2.127" };

// --- the table and Cargo.lock ---------------------------------------------------------

test("the table is read in every form of TOML that writes it", () => {
  const { tools, unreadable, present } = readToolTable(
    [
      "\uFEFF[workspace]",
      'members = ["crates/*"] # [workspace.metadata.tools] in a comment',
      "[ workspace . metadata . tools ]",
      '"quoted" = "2.0.0"  # after the value', // 4
      "'single' = \"3.0.0\"", // 5
      "[package.metadata.tools]",
      'other = "4.0.0"',
      "",
    ].join("\r\n"),
  );
  assert.equal(present, true);
  assert.deepEqual(unreadable, []);
  assert.deepEqual(tools, [
    { name: "quoted", version: "2.0.0", line: 4 },
    { name: "single", version: "3.0.0", line: 5 },
  ]);
  // A dotted key under a parent table defines the same table.
  assert.deepEqual(readToolTable('[workspace.metadata]\ntools.dotted = "1.0.0"\n'), {
    tools: [{ name: "dotted", version: "1.0.0", line: 2 }],
    unreadable: [],
    present: true,
  });
  assert.deepEqual(readToolTable('[workspace]\nmembers = []\n'), { tools: [], unreadable: [], present: false });
});

test("a table it cannot read exits 2 and names the line", (t) => {
  for (const [what, table, line] of [
    ["a sub-table", '[workspace.metadata.tools.b]\nversion = "1.0.0"\n', "4, 5"],
    ["the table twice", '[workspace.metadata.tools]\na = "1.0.0"\n[workspace.metadata.tools]\nb = "1.0.0"\n', "6"],
    ["a dotted key, then the header", '[workspace.metadata]\ntools.a = "1.0.0"\n[workspace.metadata.tools]\nb = "1.0.0"\n', "6"],
    ["an entry twice", '[workspace.metadata.tools]\na = "1.0.0"\na = "2.0.0"\n', "6"],
    ["an inline table", '[workspace.metadata.tools]\na = { version = "1.0.0" }\n', "5"],
    ["a line that is no key", '[workspace.metadata.tools]\na = "1.0.0"\n"b"\n', "6"],
  ]) {
    const { run } = checkout(t, { files: { "Cargo.toml": `[workspace]\nmembers = []\n\n${table}` } });
    const r = run(["list"]);
    assert.equal(r.status, 2, what);
    assert.match(r.err, new RegExp(`^tools: cannot read Cargo\\.toml:${line} of \\[workspace\\.metadata\\.tools\\]`, "m"), what);
    assert.equal(r.out, "", what);
  }
});

test("exits 2 on a table or Cargo.lock it cannot use", (t) => {
  for (const [what, files, pattern] of [
    ["a range", { "Cargo.toml": '[workspace.metadata.tools]\na = "^1.0"\n' }, /Cargo\.toml:2 a = "\^1\.0" is not an exact version/],
    ["wasm-bindgen-cli in the table", { "Cargo.toml": '[workspace.metadata.tools]\nwasm-bindgen-cli = "0.2.1"\n' }, /Cargo\.toml:2 wasm-bindgen-cli takes the version Cargo\.lock gives wasm-bindgen/],
    ["no table", { "Cargo.toml": "[workspace]\nmembers = []\n" }, /Cargo\.toml has no \[workspace\.metadata\.tools\]/],
    ["two wasm-bindgen", { "Cargo.lock": lock("0.2.1", "0.2.2") }, /Cargo\.lock holds 2 versions of wasm-bindgen \(0\.2\.1, 0\.2\.2\)/],
    ["no wasm-bindgen", { "Cargo.lock": lock() }, /Cargo\.lock holds no wasm-bindgen/],
    ["no Cargo.lock", { "Cargo.lock": null }, /Cargo\.lock is missing/],
  ]) {
    const { run } = checkout(t, { files });
    const r = run(["check"]);
    assert.equal(r.status, 2, what);
    assert.match(r.err, pattern, what);
    assert.deepEqual(r.calls, [], what);
  }
  assert.deepEqual(lockedVersion(lock("0.2.127"), "wasm-bindgen"), { version: "0.2.127", line: 9 });
});

// --- list ------------------------------------------------------------------------------

test("list prints the install-action form: the table's tools in order, then wasm-bindgen-cli", (t) => {
  const { run } = checkout(t);
  const all = run(["list"]);
  assert.equal(all.status, 0, all.err);
  assert.equal(all.out, "cargo-mk@1.0.0, plain@2.0.0, silent@3.0.0, wasm-bindgen-cli@0.2.127\n");
  const named = run(["list", "wasm-bindgen-cli", "plain"]);
  assert.equal(named.out, "plain@2.0.0, wasm-bindgen-cli@0.2.127\n");
  assert.deepEqual(named.calls, []);
});

test("exits 2 on a usage error: no command, another command, an option, an unknown tool", (t) => {
  const { run } = checkout(t);
  for (const [args, pattern] of [
    [[], /^tools: usage: /m],
    [["lsit"], /^tools: usage: /m],
    [["list", "--all"], /^tools: unknown option --all$/m],
    [["install", "nope", "plain"], /^tools: not in \[workspace\.metadata\.tools\] or Cargo\.lock: nope \(the tools: cargo-mk, plain, silent, wasm-bindgen-cli\)$/m],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.err, pattern, args.join(" "));
    assert.equal(r.out, "", args.join(" "));
    assert.deepEqual(r.calls, [], args.join(" "));
  }
});

// --- check -----------------------------------------------------------------------------

test("check exits 0 when every tool matches, asking cargo for its subcommands", (t) => {
  const { run } = checkout(t, { tools: ALL, cargoList: { silent: "3.0.0" } });
  const r = run(["check"]);
  assert.equal(r.status, 0, r.out + r.err);
  assert.equal(r.out, "");
  assert.match(r.err, /^tools: 4 checked, 0 missing or of another version$/m);
  assert.deepEqual(r.calls.filter((c) => c[0] === "mk"), [["mk", "--version"]]);
});

test("check names each missing or mismatched tool where its version is written, with the install command", (t) => {
  const { run } = checkout(t, { tools: { plain: "2.0.1", "wasm-bindgen": "0.2.126" } });
  const r = run(["check"]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(r.out.trim().split("\n"), [
    "tools Cargo.toml:5 cargo-mk@1.0.0 is not installed: cargo install --locked cargo-mk@1.0.0",
    "tools Cargo.toml:6 plain@2.0.0 is wanted, 2.0.1 is installed: cargo install --locked plain@2.0.0",
    "tools Cargo.toml:7 silent@3.0.0 is not installed: cargo install --locked silent@3.0.0",
    "tools Cargo.lock:9 wasm-bindgen-cli@0.2.127 is wanted, 0.2.126 is installed: cargo install --locked wasm-bindgen-cli@0.2.127",
  ]);
  assert.match(r.err, /^tools: 4 checked, 4 missing or of another version$/m);
  const named = run(["check", "plain"]);
  assert.equal(named.status, 1);
  assert.equal(named.out.trim().split("\n").length, 1);
});

test("a binary that prints no version is taken at the version cargo install recorded, or reported", (t) => {
  const { run } = checkout(t, {
    tools: { ...ALL, plain: { version: "2.0.0", silent: true } },
    cargoList: { "cargo-mk": "0.9.0", plain: "1.0.0", silent: "3.0.0" },
  });
  const r = run(["check"]);
  assert.equal(r.status, 1, r.out + r.err);
  // A version the binary prints wins over cargo's record (cargo-mk's 0.9.0).
  assert.equal(r.out, "tools Cargo.toml:6 plain@2.0.0 is wanted, 1.0.0 is installed: cargo install --locked plain@2.0.0\n");
  const { run: run2 } = checkout(t, { tools: ALL });
  const unknown = run2(["check", "silent"]);
  assert.equal(unknown.status, 1);
  assert.equal(unknown.out, "tools Cargo.toml:7 silent@3.0.0 is installed, but its version cannot be read: cargo install --locked silent@3.0.0\n");
});

// --- install ---------------------------------------------------------------------------

test("install runs cargo install for the missing or mismatched tools only, then checks again", (t) => {
  const { run } = checkout(t, { tools: { "cargo-mk": "1.0.0", plain: "1.0.0" } });
  const named = run(["install", "plain", "cargo-mk"]);
  assert.equal(named.status, 0, named.out + named.err);
  assert.deepEqual(named.calls.filter((c) => c[0] === "install" && c[1] !== "--list"), [["install", "--locked", "plain@2.0.0"]]);
  assert.match(named.err, /^tools: 2 checked, 0 missing or of another version$/m);
  const all = run(["install"]);
  assert.equal(all.status, 0, all.out + all.err);
  assert.deepEqual(
    all.calls.filter((c) => c[0] === "install" && c[1] !== "--list").map((c) => c[2]),
    ["silent@3.0.0", "wasm-bindgen-cli@0.2.127"],
  );
  // Installed by cargo, so cargo's record gives silent's version.
  assert.deepEqual(run(["install"]).calls.filter((c) => c[0] === "install" && c[1] !== "--list"), []);
});

test("a failed cargo install exits 2 at once; one that leaves another version exits 1", (t) => {
  const { run } = checkout(t);
  const failed = run(["install"], { FAKE_INSTALL_FAIL: "cargo-mk" });
  assert.equal(failed.status, 2, failed.out + failed.err);
  assert.match(failed.err, /^tools: cargo install --locked cargo-mk@1\.0\.0 failed \(exit 101\)$/m);
  assert.deepEqual(failed.calls.filter((c) => c[0] === "install" && c[1] !== "--list").map((c) => c[2]), ["cargo-mk@1.0.0"]);
  const kept = run(["install", "plain"], { FAKE_INSTALL_NOOP: "plain" });
  assert.equal(kept.status, 1, kept.out + kept.err);
  assert.match(kept.out, /^tools Cargo\.toml:6 plain@2\.0\.0 is not installed/m);
});

// --- requireTool and chromePaths -------------------------------------------------------------

/** Runs `code` as an .mjs beside tools.mjs in the checkout. */
function requireIn(t, code, { files = {} } = {}) {
  const { root, write } = checkout(t, { files });
  write("scripts/use.mjs", `import { requireTool } from "./tools.mjs";\n${code}\n`);
  const r = spawnSync(process.execPath, [join(root, "scripts/use.mjs")], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: [join(root, "bin"), join(root, "more")].join(":") },
  });
  return { root, status: r.status, out: r.stdout, err: r.stderr };
}

test("requireTool returns the tool's path, exits 2 with the hint for a missing required one, null for an optional one", (t) => {
  const found = requireIn(t, 'console.log(requireTool("cargo", { install: "x" }));');
  assert.equal(found.status, 0, found.err);
  assert.equal(found.out, `${join(found.root, "bin/cargo")}\n`);
  const missing = requireIn(t, 'requireTool("ffmpeg", { install: "brew install ffmpeg" });\nconsole.log("went on");');
  assert.equal(missing.status, 2);
  assert.equal(missing.err, "ffmpeg is missing: brew install ffmpeg\n");
  assert.equal(missing.out, "");
  const optional = requireIn(t, 'console.log(requireTool("ffmpeg", { install: "x", optional: true }));');
  assert.equal(optional.status, 0, optional.err);
  assert.equal(optional.out, "null\n");
  const noHint = requireIn(t, 'requireTool("ffmpeg");');
  assert.notEqual(noHint.status, 0);
  assert.match(noHint.err, /ffmpeg: requireTool needs an install hint/);
});

test("requireTool tries `paths` before PATH, and only files it may execute", (t) => {
  const files = { "app/chrome": "#!/bin/sh\n", "more/plain-file": "not executable\n" };
  const r = requireIn(
    t,
    [
      'import { chmodSync } from "node:fs";',
      'chmodSync("app/chrome", 0o755);',
      'console.log(requireTool("cargo", { install: "x", paths: ["app/missing", "app/chrome"] }));',
      'console.log(requireTool("plain-file", { install: "x", optional: true }));',
    ].join("\n"),
    { files },
  );
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out.trim().split("\n"), ["app/chrome", "null"]);
});

test("chromePaths names where Playwright's chrome channel looks", () => {
  assert.deepEqual(chromePaths("darwin"), ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]);
  assert.deepEqual(chromePaths("linux"), ["/opt/google/chrome/chrome"]);
  assert.deepEqual(chromePaths("win32", { LOCALAPPDATA: "L", PROGRAMFILES: "P" }), [
    join("L", "Google", "Chrome", "Application", "chrome.exe"),
    join("P", "Google", "Chrome", "Application", "chrome.exe"),
  ]);
  assert.deepEqual(chromePaths("aix"), []);
});
