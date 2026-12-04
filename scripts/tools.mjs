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
//
// Each command takes every tool, or the ones named.
//   list     prints `<crate>@<version>, ...` on one line, the form of
//            taiki-e/install-action's `tool:` input
//   check    prints `tools <file>:<line> <crate>@<version> <state>: <install
//            command>` for each tool that is missing or of another version,
//            <file>:<line> being where its version is written
//   install  runs `cargo install --locked <crate>@<version>` for each tool
//            check would print, then checks them again
//
// The installed version is the first x.y.z the binary prints for `--version`
// (`cargo <sub> --version` for a `cargo-<sub>` crate), or for a binary that
// prints none, the version `cargo install --list` records.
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
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "usage: tools.mjs list|check|install [<crate>...]";
export const TABLE_NAME = "[workspace.metadata.tools]";
const TABLE = ["workspace", "metadata", "tools"];
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const PRINTED_VERSION = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;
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

/** Every tool: the table's, then wasm-bindgen-cli. */
export function cargoTools(root = ROOT) {
  const tools = tableTools(root);
  const lock = lockedVersion(readText(root, "Cargo.lock"), BINDGEN.crate);
  tools.push({ name: BINDGEN.name, version: lock.version, bin: BINDGEN.bin, at: `Cargo.lock:${lock.line}` });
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

/** The installed version of a tool, null when it is missing, "unknown" when nothing tells. */
function installedVersion(tool, cargoList) {
  const sub = /^cargo-(.+)$/.exec(tool.bin)?.[1];
  const [command, args] = sub ? ["cargo", [sub, "--version"]] : [tool.bin, ["--version"]];
  const r = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
  if (r.error?.code === "ENOENT") return null;
  if (sub && r.status !== 0 && /no such command/.test(r.stderr ?? "")) return null;
  const printed = PRINTED_VERSION.exec(`${r.stdout ?? ""}\n${r.stderr ?? ""}`)?.[1];
  return printed ?? cargoList().get(tool.name) ?? "unknown";
}

const installCommand = (t) => `cargo install --locked ${t.name}@${t.version}`;

/** The tools that are missing or of another version, each with its finding. */
function mismatched(tools) {
  let list;
  const cargoList = () => (list ??= installedByCargo());
  const out = [];
  for (const t of tools) {
    const installed = installedVersion(t, cargoList);
    if (installed === t.version) continue;
    const state =
      installed === null
        ? "is not installed"
        : installed === "unknown"
          ? "is installed, but its version cannot be read"
          : `is wanted, ${installed} is installed`;
    out.push({ tool: t, finding: `tools ${t.at} ${t.name}@${t.version} ${state}: ${installCommand(t)}` });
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
  for (const { tool } of mismatched(tools)) {
    console.error(`tools: ${installCommand(tool)}`);
    const r = spawnSync("cargo", ["install", "--locked", `${tool.name}@${tool.version}`], { stdio: "inherit" });
    if (r.status !== 0) throw new ToolsError(`${installCommand(tool)} failed (${r.error?.message ?? `exit ${r.status}`})`);
  }
  return check(tools);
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
 * is used, and returns its path: the first of `paths` that exists, else
 * `name` on PATH. A missing required tool prints `<name> is missing:
 * <install>` and exits 2; a missing optional one returns null, so the caller
 * keeps its skip. `name` is a string literal: check-deps reads it.
 */
export function requireTool(name, { install: hint, optional = false, paths = [] } = {}) {
  if (!hint) throw new ToolsError(`${name}: requireTool needs an install hint`);
  const onPath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .flatMap((dir) => (process.platform === "win32" ? [join(dir, `${name}.exe`), join(dir, name)] : [join(dir, name)]));
  const found = [...paths, ...onPath].find(executable);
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
  if (!["list", "check", "install"].includes(command)) throw new ToolsError(USAGE);
  const option = names.find((n) => n.startsWith("-"));
  if (option) throw new ToolsError(`unknown option ${option}\n${USAGE}`);
  const all = cargoTools(root);
  const unknown = names.filter((n) => !all.some((t) => t.name === n));
  if (unknown.length)
    throw new ToolsError(`not in ${TABLE_NAME} or Cargo.lock: ${unknown.join(", ")} (the tools: ${all.map((t) => t.name).join(", ")})`);
  const tools = names.length ? all.filter((t) => names.includes(t.name)) : all;
  if (command === "list") {
    console.log(tools.map((t) => `${t.name}@${t.version}`).join(", "));
    return 0;
  }
  return command === "check" ? check(tools) : install(tools);
}

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof ToolsError ? `tools: ${e.message}` : `tools: ${e.stack}`);
    process.exitCode = 2;
  }
}
