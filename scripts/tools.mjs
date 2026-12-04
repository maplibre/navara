#!/usr/bin/env node
// The command-line tools the repository installs with Cargo, at the versions
// of one table: `[workspace.metadata.tools]` in the root Cargo.toml, one
// `<crate> = "<x.y.z>"` per tool, whose binary has the crate's name. Its
// wasm-bindgen-cli is not in the table: its version is the one Cargo.lock
// gives the wasm-bindgen crate, since the two must match.
//
//   node scripts/tools.mjs list [<crate>...]
//   node scripts/tools.mjs check [<crate>...]
//   node scripts/tools.mjs install [<crate>...]
//   node scripts/tools.mjs toolchain
//
// Each command takes every tool, or the ones named.
//   list     prints `<crate>@<version>, ...` on one line, the form of
//            taiki-e/install-action's `tool:` input
//   check    prints `tools <file>:<line> <crate>@<version> <state>: <install
//            command>` for each tool that is missing or of another version,
//            <file>:<line> being where its version is written
//   install  runs `cargo install --locked <crate>@<version>` for each tool
//            check would print that cargo's copy can fix, then checks them
//            again
//   toolchain prints `channel=`, `targets=` and `components=` lines (lists
//            comma-separated) from rust-toolchain.toml, for a workflow's
//            $GITHUB_OUTPUT; anything in the file besides those three keys
//            of [toolchain], or a value of another type, exits 2
//
// The tool checked is the binary that runs: for a `cargo-<sub>` crate, which
// runs as `cargo <sub>`, the one cargo finds (PATH, with $CARGO_HOME/bin
// first unless PATH names it, never CARGO_INSTALL_ROOT); for any other, the
// first on PATH. Its version is the x.y.z after its name on a line of its
// own `--version` stdout, run directly rather than through the `cargo` proxy,
// which may install a toolchain first. A binary that prints none is taken at
// the version `cargo install --list` records, when it is cargo's own copy.
// When another binary runs ahead of where cargo installs, check names it and
// the PATH fix, and install leaves it: a `cargo install` would not change
// what runs. Cargo installs into $CARGO_INSTALL_ROOT/bin, else
// $CARGO_HOME/bin, else ~/.cargo/bin, unless install.root in a cargo config
// says otherwise, which this script does not read: after each `cargo
// install`, install looks the tool up again and names what runs when it is
// still not the table's version. Cargo.lock is read only when
// wasm-bindgen-cli is among the tools.
//
// A tool that neither Cargo.toml nor package.json can hold is declared where
// it is used: requireTool() below in a Node script, `require_tool` of
// scripts/require-tool.sh in a shell script. check-deps reads those calls and
// the table (navara-engine-dev references/dependencies.md).
//
// Exit 0 when every tool matches (list: when it printed them), 1 when check
// or install leaves one that does not, 2 on a usage error (an unknown command,
// option or crate), a table or Cargo.lock it cannot read, or a failed
// `cargo install`.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "usage: tools.mjs list|check|install [<crate>...] | toolchain";
export const TABLE_NAME = "[workspace.metadata.tools]";
const TABLE = ["workspace", "metadata", "tools"];
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// The tool whose version a crate in Cargo.lock decides.
const BINDGEN = { name: "wasm-bindgen-cli", bin: "wasm-bindgen", crate: "wasm-bindgen" };

/** An error that exits 2: a usage error or an input this script cannot read. */
export class ToolsError extends Error {}

// --- the table -----------------------------------------------------------------

/** The line without its comment; a `#` inside a string is kept. */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

/** TOML key segments, dotted, each bare or quoted. */
function keySegments(key) {
  const out = [];
  for (const m of key.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([\w-]+))\s*(?:\.|$)/g))
    out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const KEY = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+))*)\s*=\s*(.*)$/;
const inTable = (path) => TABLE.every((s, i) => path[i] === s);

/**
 * The tools table of a Cargo.toml text: its entries (`{ name, version,
 * line }`), the lines in or for it that are not `<crate> = "<version>"`, and
 * whether it is there. An entry may be written as a key of the table or as a
 * dotted key under a parent table (`tools.<crate> = …` in [workspace.metadata]).
 */
export function readToolTable(text) {
  const tools = [];
  const unreadable = [];
  let present = false;
  let section = null;
  text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const line = stripComment(raw).trim();
      if (line === "") return;
      if (line.startsWith("[")) {
        const header = /^\[\s*([^[\]]+?)\s*\]$/.exec(line);
        section = header ? keySegments(header[1]) : null;
        if (!section || !inTable(section)) return;
        // A sub-table, or the table given twice.
        if (section.length > TABLE.length || present) unreadable.push(i + 1);
        present = true;
        return;
      }
      if (!section) return;
      const kv = KEY.exec(line);
      if (!kv) {
        if (inTable(section)) unreadable.push(i + 1);
        return;
      }
      const path = [...section, ...keySegments(kv[1])];
      if (!inTable(path)) return;
      present = true;
      const value = /^"([^"\\]*)"$/.exec(kv[2].trim());
      if (path.length !== TABLE.length + 1 || !value || tools.some((t) => t.name === path[3])) {
        unreadable.push(i + 1);
        return;
      }
      tools.push({ name: path[3], version: value[1], line: i + 1 });
    });
  return { tools, unreadable, present };
}

// --- the toolchain ----------------------------------------------------------------------

/** A TOML string, basic without escapes or literal, or an array of them; null for anything else. */
function tomlValue(text) {
  const string = /^"([^"\\]*)"$|^'([^']*)'$/.exec(text);
  if (string) return string[1] ?? string[2];
  const array = /^\[([\s\S]*)\]$/.exec(text);
  if (!array) return null;
  const items = array[1].split(",").map((i) => i.trim());
  if (items.at(-1) === "") items.pop();
  const out = [];
  for (const item of items) {
    const value = /^"([^"\\]*)"$|^'([^']*)'$/.exec(item);
    if (!value) return null;
    out.push(value[1] ?? value[2]);
  }
  return out;
}

/**
 * The toolchain a rust-toolchain.toml text names: `channel` (an exact
 * x.y.z), `targets` and `components` (lists of names, empty when absent).
 * Each key is read in any spelling TOML allows for it (indented, quoted,
 * dotted, across lines, with comments); a key or table besides these, a
 * value of another type, or a key given twice throws, naming the line.
 */
export function readToolchain(text) {
  const keys = new Map();
  const bad = (line, why) => {
    throw new ToolsError(`cannot read rust-toolchain.toml:${line}: ${why}`);
  };
  let section = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (line === "") continue;
    if (line.startsWith("[")) {
      const header = /^\[\s*([^[\]]+?)\s*\]$/.exec(line);
      section = header ? keySegments(header[1]) : null;
      if (!section || section.join(".") !== "toolchain") bad(i + 1, "only a [toolchain] table is read");
      continue;
    }
    const kv = KEY.exec(line);
    if (!kv) bad(i + 1, "not a key = value line");
    const path = [...section, ...keySegments(kv[1])];
    if (path.length !== 2 || path[0] !== "toolchain" || !["channel", "targets", "components"].includes(path[1]))
      bad(i + 1, `${path.join(".")} is not toolchain.channel, .targets or .components`);
    if (keys.has(path[1])) bad(i + 1, `${path[1]} is given twice`);
    // An array may run across lines until its brackets close.
    let raw = kv[2].trim();
    const start = i + 1;
    while (raw.startsWith("[") && !/\]$/.test(raw) && i + 1 < lines.length) raw += ` ${stripComment(lines[++i]).trim()}`;
    const value = tomlValue(raw);
    const want = path[1] === "channel" ? "string" : "array";
    if (value === null || (want === "string") !== (typeof value === "string")) bad(start, `${path[1]} is not a ${want === "string" ? "string" : "list of strings"}`);
    keys.set(path[1], value);
  }
  const channel = keys.get("channel");
  if (!channel || !EXACT.test(channel)) throw new ToolsError(`rust-toolchain.toml: toolchain.channel is ${channel ? `"${channel}"` : "missing"}, not an exact version`);
  return { channel, targets: keys.get("targets") ?? [], components: keys.get("components") ?? [] };
}

/** The version and line of `crate` in a Cargo.lock text; it must be there once. */
export function lockedVersion(text, crate) {
  const found = [];
  let name = null;
  text.split(/\r?\n/).forEach((line, i) => {
    if (line === "[[package]]") name = null;
    name = /^name = "([^"]+)"$/.exec(line)?.[1] ?? name;
    const version = /^version = "([^"]+)"$/.exec(line)?.[1];
    if (version && name === crate) found.push({ version, line: i + 1 });
  });
  if (found.length !== 1)
    throw new ToolsError(
      `Cargo.lock holds ${found.length ? `${found.length} versions of` : "no"} ${crate}${found.length ? ` (${found.map((f) => f.version).join(", ")})` : ""}: ${BINDGEN.name} needs exactly one`,
    );
  return found[0];
}

function readText(root, file) {
  if (!existsSync(join(root, file))) throw new ToolsError(`${file} is missing`);
  return readFileSync(join(root, file), "utf8");
}

/** The table's tools, `{ name, version, bin, at }`, checked. */
function tableTools(root) {
  const table = readToolTable(readText(root, "Cargo.toml"));
  if (!table.present) throw new ToolsError(`Cargo.toml has no ${TABLE_NAME}`);
  if (table.unreadable.length)
    throw new ToolsError(
      `cannot read Cargo.toml:${table.unreadable.join(", ")} of ${TABLE_NAME}: write each tool as <crate> = "<x.y.z>", once`,
    );
  for (const t of table.tools) {
    if (!EXACT.test(t.version))
      throw new ToolsError(`Cargo.toml:${t.line} ${t.name} = "${t.version}" is not an exact version`);
    if (t.name === BINDGEN.name)
      throw new ToolsError(
        `Cargo.toml:${t.line} ${BINDGEN.name} takes the version Cargo.lock gives ${BINDGEN.crate}: remove it from ${TABLE_NAME}`,
      );
  }
  return table.tools.map((t) => ({ name: t.name, version: t.version, bin: t.name, at: `Cargo.toml:${t.line}` }));
}

/**
 * The named tools, or every tool: the table's, then wasm-bindgen-cli, for
 * which alone Cargo.lock is read.
 */
export function cargoTools(root = ROOT, names = []) {
  const table = tableTools(root);
  const known = [...table.map((t) => t.name), BINDGEN.name];
  const unknown = names.filter((n) => !known.includes(n));
  if (unknown.length)
    throw new ToolsError(`not in ${TABLE_NAME} or Cargo.lock: ${unknown.join(", ")} (the tools: ${known.join(", ")})`);
  const tools = names.length ? table.filter((t) => names.includes(t.name)) : table;
  if (names.length === 0 || names.includes(BINDGEN.name)) {
    const lock = lockedVersion(readText(root, "Cargo.lock"), BINDGEN.crate);
    tools.push({ name: BINDGEN.name, version: lock.version, bin: BINDGEN.bin, at: `Cargo.lock:${lock.line}` });
  }
  return tools;
}

/** The version the table gives `name`. */
export function toolVersion(name, root = ROOT) {
  const tool = tableTools(root).find((t) => t.name === name);
  if (!tool) throw new ToolsError(`Cargo.toml ${TABLE_NAME} has no ${name}`);
  return tool.version;
}

// --- what is installed --------------------------------------------------------------

/** Crates `cargo install` recorded, by name, with their versions. */
function installedByCargo() {
  const r = spawnSync("cargo", ["install", "--list"], { encoding: "utf8" });
  const out = new Map();
  if (r.status === 0)
    for (const m of r.stdout.matchAll(/^(\S+) v(\S+?)(?: \(.*\))?:$/gm)) out.set(m[1], m[2]);
  return out;
}

const exe = (name) => (process.platform === "win32" ? `${name}.exe` : name);
const cargoHome = () => process.env.CARGO_HOME || join(homedir(), ".cargo");
/** Where `cargo install` puts binaries, as far as the environment tells:
 * install.root in a cargo config is not read, so install looks again. */
const cargoBin = () => resolve(process.env.CARGO_INSTALL_ROOT || cargoHome(), "bin");
/**
 * The directories a tool's binary is looked up in, in order. A `cargo-<sub>`
 * runs as `cargo <sub>`, so it is found as cargo finds a subcommand: PATH,
 * with $CARGO_HOME/bin first unless PATH names it (never the install root);
 * any other tool on PATH.
 * ref: https://github.com/rust-lang/cargo/blob/master/src/bin/cargo/main.rs
 */
function searchDirs(tool) {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => resolve(d));
  const home = resolve(cargoHome(), "bin");
  if (/^cargo-/.test(tool.bin) && !dirs.includes(home)) dirs.unshift(home);
  return dirs;
}
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The binary that runs for a tool (`path`, null when none is found), its
 * version (null without a binary, "unknown" when nothing tells), and
 * whether a copy `cargo install` puts in its bin would be the one found.
 */
function inspect(tool, cargoList) {
  const own = cargoBin();
  const dirs = searchDirs(tool);
  const path = dirs.map((d) => join(d, exe(tool.bin))).find(executable) ?? null;
  const cargoRuns = dirs.find((d) => d === own || executable(join(d, exe(tool.bin)))) === own;
  if (!path) return { path, version: null, cargoRuns };
  const sub = /^cargo-(.+)$/.exec(tool.bin)?.[1];
  const r = spawnSync(path, sub ? [sub, "--version"] : ["--version"], { encoding: "utf8", timeout: 30_000 });
  const ownLine = new RegExp(`^${escapeRegExp(tool.bin)}\\S* v?(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)(?=\\s|$)`, "m");
  const printed = ownLine.exec(r.stdout ?? "")?.[1];
  const recorded = dirname(path) === own ? cargoList().get(tool.name) : undefined;
  return { path, version: printed ?? recorded ?? "unknown", cargoRuns };
}

const installCommand = (t) => `cargo install --locked ${t.name}@${t.version}`;

/**
 * The tools that are missing or of another version, each with its finding
 * and whether `cargo install` fixes it.
 */
function mismatched(tools) {
  let list;
  const cargoList = () => (list ??= installedByCargo());
  const out = [];
  for (const t of tools) {
    const { path, version, cargoRuns } = inspect(t, cargoList);
    if (version === t.version) continue;
    const want = `tools ${t.at} ${t.name}@${t.version}`;
    if (!cargoRuns) {
      const finding = path
        ? `${want} is wanted, ${path} runs (${version === "unknown" ? "its version cannot be read" : version}) before cargo's copy: put ${cargoBin()} before ${dirname(path)} on PATH, or remove ${path}`
        : `${want} is not installed where PATH finds it: cargo installs into ${cargoBin()}, which is not on PATH: add it to PATH`;
      out.push({ tool: t, finding, fixable: false });
      continue;
    }
    const state =
      version === null
        ? "is not installed"
        : version === "unknown"
          ? "is installed, but its version cannot be read"
          : `is wanted, ${version} is installed`;
    out.push({ tool: t, finding: `${want} ${state}: ${installCommand(t)}`, fixable: true });
  }
  return out;
}

function check(tools) {
  const bad = mismatched(tools);
  for (const b of bad) console.log(b.finding);
  console.error(`tools: ${tools.length} checked, ${bad.length} missing or of another version`);
  return bad.length ? 1 : 0;
}

function install(tools) {
  const findings = [];
  for (const { tool, finding, fixable } of mismatched(tools)) {
    // Where another binary runs ahead of cargo's copy, installing changes nothing.
    if (!fixable) {
      findings.push(finding);
      continue;
    }
    console.error(`tools: ${installCommand(tool)}`);
    const r = spawnSync("cargo", ["install", "--locked", `${tool.name}@${tool.version}`], { stdio: "inherit" });
    if (r.status !== 0) throw new ToolsError(`${installCommand(tool)} failed (${r.error?.message ?? `exit ${r.status}`})`);
    // cargo may have put it elsewhere (install.root in a cargo config).
    const { path, version } = inspect(tool, installedByCargo);
    if (version !== tool.version)
      findings.push(
        `tools ${tool.at} ${tool.name}@${tool.version} does not run after cargo install: ${path ? `${path} runs (${version === "unknown" ? "its version cannot be read" : version})` : "no binary is found"}; cargo installed it outside ${cargoBin()} (CARGO_INSTALL_ROOT, or install.root in a cargo config): put that bin first where the tool is looked up`,
      );
  }
  for (const f of findings) console.log(f);
  console.error(`tools: ${tools.length} checked, ${findings.length} missing or of another version`);
  return findings.length ? 1 : 0;
}

// --- tools no manifest holds ----------------------------------------------------------

const executable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Declares a tool that neither Cargo.toml nor package.json can hold, where it
 * is used, and returns its path: the first of `paths` it may execute when
 * `paths` is given (an application outside PATH, found only where its
 * launcher looks), else `name` on PATH. A missing required tool prints `<name> is missing:
 * <install>` and exits 2; a missing optional one returns null, so the caller
 * keeps its skip. `name` is a string literal: check-deps reads it.
 */
export function requireTool(name, { install: hint, optional = false, paths = [] } = {}) {
  if (!hint) throw new ToolsError(`${name}: requireTool needs an install hint`);
  const onPath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .flatMap((dir) => (process.platform === "win32" ? [join(dir, `${name}.exe`), join(dir, name)] : [join(dir, name)]));
  const found = (paths.length ? paths : onPath).find(executable);
  if (found) return found;
  if (optional) return null;
  console.error(`${name} is missing: ${hint}`);
  process.exit(2);
}

/**
 * Where Playwright's "chrome" channel looks for the installed Google Chrome.
 * ref: https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/registry/index.ts
 */
export function chromePaths(platform = process.platform, env = process.env) {
  if (platform === "darwin") return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  if (platform === "linux") return ["/opt/google/chrome/chrome"];
  if (platform === "win32")
    return [env.LOCALAPPDATA, env.PROGRAMFILES, env["PROGRAMFILES(X86)"]]
      .filter(Boolean)
      .map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe"));
  return [];
}

// --- command line -----------------------------------------------------------------------

/** Runs a command; returns the exit code. */
export function main(argv, root = ROOT) {
  const [command, ...names] = argv;
  if (!["list", "check", "install", "toolchain"].includes(command)) throw new ToolsError(USAGE);
  const option = names.find((n) => n.startsWith("-"));
  if (option) throw new ToolsError(`unknown option ${option}\n${USAGE}`);
  if (command === "toolchain") {
    if (names.length) throw new ToolsError(`toolchain takes no argument\n${USAGE}`);
    const { channel, targets, components } = readToolchain(readText(root, "rust-toolchain.toml"));
    console.log(`channel=${channel}\ntargets=${targets.join(",")}\ncomponents=${components.join(",")}`);
    return 0;
  }
  const tools = cargoTools(root, names);
  if (command === "list") {
    console.log(tools.map((t) => `${t.name}@${t.version}`).join(", "));
    return 0;
  }
  return command === "check" ? check(tools) : install(tools);
}

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link, and is any argument when the
// module is imported from `node -e`.
const startedAsScript = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename;
  } catch {
    return false;
  }
})();
if (startedAsScript) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof ToolsError ? `tools: ${e.message}` : `tools: ${e.stack}`);
    process.exitCode = 2;
  }
}
