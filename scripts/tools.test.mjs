// node --test scripts/tools.test.mjs
//
// tools.mjs runs on a temporary checkout with a fake `cargo`, a cargo home
// and fake tool binaries, on a PATH that holds nothing else, so nothing is
// installed.
//
// Faults planted by hand in tools.mjs, one at a time, each caught by the
// test named. Those of tools.json, require and install's failures were
// planted against the current code; the others when the code they break was
// written, as it is now.
// tools.json and Cargo.lock (19 faults)
//   JSON errors not turned into a reason, another top-level key, another
//   field, a field of another type or empty, a name that is no tool name, a
//   name in both sections, an inexact version, wasm-bindgen-cli in the file
//   accepted -> "a tools.json it cannot read exits 2 and says why" (8); a
//   name's line looked up from the top of the file -> "tools.json is read
//   with each tool's fields and the line of its name ..."; Cargo.lock with
//   two or no wasm-bindgen, a missing Cargo.lock accepted -> the same test
//   (3); Cargo.lock read for every command -> "a command without
//   wasm-bindgen-cli does not read Cargo.lock"; and in list, the order or
//   wasm-bindgen-cli's place changed, a separator other than ", ", names
//   ignored, an unknown name or an option accepted, an unknown command run
//   -> "list prints the install-action form ..." and "exits 2 on a usage
//   error" (6).
// check (15 faults)
//   a missing binary taken as installed, another version accepted, the
//   finding's place (Cargo.lock for wasm-bindgen-cli) or its install command
//   changed, exit 0 with a finding -> "check names each missing or
//   mismatched tool ..." (5); a subcommand asked through the `cargo` proxy
//   -> "check exits 0 when every tool matches, running each binary itself
//   ..."; the first x.y.z of stdout taken -> "the version is the tool's own
//   line ..."; cargo's record dropped, taken before the version a binary
//   prints, or taken for a binary that is not cargo's, an unreadable version
//   read as a match -> "cargo's record stands for a binary that prints no
//   version only when that binary is cargo's" (4); a shadowed tool reported
//   as cargo-fixable, the shadow's fix naming the wrong directory -> it and
//   "a binary that runs ahead of cargo's on PATH ..." (2); cargo's bin not
//   searched first for a subcommand off PATH -> "a tool cargo would install
//   off PATH is reported, not installed"; the install root searched for a
//   cargo subcommand -> "a cargo subcommand is checked where cargo runs it".
// install (5 faults)
//   a matching tool installed again -> "install runs cargo install ...";
//   install run for a tool cargo cannot fix -> "a binary that runs ahead of
//   cargo's ..." and "a tool cargo would install off PATH ..."; no lookup
//   after cargo install -> "install looks the tool up again ..."; stopping at
//   the first failed cargo install, a failed one exiting 1 -> "a failed
//   cargo install is reported, every other tool is still installed ..." (2).
// requireTool, require and chromePaths (15 faults)
//   the hint not tools.json's, a name tools.json lacks given a made-up hint,
//   a missing required tool exiting 1, an optional one exiting or returning
//   a path -> "requireTool returns a system tool's path ..." and "requireTool
//   throws for a name tools.json does not hold ..." (5); a directory or a
//   file without the execute bit taken, `paths` not tried, PATH searched
//   besides them -> "requireTool takes only regular files it may execute
//   ..." (4); require ignoring --optional, accepting other flags, not
//   printing the path -> "require prints a system tool's path ..." (3); a
//   platform's Chrome path changed -> "chromePaths names ..."; the guard
//   throwing on an argv[1] that is no path -> "importing tools.mjs does not
//   read argv[1] ...".
// toolchain (11 faults)
//   indented keys, a tab before =, single quotes, an array across lines not
//   read, another key, a key given twice, another table, a value of the
//   other type or an unpinned channel accepted, lists printed
//   space-separated -> "the toolchain is read in every spelling TOML allows
//   ..." (10); a legacy rust-toolchain file beside accepted -> "toolchain
//   exits 2 when a legacy rust-toolchain file is beside ...".
// The key scan and require's exit codes (12 faults, planted against the
// current code)
//   a key given twice accepted, at the top level only, inside sections
//   only; a string's escapes not skipped; wasm-bindgen-cli accepted by the
//   reader -> "a tools.json it cannot read exits 2 and says why" (5); lines
//   counted from 0, a key's line looked up without its path -> it and
//   "tools.json is read with each tool's fields ..." (2); every string taken
//   as a key -> "tools.json is read ..." (a value equal to a key); require
//   exiting 1 for a missing optional tool, or 2 without the hint -> "require
//   prints a system tool's path ..." (2); requireTool ignoring `root` ->
//   "requireTool returns a system tool's path ..."; require exiting through
//   requireTool -> "main returns require's exit code instead of exiting".
// The main-module guard is checked by entry-guard.test.mjs.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { chromePaths, lockedVersion, readToolchain, readToolsJson } from "./tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// cargo-mk, plain and silent on lines 3, 4 and 5.
const TOOLS = `{
  "cargo": {
    "cargo-mk": { "version": "1.0.0", "for": "a cargo subcommand" },
    "plain": { "version": "2.0.0", "for": "a binary" },
    "silent": { "version": "3.0.0", "for": "a binary without --version" }
  },
  "system": {
    "tool-a": { "install": "brew install tool-a", "for": "a script" },
    "chrome": { "install": "install Google Chrome", "for": "screenshots" }
  }
}
`;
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

// A tool binary. It prints `<name> <version>` for --version: a cargo
// subcommand only when called as cargo calls it (`cargo-<sub> <sub>
// --version`), a silent one never, after `prefix` when one is given.
function toolScript(name, version, { silent = false, prefix = null } = {}) {
  const sub = /^cargo-(.+)$/.exec(name)?.[1] ?? null;
  return `#!/usr/bin/env node
const a = process.argv.slice(2);
if (${silent ? "true" : "false"}) { console.error("error: Unrecognized option"); process.exit(1); }
if (${JSON.stringify(sub)} !== null && a[0] !== ${JSON.stringify(sub)}) { console.error("Command does not match spec"); process.exit(1); }
if (${JSON.stringify(prefix)} !== null) console.log(${JSON.stringify(prefix)});
console.log(${JSON.stringify(`${name} ${version}`)});
`;
}

// cargo: `install --list` reports cargo-list.json; `install --locked <c>@<v>`
// writes the tool into $CARGO_INSTALL_ROOT/bin, else $CARGO_HOME/bin (or
// FAKE_INSTALL_DIR, standing for install.root in a cargo config) and records
// it, unless FAKE_INSTALL_FAIL or FAKE_INSTALL_NOOP names it; `<sub> ...` runs
// cargo-<sub> from $CARGO_HOME/bin or PATH as cargo does, after the line a
// rustup proxy prints on stderr while it installs a toolchain. Every call is
// logged.
const FAKE_CARGO = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
${toolScript.toString()}
const args = process.argv.slice(2);
const root = path.join(__dirname, "..");
const home = path.join(process.env.CARGO_HOME, "bin");
const listFile = path.join(root, "cargo-list.json");
const list = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, "utf8")) : {};
fs.appendFileSync(path.join(root, "cargo.log"), JSON.stringify(args) + "\\n");
if (args[0] === "install" && args[1] === "--list") {
  for (const [n, v] of Object.entries(list)) console.log(n + " v" + v + ":\\n    " + n);
  process.exit(0);
}
if (args[0] === "install") {
  const [name, version] = args.at(-1).split("@");
  if (process.env.FAKE_INSTALL_FAIL === name) { console.error("error: could not compile"); process.exit(101); }
  if (process.env.FAKE_INSTALL_NOOP === name) process.exit(0);
  const into = process.env.FAKE_INSTALL_DIR || (process.env.CARGO_INSTALL_ROOT ? path.join(process.env.CARGO_INSTALL_ROOT, "bin") : home);
  fs.mkdirSync(into, { recursive: true });
  const file = path.join(into, name === "wasm-bindgen-cli" ? "wasm-bindgen" : name);
  fs.writeFileSync(file, toolScript(name, version));
  fs.chmodSync(file, 0o755);
  list[name] = version;
  fs.writeFileSync(listFile, JSON.stringify(list));
  process.exit(0);
}
console.error("info: syncing channel updates for '1.99.1-aarch64-apple-darwin'");
const dirs = process.env.PATH.split(path.delimiter);
if (!dirs.includes(home)) dirs.unshift(home);
const sub = dirs.map((d) => path.join(d, "cargo-" + args[0])).find((f) => fs.existsSync(f));
if (!sub) { console.error("error: no such command: \`" + args[0] + "\`"); process.exit(101); }
const r = spawnSync(sub, args, { encoding: "utf8" });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exit(r.status);
`;

/**
 * A checkout with tools.mjs, `files` over tools.json and Cargo.lock, a bin
 * directory holding node and the fake cargo, and a cargo home. `tools` maps a
 * binary to its version, or to `{ version, silent, prefix, at, record }`:
 * `at: "cargo"` (the default) puts it in the cargo home's bin and records it
 * for `cargo install --list` (at `record` when given, not at all when null), `at: "path"` in bin.
 * PATH is bin, then the cargo home's bin; `cargoFirst` turns that round and
 * `cargoOffPath` leaves the cargo home's bin out.
 */
function checkout(t, { files = {}, tools = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text, mode) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (mode) chmodSync(join(root, path), mode);
  };
  for (const [p, text] of Object.entries({ "tools.json": TOOLS, "Cargo.lock": lock("0.2.127"), ...files }))
    if (text !== null) write(p, text);
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(HERE, "tools.mjs"), join(root, "scripts/tools.mjs"));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "cargo-home/bin"), { recursive: true });
  symlinkSync(process.execPath, join(root, "bin/node"));
  write("bin/cargo", FAKE_CARGO, 0o755);
  const list = {};
  for (const [name, v] of Object.entries(tools)) {
    const { version, at = "cargo", record, ...options } = typeof v === "string" ? { version: v } : v;
    write(`${at === "cargo" ? "cargo-home/bin" : "bin"}/${name}`, toolScript(name, version, options), 0o755);
    if (at === "cargo" && record !== null) list[name === "wasm-bindgen" ? "wasm-bindgen-cli" : name] = record ?? version;
  }
  write("cargo-list.json", JSON.stringify(list));
  const run = (args, { env = {}, cargoFirst = false, cargoOffPath = false } = {}) => {
    rmSync(join(root, "cargo.log"), { force: true });
    const dirs = [join(root, "bin"), join(root, "cargo-home/bin")];
    if (cargoFirst) dirs.reverse();
    if (cargoOffPath) dirs.splice(dirs.indexOf(join(root, "cargo-home/bin")), 1);
    const r = spawnSync(process.execPath, [join(root, "scripts/tools.mjs"), ...args], {
      cwd: root,
      encoding: "utf8",
      env: { HOME: root, CARGO_HOME: join(root, "cargo-home"), PATH: dirs.join(":"), ...env },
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
const installs = (calls) => calls.filter((c) => c[0] === "install" && c[1] !== "--list").map((c) => c[2]);

// --- tools.json and Cargo.lock --------------------------------------------------------

test("tools.json is read with each tool's fields and the line of its name, in any JSON layout", () => {
  const read = readToolsJson(TOOLS);
  assert.deepEqual(read.cargo.map((t) => [t.name, t.version, t.line]), [["cargo-mk", "1.0.0", 3], ["plain", "2.0.0", 4], ["silent", "3.0.0", 5]]);
  assert.deepEqual(read.system.map((t) => [t.name, t.install, t.line]), [["tool-a", "brew install tool-a", 8], ["chrome", "install Google Chrome", 9]]);
  // Another layout: one key per line, the system section first.
  const spread = JSON.stringify({ system: { "tool-a": { for: "x", install: "y" } }, cargo: { plain: { version: "2.0.0", for: "z" } } }, null, 2);
  const other = readToolsJson(spread);
  assert.deepEqual(other.cargo.map((t) => [t.name, t.line]), [["plain", 9]]);
  assert.deepEqual(other.system.map((t) => [t.name, t.line]), [["tool-a", 3]]);
  assert.deepEqual(readToolsJson('{ "cargo": {}, "system": {} }'), { cargo: [], system: [] });
  // A name's line is looked up within its section: "for" is a field of every
  // entry before the cargo tool of that name.
  const named = readToolsJson('{\n  "system": { "a": { "install": "x", "for": "y" } },\n  "cargo": {\n    "for": { "version": "1.0.0", "for": "z" }\n  }\n}');
  assert.deepEqual(named.cargo.map((t) => [t.name, t.line]), [["for", 4]]);
  // A value is no key: one equal to another value or to a key is no repeat.
  const values = readToolsJson('{ "cargo": {}, "system": { "a": { "install": "for", "for": "for" } } }');
  assert.deepEqual(values.system.map((t) => [t.name, t.install, t.for]), [["a", "for", "for"]]);
});

test("a tools.json it cannot read exits 2 and says why", (t) => {
  const cargo = (entry) => JSON.stringify({ cargo: { plain: entry }, system: {} });
  for (const [what, text, pattern] of [
    ["not JSON (a trailing comma)", '{ "cargo": {}, "system": {}, }', /tools\.json is not JSON: /],
    ["an array", "[]", /tools\.json holds an object with "cargo" and "system", and nothing else/],
    ["another top-level key", '{ "cargo": {}, "system": {}, "npm": {} }', /and nothing else/],
    ["no system", '{ "cargo": {} }', /and nothing else/],
    ["cargo not an object", '{ "cargo": [], "system": {} }', /"cargo" is not an object/],
    ["a field missing", cargo({ version: "2.0.0" }), /cargo\.plain holds "version" and "for", each a non-empty string, and nothing else/],
    ["another field", cargo({ version: "2.0.0", for: "x", git: "y" }), /cargo\.plain holds "version" and "for"/],
    ["a number for a version", cargo({ version: 2, for: "x" }), /cargo\.plain holds "version" and "for"/],
    ["an empty field", cargo({ version: "2.0.0", for: " " }), /cargo\.plain holds "version" and "for"/],
    ["a system tool without its hint", '{ "cargo": {}, "system": { "a": { "for": "x" } } }', /system\.a holds "install" and "for"/],
    ["a name that is no tool name", '{ "cargo": {}, "system": { "a b": { "install": "x", "for": "y" } } }', /system\.a b is not a tool name/],
    ["a name in both", '{ "cargo": { "a": { "version": "1.0.0", "for": "x" } }, "system": { "a": { "install": "x", "for": "y" } } }', /a is in both "cargo" and "system"/],
    ["wasm-bindgen-cli", '{ "cargo": {\n "wasm-bindgen-cli": { "version": "0.2.1", "for": "x" } }, "system": {} }', / tools\.json:2 wasm-bindgen-cli takes the version Cargo\.lock gives wasm-bindgen: remove it$/],
    ["a byte order mark", '\uFEFF{ "cargo": {}, "system": {} }', /tools\.json is not JSON: /],
    // JSON.parse keeps the last of a key given twice; the first would go unread.
    ["a top-level key twice", '{\n "cargo": {},\n "system": {},\n "cargo": {}\n}', / tools\.json:4 repeats the key "cargo"$/],
    ["a tool twice", '{ "cargo": {},\n "system": {\n  "a": { "install": "x", "for": "y" },\n  "a": { "install": "x", "for": "y" } } }', / tools\.json:4 repeats the key "a" in "system"$/],
    ["a field twice", '{ "cargo": {\n  "a": { "version": "1.0.0",\n "version": "2.0.0", "for": "x" } }, "system": {} }', / tools\.json:3 repeats the key "version" in "cargo\.a"$/],
    ["a key twice in a string-keyed path", '{ "cargo": {}, "system": {\n "a\\"b": {}, "a\\"b": {} } }', / tools\.json:2 repeats the key "a\\"b" in "system"$/],
  ])
    assert.throws(() => readToolsJson(text), pattern, what);
  for (const [what, files, pattern] of [
    ["a range", { "tools.json": cargo({ version: "^2.0", for: "x" }) }, /tools\.json:1 plain's version "\^2\.0" is not an exact version/],
    ["wasm-bindgen-cli in tools.json", { "tools.json": JSON.stringify({ cargo: { "wasm-bindgen-cli": { version: "0.2.1", for: "x" } }, system: {} }) }, /tools\.json:1 wasm-bindgen-cli takes the version Cargo\.lock gives wasm-bindgen/],
    ["no tools.json", { "tools.json": null }, /tools\.json is missing/],
    ["malformed", { "tools.json": "{" }, /tools\.json is not JSON/],
    ["a key twice", { "tools.json": '{ "cargo": {\n "plain": { "version": "2.0.0", "for": "x" },\n "plain": { "version": "2.0.0", "for": "x" } }, "system": {} }' }, /^tools: tools\.json:3 repeats the key "plain" in "cargo"$/m],
    ["two wasm-bindgen", { "Cargo.lock": lock("0.2.1", "0.2.2") }, /Cargo\.lock holds 2 versions of wasm-bindgen \(0\.2\.1, 0\.2\.2\)/],
    ["no wasm-bindgen", { "Cargo.lock": lock() }, /Cargo\.lock holds no wasm-bindgen/],
    ["no Cargo.lock", { "Cargo.lock": null }, /Cargo\.lock is missing/],
  ]) {
    const { run } = checkout(t, { files });
    const r = run(["check"]);
    assert.equal(r.status, 2, what);
    assert.match(r.err, pattern, what);
    assert.equal(r.out, "", what);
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

test("a command without wasm-bindgen-cli does not read Cargo.lock", (t) => {
  const { run } = checkout(t, { files: { "Cargo.lock": lock("0.2.1", "0.2.2") }, tools: ALL });
  const listed = run(["list", "plain", "cargo-mk"]);
  assert.equal(listed.status, 0, listed.err);
  assert.equal(listed.out, "cargo-mk@1.0.0, plain@2.0.0\n");
  assert.equal(run(["check", "plain"]).status, 0);
  const all = run(["list"]);
  assert.equal(all.status, 2);
  assert.match(all.err, /Cargo\.lock holds 2 versions of wasm-bindgen/);
});

test("exits 2 on a usage error: no command, another command, an option, an unknown tool", (t) => {
  const { run } = checkout(t);
  for (const [args, pattern] of [
    [[], /^tools: usage: /m],
    [["lsit"], /^tools: usage: /m],
    [["list", "--all"], /^tools: unknown option --all$/m],
    [["install", "nope", "plain"], /^tools: not a cargo tool of tools\.json or Cargo\.lock: nope \(the tools: cargo-mk, plain, silent, wasm-bindgen-cli\)$/m],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.err, pattern, args.join(" "));
    assert.equal(r.out, "", args.join(" "));
    assert.deepEqual(r.calls, [], args.join(" "));
  }
});

// --- check -----------------------------------------------------------------------------

test("check exits 0 when every tool matches, running each binary itself rather than through cargo", (t) => {
  const { run } = checkout(t, { tools: ALL });
  const r = run(["check"]);
  assert.equal(r.status, 0, r.out + r.err);
  assert.equal(r.out, "");
  assert.match(r.err, /^tools: 4 checked, 0 missing or of another version$/m);
  // `cargo <sub>` can start a rustup toolchain install: only cargo's record is asked for.
  assert.deepEqual(r.calls, [["install", "--list"]]);
});

test("check names each missing or mismatched tool where its version is written, with the install command", (t) => {
  const { run } = checkout(t, { tools: { plain: "2.0.1", "wasm-bindgen": "0.2.126" } });
  const r = run(["check"]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(r.out.trim().split("\n"), [
    "tools tools.json:3 cargo-mk@1.0.0 is not installed: cargo install --locked cargo-mk@1.0.0",
    "tools tools.json:4 plain@2.0.0 is wanted, 2.0.1 is installed: cargo install --locked plain@2.0.0",
    "tools tools.json:5 silent@3.0.0 is not installed: cargo install --locked silent@3.0.0",
    "tools Cargo.lock:9 wasm-bindgen-cli@0.2.127 is wanted, 0.2.126 is installed: cargo install --locked wasm-bindgen-cli@0.2.127",
  ]);
  assert.match(r.err, /^tools: 4 checked, 4 missing or of another version$/m);
  const named = run(["check", "plain"]);
  assert.equal(named.status, 1);
  assert.equal(named.out.trim().split("\n").length, 1);
});

test("the version is the tool's own line on stdout, not another x.y.z it or rustup prints", (t) => {
  const { run } = checkout(t, {
    tools: {
      ...ALL,
      plain: { version: "2.0.0", prefix: "info: built with 9.9.9" },
      // Silent, so a version on stderr (rustup's 1.99.1) would be the only one.
      "cargo-mk": { version: "1.0.0", silent: true },
    },
  });
  const r = run(["check"]);
  assert.equal(r.status, 0, r.out + r.err);
});

test("cargo's record stands for a binary that prints no version only when that binary is cargo's", (t) => {
  const { root, write, run } = checkout(t, {
    tools: {
      ...ALL,
      plain: { version: "2.0.0", silent: true, record: "1.0.0" },
      "wasm-bindgen": { version: "0.2.127", silent: true, record: null },
      // The version a binary prints wins over cargo's record.
      "cargo-mk": { version: "1.0.0", record: "0.9.0" },
    },
  });
  // A silent binary ahead of cargo's own copy, which cargo recorded at 3.0.0.
  write("bin/silent", toolScript("silent", "3.0.0", { silent: true }), 0o755);
  const bin = join(root, "bin");
  const r = run(["check"]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(r.out.trim().split("\n"), [
    "tools tools.json:4 plain@2.0.0 is wanted, 1.0.0 is installed: cargo install --locked plain@2.0.0",
    `tools tools.json:5 silent@3.0.0 is wanted, ${join(bin, "silent")} runs (its version cannot be read) before cargo's copy: put ${join(root, "cargo-home/bin")} before ${bin} on PATH, or remove ${join(bin, "silent")}`,
    "tools Cargo.lock:9 wasm-bindgen-cli@0.2.127 is installed, but its version cannot be read: cargo install --locked wasm-bindgen-cli@0.2.127",
  ]);
});

test("a binary that runs ahead of cargo's on PATH is named with the fix, and install leaves it", (t) => {
  const { root, run } = checkout(t, {
    tools: { ...ALL, plain: { version: "1.0.0", at: "path" }, "cargo-mk": { version: "0.9.0", at: "path" } },
  });
  const bin = join(root, "bin");
  const cargoBin = join(root, "cargo-home/bin");
  const fix = (name) => `put ${cargoBin} before ${bin} on PATH, or remove ${join(bin, name)}`;
  const r = run(["check"]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(r.out.trim().split("\n"), [
    `tools tools.json:3 cargo-mk@1.0.0 is wanted, ${join(bin, "cargo-mk")} runs (0.9.0) before cargo's copy: ${fix("cargo-mk")}`,
    `tools tools.json:4 plain@2.0.0 is wanted, ${join(bin, "plain")} runs (1.0.0) before cargo's copy: ${fix("plain")}`,
  ]);
  const installed = run(["install"]);
  assert.equal(installed.status, 1, installed.out + installed.err);
  assert.deepEqual(installs(installed.calls), []);
  // With cargo's bin first, its copy would run: install puts it there.
  const first = run(["install"], { cargoFirst: true });
  assert.equal(first.status, 0, first.out + first.err);
  assert.deepEqual(installs(first.calls), ["cargo-mk@1.0.0", "plain@2.0.0"]);
});

test("a tool cargo would install off PATH is reported, not installed", (t) => {
  const { root, run } = checkout(t, { tools: { ...ALL, plain: { version: "2.0.0", at: "path" } } });
  const r = run(["install", "plain", "silent", "cargo-mk"], { cargoOffPath: true });
  assert.equal(r.status, 1, r.out + r.err);
  // plain runs from bin at the right version; cargo finds its own cargo-mk
  // off PATH, as cargo looks in its bin first; silent is cargo's but cannot run.
  assert.equal(
    r.out,
    `tools tools.json:5 silent@3.0.0 is not installed where PATH finds it: cargo installs into ${join(root, "cargo-home/bin")}, which is not on PATH: add it to PATH\n`,
  );
  assert.deepEqual(installs(r.calls), []);
});

test("a cargo subcommand is checked where cargo runs it, its home's bin, never the install root", (t) => {
  const { root, write, run } = checkout(t, { tools: { ...ALL, "cargo-mk": "0.9.0" } });
  // cargo would run the home's 0.9.0; the install root's 1.0.0 is never run.
  write("inst/bin/cargo-mk", toolScript("cargo-mk", "1.0.0"), 0o755);
  const home = join(root, "cargo-home/bin");
  const env = { CARGO_INSTALL_ROOT: join(root, "inst") };
  const r = run(["check", "cargo-mk"], { env, cargoOffPath: true });
  assert.equal(r.status, 1, r.out + r.err);
  assert.equal(
    r.out,
    `tools tools.json:3 cargo-mk@1.0.0 is wanted, ${join(home, "cargo-mk")} runs (0.9.0) before cargo's copy: put ${join(root, "inst/bin")} before ${home} on PATH, or remove ${join(home, "cargo-mk")}\n`,
  );
  assert.deepEqual(installs(run(["install", "cargo-mk"], { env, cargoOffPath: true }).calls), []);
});

test("install looks the tool up again and names where cargo put it when that is not what runs", (t) => {
  const { root, run } = checkout(t, { tools: { ...ALL, plain: "1.0.0" } });
  // install.root in a cargo config: cargo installs where PATH does not look.
  const r = run(["install", "plain"], { env: { FAKE_INSTALL_DIR: join(root, "elsewhere") } });
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(installs(r.calls), ["plain@2.0.0"]);
  assert.equal(
    r.out,
    `tools tools.json:4 plain@2.0.0 does not run after cargo install: ${join(root, "cargo-home/bin/plain")} runs (1.0.0); cargo installed it outside ${join(root, "cargo-home/bin")} (CARGO_INSTALL_ROOT, or install.root in a cargo config): put that bin first where the tool is looked up\n`,
  );
});

// --- install ---------------------------------------------------------------------------

test("install runs cargo install for the missing or mismatched tools only, then checks again", (t) => {
  const { run } = checkout(t, { tools: { "cargo-mk": "1.0.0", plain: "1.0.0" } });
  const named = run(["install", "plain", "cargo-mk"]);
  assert.equal(named.status, 0, named.out + named.err);
  assert.deepEqual(installs(named.calls), ["plain@2.0.0"]);
  assert.match(named.err, /^tools: 2 checked, 0 missing or of another version$/m);
  const all = run(["install"]);
  assert.equal(all.status, 0, all.out + all.err);
  assert.deepEqual(installs(all.calls), ["silent@3.0.0", "wasm-bindgen-cli@0.2.127"]);
  assert.deepEqual(installs(run(["install"]).calls), []);
});

test("a failed cargo install is reported, every other tool is still installed, and install exits 2", (t) => {
  const { run } = checkout(t);
  const failed = run(["install"], { env: { FAKE_INSTALL_FAIL: "cargo-mk" } });
  assert.equal(failed.status, 2, failed.out + failed.err);
  assert.deepEqual(installs(failed.calls), ["cargo-mk@1.0.0", "plain@2.0.0", "silent@3.0.0", "wasm-bindgen-cli@0.2.127"]);
  assert.equal(failed.out, "tools tools.json:3 cargo-mk@1.0.0: cargo install --locked cargo-mk@1.0.0 failed (exit 101)\n");
  // One that leaves no binary that runs exits 1.
  const { run: runAgain } = checkout(t);
  const kept = runAgain(["install", "plain"], { env: { FAKE_INSTALL_NOOP: "plain" } });
  assert.equal(kept.status, 1, kept.out + kept.err);
  assert.match(kept.out, /^tools tools\.json:4 plain@2\.0\.0 does not run after cargo install: no binary is found;/m);
});

// --- requireTool and chromePaths -------------------------------------------------------------

/** Runs `code` as an .mjs beside tools.mjs in the checkout, with `executables` written as scripts. */
function requireIn(t, code, { files = {}, executables = [] } = {}) {
  const { root, write } = checkout(t, { files });
  for (const path of executables) write(path, "#!/bin/sh\n", 0o755);
  write("scripts/use.mjs", `import { requireTool } from "./tools.mjs";\n${code}\n`);
  const r = spawnSync(process.execPath, [join(root, "scripts/use.mjs")], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: [join(root, "bin"), join(root, "more")].join(":") },
  });
  return { root, status: r.status, out: r.stdout, err: r.stderr };
}

test("requireTool returns a system tool's path, exits 2 with tools.json's hint for a missing required one, null for an optional one", (t) => {
  const found = requireIn(t, 'console.log(requireTool("tool-a"));', { executables: ["bin/tool-a"] });
  assert.equal(found.status, 0, found.err);
  assert.equal(found.out, `${join(found.root, "bin/tool-a")}\n`);
  const missing = requireIn(t, 'requireTool("tool-a");\nconsole.log("went on");');
  assert.equal(missing.status, 2);
  assert.equal(missing.err, "tool-a is missing: brew install tool-a\n");
  assert.equal(missing.out, "");
  const optional = requireIn(t, 'console.log(requireTool("tool-a", { optional: true }));');
  assert.equal(optional.status, 0, optional.err);
  assert.equal(optional.out, "null\n");
  // `root` names the checkout whose tools.json is read.
  const other = requireIn(t, 'requireTool("tool-a", { root: "other" });', {
    files: { "other/tools.json": JSON.stringify({ cargo: {}, system: { "tool-a": { install: "the other hint", for: "x" } } }) },
  });
  assert.equal(other.status, 2);
  assert.equal(other.err, "tool-a is missing: the other hint\n");
});

test("main returns require's exit code instead of exiting", (t) => {
  const r = requireIn(t, 'const { main } = await import("./tools.mjs");\nconsole.log("returned", main(["require", "tool-a"]), main(["require", "tool-a", "--optional"]));');
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "returned 2 3\n");
  assert.equal(r.err, "tool-a is missing: brew install tool-a\n");
});

test("requireTool throws for a name tools.json does not hold, found or not", (t) => {
  const r = requireIn(t, 'requireTool("ffmpeg", { optional: true });\nconsole.log("went on");', { executables: ["bin/ffmpeg"] });
  assert.notEqual(r.status, 0);
  assert.match(r.err, /ffmpeg is not a "system" tool of tools\.json: add it there with how to install it/);
  assert.equal(r.out, "");
});

test("requireTool takes only regular files it may execute, and with `paths` looks only there", (t) => {
  const files = { "app/chrome": "#!/bin/sh\n", "more/tool-a": "not executable\n" };
  const r = requireIn(
    t,
    [
      'import { chmodSync, mkdirSync } from "node:fs";',
      'chmodSync("app/chrome", 0o755);',
      // A directory that has the name and the execute bit is not the tool.
      'mkdirSync("bin/tool-a", { recursive: true, mode: 0o755 });',
      'console.log(requireTool("tool-a", { optional: true }));',
      'console.log(requireTool("chrome", { paths: ["app/missing", "app/chrome"] }));',
      // chrome is on PATH too, and a bare name there is not what the launcher runs.
      'console.log(requireTool("chrome", { optional: true, paths: ["app/missing"] }));',
    ].join("\n"),
    { files, executables: ["bin/chrome"] },
  );
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out.trim().split("\n"), ["null", "app/chrome", "null"]);
  // A file without the execute bit is not the tool either.
  const plain = requireIn(t, 'console.log(requireTool("tool-a", { optional: true }));', { files: { "more/tool-a": "not executable\n" } });
  assert.equal(plain.out, "null\n");
});

test("require prints a system tool's path for require_tool, exits 2 with the hint, or 3 when optional", (t) => {
  const { write, run } = checkout(t);
  const missing = run(["require", "tool-a"]);
  assert.equal(missing.status, 2);
  assert.equal(missing.err, "tool-a is missing: brew install tool-a\n");
  const optional = run(["require", "tool-a", "--optional"]);
  // Not 1, which node exits with when tools.mjs cannot load.
  assert.equal(optional.status, 3);
  assert.equal(optional.out + optional.err, "");
  write("bin/tool-a", "#!/bin/sh\n", 0o755);
  const found = run(["require", "tool-a"]);
  assert.equal(found.status, 0, found.err);
  assert.match(found.out, /\/bin\/tool-a\n$/);
  for (const args of [["require"], ["require", "--optional"], ["require", "tool-a", "--quiet"], ["require", "tool-a", "--optional", "--optional"], ["require", "nope"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.out, "", args.join(" "));
  }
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

test("importing tools.mjs does not read argv[1] as a path that must exist", () => {
  const url = new URL("./tools.mjs", import.meta.url).href;
  // With -e, argv[1] is the first argument, here not a file.
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)}); console.log("imported");`, "no-such-file"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "imported\n");
});

// --- the toolchain ----------------------------------------------------------------------

// Every legal spelling of rust-toolchain.toml's keys reads the same toolchain,
// and every other content exits 2: none reads as absent or as another value.
test("the toolchain is read in every spelling TOML allows, and anything else fails", (t) => {
  const FULL = { channel: "1.99.1", targets: ["wasm32-unknown-unknown"], components: ["rustfmt", "clippy"] };
  const reads = [
    ["the plain form", '[toolchain]\nchannel = "1.99.1"\ntargets = ["wasm32-unknown-unknown"]\ncomponents = ["rustfmt", "clippy"]\n', FULL],
    ["indented keys and a tab before =", '[toolchain]\n  channel\t= "1.99.1"\n  targets =\t["wasm32-unknown-unknown"]\n\tcomponents = ["rustfmt", "clippy"]\n', FULL],
    ["single quotes", "[toolchain]\nchannel = '1.99.1'\ntargets = ['wasm32-unknown-unknown']\ncomponents = ['rustfmt', \"clippy\"]\n", FULL],
    ["an array across lines with comments", '[toolchain]\nchannel = "1.99.1" # pinned\ntargets = [\n  "wasm32-unknown-unknown", # wasm\n]\ncomponents = [ # for CI\n  "rustfmt",\n  "clippy",\n]\n', FULL],
    ["dotted keys at the top level", 'toolchain.channel = "1.99.1"\ntoolchain.targets = ["wasm32-unknown-unknown"]\ntoolchain . components = ["rustfmt","clippy",]\n', FULL],
    ["quoted keys and a spaced header", '[ toolchain ]\n"channel" = "1.99.1"\n\'targets\' = ["wasm32-unknown-unknown"]\n"components" = ["rustfmt", "clippy"]\n', FULL],
    ["only the channel", '\uFEFF[toolchain]\r\nchannel = "1.99.1"\r\n', { channel: "1.99.1", targets: [], components: [] }],
    ["empty lists", '[toolchain]\nchannel = "1.99.1"\ntargets = []\ncomponents = [ ]\n', { channel: "1.99.1", targets: [], components: [] }],
  ];
  for (const [what, text, want] of reads) assert.deepEqual(readToolchain(text), want, what);
  const fails = [
    ["an inline table", 'toolchain = { channel = "1.99.1" }\n', /rust-toolchain\.toml:1: toolchain is not toolchain\.channel/],
    ["another key", '[toolchain]\nchannel = "1.99.1"\nprofile = "minimal"\n', /:3: toolchain\.profile is not/],
    ["a key outside the table", 'channel = "1.99.1"\n', /:1: channel is not/],
    ["another table", '[toolchain]\nchannel = "1.99.1"\n[toolchain.extra]\n', /:3: only a \[toolchain\] table is read/],
    ["an array of tables", '[[toolchain]]\nchannel = "1.99.1"\n', /:1: only a \[toolchain\] table is read/],
    ["a channel that is not exact", '[toolchain]\nchannel = "stable"\n', /channel is "stable", not an exact version/],
    ["no channel", '[toolchain]\ntargets = ["wasm32-unknown-unknown"]\n', /channel is missing/],
    ["an empty file", "", /channel is missing/],
    ["a list where a string goes", '[toolchain]\nchannel = ["1.99.1"]\n', /:2: channel is not a string/],
    ["a string where a list goes", '[toolchain]\nchannel = "1.99.1"\ntargets = "wasm32-unknown-unknown"\n', /:3: targets is not a list of strings/],
    ["a list item that is not a string", '[toolchain]\nchannel = "1.99.1"\ncomponents = ["rustfmt", 1]\n', /:3: components is not a list of strings/],
    ["an escape in a string", '[toolchain]\nchannel = "1.99\\u002e1"\n', /:2: channel is not a string/],
    ["a list left open", '[toolchain]\nchannel = "1.99.1"\ncomponents = [\n  "rustfmt",\n', /:3: components is not a list of strings/],
    ["a key given twice", '[toolchain]\nchannel = "1.99.1"\nchannel = "1.99.2"\n', /:3: channel is given twice/],
    ["a line that is no key", '[toolchain]\nchannel = "1.99.1"\nrustfmt\n', /:3: not a key = value line/],
  ];
  for (const [what, text, pattern] of fails) assert.throws(() => readToolchain(text), pattern, what);
  // The command prints the lines a workflow appends to $GITHUB_OUTPUT.
  const { run } = checkout(t, { files: { "rust-toolchain.toml": reads[3][1] } });
  const r = run(["toolchain"]);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "channel=1.99.1\ntargets=wasm32-unknown-unknown\ncomponents=rustfmt,clippy\n");
  const { run: runBad } = checkout(t, { files: { "rust-toolchain.toml": fails[1][1] } });
  const bad = runBad(["toolchain"]);
  assert.equal(bad.status, 2);
  assert.equal(bad.out, "");
  assert.match(bad.err, /^tools: cannot read rust-toolchain\.toml:3: /m);
  assert.equal(run(["toolchain", "extra"]).status, 2);
});

test("toolchain exits 2 when a legacy rust-toolchain file is beside rust-toolchain.toml", (t) => {
  const { run } = checkout(t, { files: { "rust-toolchain.toml": '[toolchain]\nchannel = "1.99.1"\n', "rust-toolchain": "1.98.0\n" } });
  const r = run(["toolchain"]);
  assert.equal(r.status, 2);
  assert.equal(r.out, "");
  assert.match(r.err, /^tools: rust-toolchain is there beside rust-toolchain\.toml, and rustup reads it first: remove it$/m);
});
