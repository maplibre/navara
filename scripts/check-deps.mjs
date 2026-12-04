#!/usr/bin/env node
// Checks the dependency rules of navara-engine-dev
// (references/dependencies.md) that a script can decide, and lists the
// dependencies a change adds, each a decision for the user.
//
//   node scripts/check-deps.mjs [--dir <checkout>] [--base <ref>] [--all]
//
// Repository-wide checks:
//   action-pinned      every `uses:` in .github/ and in composite actions
//                      names a full commit SHA with its tag in a comment, and
//                      every Docker image a sha256 digest (`uses: docker://`,
//                      a job's `container` and its `image`, a service's
//                      `image`, a docker action's `runs.image`)
//   release-age        pnpm-workspace.yaml holds `minimumReleaseAge` of at
//                      least a day, so a version published minutes ago is
//                      not installed
//   build-allowed      pnpm-workspace.yaml does not set
//                      `dangerouslyAllowAllBuilds`, which lets every package
//                      run install scripts
//   dep-readable       a package.yaml or package.json5 manifest (not read),
//                      and a line of pnpm-workspace.yaml it cannot read
//   tool-table         a workflow or cargo-make file installs a Cargo tool
//                      itself, with or without a version: the taiki-e/
//                      install-action `tool:` list, `cargo install` /
//                      `cargo binstall`, cargo-make's `install_crate`. A
//                      tool's version is written only in the root Cargo.toml
//                      [workspace.metadata.tools] (scripts/tools.mjs), and a
//                      workflow feeds install-action from a step that runs
//                      `node scripts/tools.mjs list` (`tool: ${{
//                      steps.<id>.outputs.<name> }}`), in the one shape
//                      fromToolTable names; any other spelling is a
//                      dep-readable finding
// Checks on the change (against the merge base of --base, by default
// upstream/main, origin/main or main; --all checks everything):
//   dep-source         a name the base had only as the repository's own
//                      package or crate now comes from a registry
//   dep-pinned         an added or changed npm spec, override or package
//                      extension names an exact version; an added or changed
//                      crate, patch, replacement or installed tool comes from
//                      crates.io; an added or changed entry of the tools
//                      table names an exact version
//   dep-readable       a line of a Cargo.toml (its tools table included), one
//                      that installs a tool, or a requireTool / require_tool
//                      call whose tool it cannot read, in a file the change
//                      touched
//
// New since the base, listed on stderr in one line (`<kind>:<name>
// (<file>:<line>)`, once per kind and name, at its first place): a package
// (`npm:`, a package extension's too), crate (`crate:`), action or Docker
// image (`action:`) or tool (`tool:`) the base did not use, a package that
// `allowBuilds: true` or `onlyBuiltDependencies` lets run install scripts
// and the base did not (`install-scripts:`), and a
// `minimumReleaseAgeExclude` entry the base did not have
// (`release-age-exempt:`). Each is a decision for the user, not a finding:
// the list does not change the exit code. Under --all, or without a base,
// nothing is listed.
//
// Tools: an entry of the tools table that the base did not have at that
// version, unless the base installed that tool at that version elsewhere
// (it only moved into the table); a tool a workflow or cargo-make file
// installs, and one a script declares with requireTool (scripts/tools.mjs)
// or require_tool (scripts/require-tool.sh), that the base neither
// installed, declared, had in its table nor had as a crate. Test files hold
// fixtures and are not read for declarations; a `cargo install --path` is
// the repository's own. A binary a script runs without requireTool or
// require_tool is not seen: review reads the spawn calls.
//
// Workspace packages (`workspace:`, `link:`, `file:`, `portal:`) and path or
// `workspace = true` crates inside the checkout are the repository's own and
// are not checked. Without a base (a shallow checkout) only the
// repository-wide checks run and the summary says so; under CI (`CI` set)
// that exits 2, as does a --base that does not resolve.
//
// The readers are hand-written and fail closed: a manifest, workflow or
// pnpm-workspace.yaml it cannot read at all, or a kind of file that yields no
// dependency across the checkout, exits 2, as do a root Cargo.toml without
// the tools table and a checkout without any requireTool / require_tool
// call (these two only without a base or when the base has them, so a
// branch from before them passes); a line it cannot read in a section it checks is a finding. The
// summary counts the table's tools and the tool declarations read.
//
// Exit 1 when a check fails, printing `<check> <file>:<line> <why>`, marked
// "unchanged since the base" when the file is as it was at the base; exit 2
// on a bad option or ref, a missing base under CI, or an input it cannot
// read.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { readToolTable, TABLE_NAME } from "./tools.mjs";

const WORKSPACE = "pnpm-workspace.yaml";
const MIN_RELEASE_AGE_MINUTES = 1440;

function usage(why) {
  console.error(`${why}\nusage: check-deps.mjs [--dir <checkout>] [--base <ref>] [--all]`);
  process.exit(2);
}
let values;
try {
  ({ values } = parseArgs({
    options: {
      dir: { type: "string" },
      base: { type: "string" },
      all: { type: "boolean" },
    },
  }));
} catch (e) {
  usage(e.message);
}
const ROOT = resolve(values.dir ?? join(dirname(fileURLToPath(import.meta.url)), ".."));

const rawGit = (...a) =>
  execFileSync("git", ["-c", "core.quotePath=false", ...a], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });
/** git that exits 2 on failure: a check that did not run is not a finding. */
const git = (...a) => {
  try {
    return rawGit(...a);
  } catch (e) {
    usage(`git ${a.join(" ")} failed: ${e.message}`);
  }
};
/** Text with a byte order mark and CRLF line ends removed; line numbers stay. */
const normalize = (text) => text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
const read = (f) => normalize(readFileSync(join(ROOT, f), "utf8"));
/** A file's text at a commit, or null when it is not there. */
const rawShow = (rev, f) => {
  try {
    return normalize(rawGit("show", `${rev}:${f}`));
  } catch {
    return null;
  }
};
/** An input this script cannot read: nothing of it was checked. */
const cannotRead = (what, why) => {
  console.error(`check-deps: cannot read ${what}: ${why}`);
  process.exit(2);
};
/** Whether a text holds anything but blank and comment lines. */
const hasContent = (text) => text.split("\n").some((l) => l.trim() !== "" && !l.trim().startsWith("#"));
const failures = [];
const fail = (check, where, why) => {
  const line = `${check} ${where} ${why}`;
  if (!failures.includes(line)) failures.push(line);
};
/** The line of `needle`, searched from `after` when that is found. */
const lineOf = (text, needle, after) => {
  const from = after === undefined ? 0 : Math.max(0, text.indexOf(after));
  const i = text.indexOf(needle, from);
  return i < 0 ? 1 : text.slice(0, i).split("\n").length;
};

// --- the base ---------------------------------------------------------------------

function findBase() {
  if (values.all) return null;
  const refs = values.base ? [values.base] : ["upstream/main", "origin/main", "main"];
  for (const ref of refs) {
    try {
      rawGit("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    } catch {
      if (values.base) usage(`--base ${values.base} is not a commit`);
      continue;
    }
    try {
      return rawGit("merge-base", ref, "HEAD").trim();
    } catch {
      if (values.base) usage(`--base ${values.base} shares no history with HEAD`);
    }
  }
  return null;
}
const base = findBase();
// CI needs the change checks: a checkout without the history to find a base
// fails instead of passing on the repository-wide part.
if (!values.all && base === null && !["", "0", "false"].includes(process.env.CI ?? ""))
  usage("check-deps: no base found under CI (upstream/main, origin/main or main): fetch the history (fetch-depth: 0) or pass --base");
const checkChange = values.all || base !== null;

/** Dependencies new since the base, `<kind>:<name> (<file>:<line>)`, each a
 * decision for the user; the first place a kind and name is met is kept. */
const added = new Map();
const noteNew = (kind, name, where) => {
  if (base && !added.has(`${kind}:${name}`)) added.set(`${kind}:${name}`, where);
};

const nul = (out) => out.split("\0").filter(Boolean);
// In path order, tracked or not, so the first place of a new dependency does
// not depend on whether its file is committed.
const nowFiles = nul(git("ls-files", "-z", "--cached", "--others", "--exclude-standard"))
  .filter((f) => existsSync(join(ROOT, f)) && !f.includes("node_modules/"))
  .sort();
const baseFiles = base ? nul(git("ls-tree", "-r", "-z", "--name-only", base)) : [];
const atBase = (f) => {
  if (!base) return null;
  return rawShow(base, f);
};

// --- npm ----------------------------------------------------------------------

const NPM_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
/** The repository's own package: a workspace spec, or a local path inside the
 * checkout that is not a tarball. */
const own = (spec, manifest) => {
  if (spec.startsWith("workspace:")) return true;
  const local = /^(link:|file:|portal:)(.*)$/.exec(spec);
  if (!local || /\.(tgz|tar\.gz|tar)$/.test(local[2])) return false;
  const target = resolve(ROOT, dirname(manifest), local[2]);
  return target === ROOT || target.startsWith(`${ROOT}/`);
};
const exact = (spec) => /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(spec);

/** [name, spec, field] of every dependency in a package.json text; a
 * manifest of the checkout (`file`) that does not parse exits 2. */
function npmDeps(text, file) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    if (file) cannotRead(file, e.message);
    return [];
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    if (file) cannotRead(file, "not a JSON object");
    return [];
  }
  const out = [];
  for (const field of NPM_FIELDS)
    for (const [name, spec] of Object.entries(json[field] ?? {}))
      out.push([name, String(spec), field]);
  return out;
}
const isManifest = (f) => /(^|\/)package\.json$/.test(f);
// pnpm also reads package.yaml and package.json5, which this script does not
// parse: they are reported, not passed.
for (const f of nowFiles.filter((f) => /(^|\/)package\.(yaml|json5)$/.test(f)))
  fail("dep-readable", `${f}:1`, "a package.yaml or package.json5 manifest is not checked: use package.json");

// Names the repository used at the base, in any manifest.
const baseNpm = new Set();
const baseOwnNpm = new Set();
for (const f of baseFiles.filter(isManifest))
  for (const [name, spec] of npmDeps(atBase(f) ?? "")) {
    if (own(spec, f)) baseOwnNpm.add(name);
    else baseNpm.add(name);
  }

let npmCount = 0;
const npmManifests = nowFiles.filter(isManifest);
for (const f of npmManifests) {
  const text = read(f);
  const deps = npmDeps(text, f);
  npmCount += deps.length;
  if (!checkChange) continue;
  const before = new Map(npmDeps(atBase(f) ?? "").map(([n, s, fld]) => [`${fld}:${n}`, s]));
  for (const [name, spec, field] of deps) {
    if (own(spec, f)) continue;
    const where = `${f}:${lineOf(text, `"${name}"`, `"${field}"`)}`;
    // A name the repository had only as its own package, now resolved from
    // a registry: the dependency-confusion pattern.
    if (baseOwnNpm.has(name) && !baseNpm.has(name))
      fail("dep-source", where, `${name} was a workspace or local package and now comes from a registry: keep its workspace or local spec`);
    if (!baseNpm.has(name)) noteNew("npm", name, where);
    const changed = values.all || before.get(`${field}:${name}`) !== spec;
    if (changed && field !== "peerDependencies" && !exact(spec))
      fail("dep-pinned", where, `${name}@${spec} is not an exact version from the registry`);
  }
}
if (npmManifests.length && npmCount === 0)
  cannotRead("package.json", `no dependency read from any of ${npmManifests.length} manifest(s)`);

// --- crates ------------------------------------------------------------------

/** TOML key segments, dotted, each bare or quoted. */
function keySegments(key) {
  const out = [];
  for (const m of key.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([\w-]+))\s*(?:\.|$)/g))
    out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// Cargo still reads the underscore spellings.
const DEP_KINDS = ["dependencies", "dev-dependencies", "build-dependencies", "dev_dependencies", "build_dependencies"];
/**
 * The length of the start of a key path (table header and dotted key
 * joined) that names a list of dependencies, or 0: the next segment is a
 * crate and the rest its spec keys.
 */
function depListLength(path) {
  const at = (i) => DEP_KINDS.includes(path[i]);
  if (at(0) || path[0] === "replace") return 1;
  if ((path[0] === "workspace" && at(1)) || (path[0] === "patch" && path.length > 1)) return 2;
  if (path[0] === "target" && at(2)) return 3;
  return 0;
}

/** The crate a key names: `name`, or `name:version` under [replace]. */
const crateName = (key) => key.replace(/:.*$/, "");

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
/** Strings blanked at the same length, so a key inside one is never read. */
const maskStrings = (text) =>
  text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => `${m[0]}${"_".repeat(m.length - 2)}${m[0]}`);
/** Brackets opened minus brackets closed, outside strings. */
const bracketDepth = (text) => {
  const masked = maskStrings(text);
  return (masked.match(/[[{]/g) ?? []).length - (masked.match(/[\]}]/g) ?? []).length;
};
/** A key of a spec, outside its strings. */
const KEY = (keys) => new RegExp(`(?:^|[\\s{,.])(?:${keys})\\s*=\\s*`);
/** The string value of `key = "…"` in a spec, or null without the key. */
function specValue(spec, key) {
  const m = KEY(key).exec(maskStrings(spec));
  if (!m) return null;
  const s = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(spec.slice(m.index + m[0].length));
  return s ? (s[1] ?? s[2]) : "";
}
const KV = /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+))*)\s*=\s*(.+)$/;

/**
 * Dependencies of a Cargo.toml: name (the `package =` it renames to, if
 * any), spec (all its keys), line, section; the lines of dependency sections
 * and the table headers it cannot read; and how many headers it read. A
 * dependency may be a key of its list, a table, or a dotted key in any
 * table (`dependencies.x = "1"` at the top level).
 */
function crates(text) {
  const deps = new Map();
  const unreadable = [];
  let headers = 0;
  // The current table's key path; null inside an array of tables.
  let section = [];
  let pending = null;
  /** Adds `path` (header and key) to its dependency; false when it names none. */
  const add = (path, spec, line) => {
    const n = depListLength(path);
    if (n === 0 || path.length <= n) return false;
    const sect = path.slice(0, n).join(".");
    const name = crateName(path[n]);
    const entry = deps.get(`${sect}:${name}`) ?? { name, spec: "", line, section: sect };
    const rest = path.slice(n + 1);
    if (spec !== null) entry.spec += ` ${rest.length ? `${rest.join(".")} = ` : ""}${spec}`;
    deps.set(`${sect}:${name}`, entry);
    return true;
  };
  text.split("\n").forEach((raw, i) => {
    const line = stripComment(raw);
    // A value whose brackets open across lines continues here.
    if (pending) {
      pending.value += ` ${line.trim()}`;
      pending.depth += bracketDepth(line);
      if (pending.depth <= 0) {
        pending.done(pending.value);
        pending = null;
      }
      return;
    }
    const trimmed = line.trim();
    if (trimmed === "") return;
    // `[[bin]]` and other arrays of tables end a dependency section.
    if (trimmed.startsWith("[[")) {
      headers++;
      section = null;
      return;
    }
    if (trimmed.startsWith("[")) {
      const header = /^\[\s*((?:"[^"]*"|'[^']*'|[^\[\]"'])+?)\s*\]$/.exec(trimmed);
      section = null;
      if (!header) {
        unreadable.push({ line: i + 1, section: null });
        return;
      }
      headers++;
      section = keySegments(header[1]);
      add(section, null, i + 1);
      return;
    }
    if (!section) return;
    const kv = KV.exec(line);
    if (!kv) {
      if (depListLength(section) > 0) unreadable.push({ line: i + 1, section: section.join(".") });
      return;
    }
    const path = [...section, ...keySegments(kv[1])];
    const done = (value) => add(path, value, i + 1);
    const depth = bracketDepth(kv[2]);
    if (depth > 0) pending = { value: kv[2], depth, done };
    else done(kv[2]);
  });
  if (pending) pending.done(pending.value);
  // A renamed dependency (`foo = { package = "bar" }`) is the crate `bar`.
  for (const d of deps.values()) {
    const renamed = specValue(d.spec, "package");
    if (renamed) d.name = renamed;
  }
  return { deps: [...deps.values()], unreadable, headers };
}
/** A `workspace = true` crate, or a path crate inside the checkout. */
function localCrate(spec, manifest) {
  if (/(?:^|[\s{,.])workspace\s*=\s*true\b/.test(maskStrings(spec))) return true;
  const path = specValue(spec, "path");
  if (path === null) return false;
  const target = resolve(ROOT, dirname(manifest), path);
  return target === ROOT || target.startsWith(`${ROOT}/`);
}
const isCargo = (f) => /(^|\/)Cargo\.toml$/.test(f);

const baseCrates = new Set();
const baseOwnCrates = new Set();
for (const f of baseFiles.filter(isCargo))
  for (const d of crates(atBase(f) ?? "").deps) (localCrate(d.spec, f) ? baseOwnCrates : baseCrates).add(d.name);

const cargoFiles = nowFiles.filter(isCargo);
let crateCount = 0;
for (const f of cargoFiles) {
  const text = read(f);
  const now = crates(text);
  if (now.headers === 0 && hasContent(text)) cannotRead(f, "no TOML table header read");
  crateCount += now.deps.length;
  if (!checkChange) continue;
  // A line it cannot read may add a crate: reported where the change
  // touched the file.
  if (values.all || atBase(f) !== text)
    for (const u of now.unreadable)
      fail(
        "dep-readable",
        `${f}:${u.line}`,
        `cannot read this line${u.section ? ` of [${u.section}]` : " (a table header)"}: write it as \`[section]\` and \`name = { version = "…", … }\``,
      );
  const before = new Map(crates(atBase(f) ?? "").deps.map((d) => [`${d.section}:${d.name}`, d.spec.trim()]));
  for (const d of now.deps) {
    const where = `${f}:${d.line}`;
    const patch = /^(patch\.|replace)/.test(d.section);
    const local = localCrate(d.spec, f);
    // A patch replaces a crate everywhere: a local path counts too.
    if (local && !patch) continue;
    if (baseOwnCrates.has(d.name) && !baseCrates.has(d.name) && !local)
      fail("dep-source", where, `${d.name} was a path or workspace crate and now comes from a registry: keep its path or workspace spec`);
    if (!baseCrates.has(d.name)) noteNew("crate", d.name, where);
    const changed = values.all || before.get(`${d.section}:${d.name}`) !== d.spec.trim();
    // A path outside the checkout is not crates.io either.
    if (changed && (KEY("git|url|registry|registry-index|path").test(maskStrings(d.spec)) || patch))
      fail("dep-pinned", where, `${d.name} does not come from crates.io (${d.section})`);
  }
}
if (cargoFiles.length && crateCount === 0)
  cannotRead("Cargo.toml", `no dependency read from any of ${cargoFiles.length} manifest(s)`);

// --- GitHub Actions ----------------------------------------------------------------

const isWorkflow = (f) => /^\.github\/.*\.ya?ml$/.test(f) || /(^|\/)action\.ya?ml$/.test(f);

/**
 * Keys of a block-style YAML text with their path from the top level; a list
 * item is a `-<line>` segment, so the keys of one item share a prefix. A
 * block scalar (`|`, `>`) is one value, its lines joined, with its
 * indicator (`|`, `>-`, …) as `block`; a
 * flow collection stays text, and a list item that is one is an entry whose
 * path ends at the item. Lines it cannot place are skipped: callers read
 * what they need from it and fail closed on the rest.
 */
function yamlKeys(text) {
  const out = [];
  const stack = [];
  let block = null;
  text.split("\n").forEach((raw, i) => {
    const indent = /^ */.exec(raw)[0].length;
    if (block) {
      if (raw.trim() === "" || indent > block.indent) {
        block.entry.value += `${raw.trim()}\n`;
        return;
      }
      block = null;
    }
    if (raw.trim() === "" || raw.trim().startsWith("#")) return;
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    let rest = raw.slice(indent);
    let at = indent;
    const dash = /^-(?:\s+|$)/.exec(rest);
    if (dash) {
      stack.push({ indent, key: `-${i + 1}` });
      at += dash[0].length;
      rest = rest.slice(dash[0].length);
      if (/^[[{]/.test(rest)) {
        out.push({ path: stack.map((e) => e.key), value: rest.replace(/(^|\s)#.*$/, "").trim(), line: i + 1 });
        return;
      }
    }
    const kv = /^("[^"]*"|'[^']*'|[^\s"'#{[][^:#]*?)\s*:(?:\s+(.*))?$/.exec(rest);
    if (!kv) return;
    const entry = {
      path: [...stack.map((e) => e.key), kv[1].replace(/^(["'])(.*)\1$/, "$2")],
      value: (kv[2] ?? "").replace(/(^|\s)#.*$/, "").trim(),
      line: i + 1,
    };
    out.push(entry);
    stack.push({ indent: at, key: entry.path.at(-1) });
    if (/^[|>][-+0-9]*$/.test(entry.value)) {
      entry.block = entry.value;
      entry.value = "";
      block = { entry, indent: at };
    }
  });
  return out;
}

/**
 * Docker images where GitHub Actions reads one: a job's `container` (an
 * image, or a map with `image`), a service's `image` (or its flow map), and a
 * docker action's `runs.image` when it is not a local Dockerfile. The same
 * key elsewhere (a step's `with:` input, a script) is not an image.
 */
function images(text) {
  const out = [];
  const unquote = (v) => v.replace(/^(["'])(.*)\1$/, "$2");
  const push = (value, line) => {
    const image = unquote(value).replace(/^docker:\/\//, "");
    const [ref, digest] = image.split("@");
    out.push({ action: `docker://${image}`, repo: `docker://${ref.replace(/:[^/:]+$/, "")}`, ref: digest ?? "", line, docker: true });
  };
  // A flow map's image; a map without one is pushed whole and fails the pin.
  const fromFlow = (value, line) => push(/(?:^|[{,\s])image:\s*([^\s,}]+)/.exec(value)?.[1] ?? value, line);
  for (const { path, value, line } of yamlKeys(text)) {
    if (path[0] === "jobs" && path[2] === "container") {
      if (path.length === 3 && value) (value.startsWith("{") ? fromFlow : push)(value, line);
      else if (path.length === 4 && path[3] === "image") push(value, line);
    } else if (path[0] === "jobs" && path[2] === "services") {
      if (path.length === 4 && value.startsWith("{")) fromFlow(value, line);
      else if (path.length === 5 && path[4] === "image") push(value, line);
    } else if (path.length === 2 && path[0] === "runs" && path[1] === "image") {
      if (/^["']?docker:\/\//.test(value)) push(value, line);
      else out.push({ local: true });
    }
  }
  return out;
}

/** An action a `uses:` names, with whether its line ends in a tag comment. */
function usesEntry(name, ref, line, tagged) {
  if (name.startsWith("./")) return { local: true };
  // A Docker image is pinned by digest and known by its name without the tag.
  if (name.startsWith("docker://")) return { action: name, repo: name.replace(/:[^/:]+$/, ""), ref: ref ?? "", line, docker: true };
  return { action: name, repo: name.split("/").slice(0, 2).join("/"), ref: ref ?? "", line, tagged };
}
const USES_VALUE = /^([^@\s"'#,}\]]+)(?:@([^\s"'#,}\]]+))?$/;
const USES_IN_FLOW = /(?:^|[\s{,[])(["']?)uses\1\s*:\s*["']?([^@\s"'#,}\]]+)(?:@([^\s"'#,}\]]+))?/g;
/**
 * The actions and images of a workflow or action file: each `uses:` key
 * yamlKeys reads (not a comment, nor text in a block scalar) and each
 * `uses:` inside a flow collection. A `uses:` whose value it cannot read
 * (on the next line, a block scalar) is `unreadable`.
 */
function uses(text) {
  const raw = text.split("\n");
  // A tag comment after `value` on the line.
  const tagged = (line, value) => {
    const rest = raw[line - 1].slice(raw[line - 1].lastIndexOf(value) + value.length);
    return /\s#\s*\S/.test(rest);
  };
  const out = images(text);
  for (const { path, value, line, block } of yamlKeys(text)) {
    if (path.at(-1) === "uses") {
      // A block scalar's value ends in a newline, which the pattern rejects.
      const m = USES_VALUE.exec(value.replace(/^(["'])(.*)\1$/, "$2"));
      out.push(m ? usesEntry(m[1], m[2], line, tagged(line, value)) : { line, unreadable: true });
    } else if (!block && /^[[{]/.test(value))
      for (const m of value.matchAll(USES_IN_FLOW)) out.push(usesEntry(m[2], m[3], line, tagged(line, value)));
  }
  return out;
}
const baseActions = new Set();
for (const f of baseFiles.filter(isWorkflow)) for (const u of uses(atBase(f) ?? "")) if (u.repo) baseActions.add(u.repo);

const workflows = nowFiles.filter(isWorkflow);
let useCount = 0;
for (const f of workflows) {
  const text = read(f);
  if (yamlBlocks(text).blocks.size === 0 && hasContent(text)) cannotRead(f, "no top-level key read");
  for (const { action, repo, ref, line, docker, tagged, local, unreadable } of uses(text)) {
    useCount++;
    if (local) continue;
    const where = `${f}:${line}`;
    if (unreadable) {
      fail("action-pinned", where, "cannot read this `uses:` value: write `uses: <owner>/<repo>@<full SHA> # <tag>` on the key's line");
      continue;
    }
    if (docker ? !/^sha256:[0-9a-f]{64}$/.test(ref) : !/^[0-9a-f]{40}$/.test(ref))
      fail("action-pinned", where, `${action}${ref ? `@${ref}` : ""} is not pinned to a ${docker ? "sha256 digest" : "full commit SHA"}`);
    else if (!docker && !tagged)
      fail("action-pinned", where, `${action}@${ref} has no tag in a comment: add the release it is after the SHA (\`# v1.2.3\`)`);
    if (!baseActions.has(repo)) noteNew("action", repo, where);
  }
}
if (workflows.length && useCount === 0)
  cannotRead("the workflows", `no \`uses:\` or image read from any of ${workflows.length} file(s)`);

// --- install-time tools ----------------------------------------------------------------

const isMake = (f) => /(^|\/)(Makefile\.toml|makes\/[^/]+\.toml)$/.test(f);
// cargo install options that take a value; the value is not a crate.
const CARGO_VALUE_FLAGS = new Set(["--version", "--vers", "--git", "--branch", "--tag", "--rev", "--path", "--root", "--registry", "--index", "--features", "-F", "--target", "--target-dir", "--profile", "--jobs", "-j", "--bin", "--example", "--config", "-Z", "--color"]);

/** Crates the `cargo install` / `cargo binstall` commands of a line install. */
function cargoInstalls(line, at) {
  const out = [];
  const code = line.replace(/(^|\s)#.*$/, "");
  for (const m of code.matchAll(/\bcargo(?:\s+(?:\+\S+\s+)?b?install|-binstall)\b([^;&|)>`'"]*)/g)) {
    const words = m[1].trim().split(/\s+/).filter(Boolean);
    const names = [];
    let version = null;
    let git = false;
    let path = false;
    let unreadable = false;
    for (let i = 0; i < words.length; i++) {
      const [flag, inline] = words[i].split(/=(.*)/s);
      if (flag.startsWith("-")) {
        if (!CARGO_VALUE_FLAGS.has(flag)) continue;
        const value = inline ?? words[++i];
        if (flag === "--version" || flag === "--vers") version = value;
        if (["--git", "--registry", "--index"].includes(flag)) git = true;
        if (flag === "--path") path = true;
      } else if (/^[A-Za-z0-9_-]+(@\S+)?$/.test(words[i])) names.push(words[i]);
      else unreadable = true;
    }
    // `--path` installs the repository's own crate; `--list` installs nothing.
    if ((path && !git) || words.includes("--list")) continue;
    if (unreadable || names.length === 0) {
      out.push({ line: at, unreadable: true });
      continue;
    }
    for (const n of names) {
      const [name, own] = n.split("@");
      out.push({ name, version: own ?? version, git, line: at });
    }
  }
  return out;
}

/** The keys directly under `prefix`. */
const childKeys = (keys, prefix) =>
  keys.filter((k) => k.path.length === prefix.length + 1 && prefix.every((seg, i) => k.path[i] === seg));

/**
 * Whether a `tool:` value is the table's tools: the output of an earlier step
 * of the same job in exactly this shape, and nothing else read as it.
 *
 *   - id: <id>               (and `name:`, nothing else: no shell,
 *     run: |                  working-directory, env, if, …)
 *       <out>=$(node scripts/tools.mjs list <crate>...)
 *       echo "<out>=$<out>" >> "$GITHUB_OUTPUT"
 *
 * with no `defaults` in the workflow or the job, and an install step whose
 * `with:` holds only `tool` and `fallback: none`.
 */
function fromToolTable(value, step, keys) {
  const m = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}$/.exec(value);
  if (!m) return false;
  const [, id, name] = m;
  const unquote = (v) => v.replace(/^(["'])(.*)\1$/, "$2");
  const withKeys = childKeys(keys, [...step.path.slice(0, -1), "with"]);
  const fallback = withKeys.find((k) => k.path.at(-1) === "fallback");
  if (withKeys.length !== 2 || !withKeys.some((k) => k.path.at(-1) === "tool") || unquote(fallback?.value ?? "") !== "none") return false;
  // `defaults.run` (a shell or directory) changes how every run block runs.
  const jobPath = step.path[0] === "jobs" ? step.path.slice(0, 2) : null;
  if (keys.some((k) => (k.path.length === 1 && k.path[0] === "defaults") || (jobPath && childKeys(keys, jobPath).includes(k) && k.path.at(-1) === "defaults")))
    return false;
  // The steps of one job share the path up to their list item.
  const job = step.path.slice(0, -2).join("\0");
  const idKey = keys.find(
    (k) => k.path.at(-1) === "id" && unquote(k.value) === id && k.path.slice(0, -2).join("\0") === job && k.line < step.line,
  );
  if (!idKey) return false;
  const listKeys = childKeys(keys, idKey.path.slice(0, -1));
  if (!listKeys.every((k) => ["name", "id", "run"].includes(k.path.at(-1)))) return false;
  const run = listKeys.find((k) => k.path.at(-1) === "run");
  const exact = new RegExp(
    `^${name}=\\$\\(node scripts/tools\\.mjs list(?: [A-Za-z0-9_-]+)+\\)\\necho "${name}=\\$${name}" >> "\\$GITHUB_OUTPUT"\\n*$`,
  );
  return run?.block === "|" && exact.test(run.value);
}

/** taiki-e/install-action steps of a workflow: their `tool:` lists. */
function installActionTools(text) {
  const out = [];
  const keys = yamlKeys(text);
  for (const u of uses(text)) {
    if (u.repo !== "taiki-e/install-action") continue;
    const step = keys.find((k) => k.line === u.line && k.path.at(-1) === "uses");
    const tools = step && keys.find((k) => k.path.join("\0") === [...step.path.slice(0, -1), "with", "tool"].join("\0"));
    if (!tools || !tools.value) {
      out.push({ line: u.line, unreadable: true });
      continue;
    }
    if (fromToolTable(tools.value, step, keys)) continue;
    // A block scalar's lines start below its key.
    const lines = tools.value.split("\n");
    lines.forEach((entry, j) => {
      for (const spec of entry.replace(/^(["'])(.*)\1$/, "$2").split(",")) {
        if (!spec.trim()) continue;
        const [name, version] = spec.trim().split("@");
        const line = lines.length > 1 ? tools.line + 1 + j : tools.line;
        if (/^[A-Za-z0-9_-]+$/.test(name)) out.push({ name, version: version ?? null, git: false, line });
        else out.push({ line, unreadable: true });
      }
    });
  }
  return out;
}

/**
 * cargo-make `install_crate` (a name, an inline table, or a
 * `[...install_crate]` table) and `args = ["install", …]` of a cargo task.
 */
function installCrates(text) {
  const out = [];
  let table = null;
  const close = () => {
    if (table) out.push(table.name ? table : { line: table.line, unreadable: true });
    table = null;
  };
  // The strings of a TOML array, either quote.
  const strings = (value) => [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((w) => w[1] ?? w[2]);
  text.split("\n").forEach((raw, i) => {
    const line = stripComment(raw).trim();
    if (line.startsWith("[")) {
      close();
      const header = /^\[\s*((?:"[^"]*"|'[^']*'|[^\[\]"'])+?)\s*\]$/.exec(line);
      if (header && keySegments(header[1]).at(-1) === "install_crate") table = { name: null, version: null, git: false, line: i + 1 };
      return;
    }
    const kv = KV.exec(line);
    // A key, quoted or not; a dotted `install_crate.<field>` it cannot read.
    const key = kv ? keySegments(kv[1]) : [];
    if (table) {
      const value = () => specValue(`v = ${kv[2]}`, "v");
      if (key.join(".") === "crate_name") table.name = value();
      if (key.join(".") === "version") table.version = value();
      if (key.join(".") === "min_version") table.version = `>=${value()}`;
      return;
    }
    if (key[0] === "install_crate" && key.length > 1) {
      out.push({ line: i + 1, unreadable: true });
      return;
    }
    if (key.join(".") === "args" && /^\[/.test(kv[2])) {
      const words = strings(kv[2]);
      const closed = /\]\s*$/.test(kv[2]);
      // An array continued on the next line may start with `install` there.
      if (!closed && words.length === 0) {
        out.push({ line: i + 1, unreadable: true });
        return;
      }
      if (!/^b?install$/.test(words[0] ?? "")) return;
      out.push(...cargoInstalls(`cargo ${words.join(" ")}`, i + 1));
      if (!closed) out.push({ line: i + 1, unreadable: true });
      return;
    }
    if (key.join(".") !== "install_crate") return;
    const value = kv[2].trim();
    if (/^(true|false)$/.test(value)) return;
    const name = /^(["'])([A-Za-z0-9_-]+)\1$/.exec(value)?.[2] ?? (value.startsWith("{") && value.endsWith("}") ? specValue(value, "crate_name") : null);
    if (!name) {
      out.push({ line: i + 1, unreadable: true });
      return;
    }
    const version = value.startsWith("{") ? specValue(value, "version") ?? (specValue(value, "min_version") === null ? null : `>=${specValue(value, "min_version")}`) : null;
    out.push({ name, version, git: false, line: i + 1 });
  });
  close();
  return out;
}

/** Install-time tools a workflow or cargo-make file installs. */
function toolsOf(f, text) {
  const out = isWorkflow(f) ? installActionTools(text) : installCrates(text);
  text.split("\n").forEach((line, i) => out.push(...cargoInstalls(line, i + 1)));
  return out;
}

const isToolFile = (f) => isWorkflow(f) || isMake(f);
const toolSpec = (t) => `${t.name}@${t.version ?? ""}${t.git ? " git" : ""}`;
const TOOLS_FILE = "Cargo.toml";
/** How a Cargo tool is installed: through the table, by scripts/tools.mjs. */
const throughTable = (crate) =>
  `give its version in ${TOOLS_FILE} ${TABLE_NAME} and install it with \`node scripts/tools.mjs install ${crate}\`; a workflow gives taiki-e/install-action \`tool: \${{ steps.<id>.outputs.<name> }}\` from a step that runs \`node scripts/tools.mjs list ${crate}\``;
const baseTools = new Set();
const baseToolSpecs = new Set();
for (const f of baseFiles.filter(isToolFile))
  for (const t of toolsOf(f, atBase(f) ?? ""))
    if (t.name) {
      baseTools.add(t.name);
      baseToolSpecs.add(toolSpec(t));
    }
const tableAtBase = new Map(readToolTable(atBase(TOOLS_FILE) ?? "").tools.map((t) => [t.name, t.version]));
// A Cargo tool installed anywhere but through the table, with or without a
// version, is a finding wherever it is: the table is the one place a tool's
// version is written.
for (const f of nowFiles.filter(isToolFile)) {
  const text = read(f);
  for (const t of toolsOf(f, text)) {
    const where = `${f}:${t.line}`;
    if (t.unreadable) {
      if (checkChange && (values.all || atBase(f) !== text))
        fail("dep-readable", where, `cannot read the tools this line installs: ${throughTable("<crate>")}`);
      continue;
    }
    if (checkChange && !baseTools.has(t.name) && !baseCrates.has(t.name) && !tableAtBase.has(t.name)) noteNew("tool", t.name, where);
    if (t.git) {
      if (checkChange && (values.all || !baseToolSpecs.has(toolSpec(t))))
        fail("dep-pinned", where, `${t.name} does not come from crates.io (installed from git or another registry)`);
    } else
      fail("tool-table", where, `${t.name}${t.version ? `@${t.version}` : ""} is installed outside scripts/tools.mjs: ${throughTable(t.name)}`);
  }
}

// --- the tools table ----------------------------------------------------------------
// An entry added, or one whose version changed, is a decision; a tool the base
// installed elsewhere at the same version only moved into the table.
// A checkout without a root Cargo.toml has no Cargo tools to record.
const hasRootCargo = existsSync(join(ROOT, TOOLS_FILE));
const toolTable = readToolTable(hasRootCargo ? read(TOOLS_FILE) : "");
// A branch from before the table is not failed for lacking it.
const baseHadTable = readToolTable(atBase(TOOLS_FILE) ?? "").present;
if (hasRootCargo && !toolTable.present && (!base || baseHadTable))
  cannotRead(TOOLS_FILE, `no ${TABLE_NAME} in the root Cargo.toml`);
{
  const text = hasRootCargo ? read(TOOLS_FILE) : "";
  const table = toolTable;
  const changedFile = values.all || atBase(TOOLS_FILE) !== text;
  for (const line of table.unreadable)
    if (checkChange && changedFile)
      fail("dep-readable", `${TOOLS_FILE}:${line}`, `cannot read this line of ${TABLE_NAME}: write each tool once, as <crate> = "<x.y.z>"`);
  for (const t of table.tools) {
    const where = `${TOOLS_FILE}:${t.line}`;
    if (!values.all && tableAtBase.get(t.name) === t.version) continue;
    if (!exact(t.version)) fail("dep-pinned", where, `${t.name} = "${t.version}" in ${TABLE_NAME} is not an exact version`);
    if (!baseToolSpecs.has(toolSpec({ name: t.name, version: t.version }))) noteNew("tool", t.name, where);
  }
}

// --- tools no manifest holds -----------------------------------------------------------
// requireTool (scripts/tools.mjs) in Node scripts and require_tool
// (scripts/require-tool.sh) in shell scripts, cargo-make files and workflows
// declare them where they are used. Test files hold fixtures, not uses.

const isJs = (f) => /\.(mjs|cjs|js|mts|cts|ts|tsx)$/.test(f);
const declaresTools = (f) =>
  (isJs(f) || /\.(sh|bash)$/.test(f) || isToolFile(f)) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
const REQUIRES = "requireTool|require_tool";

/** The tools a line of `f` requires, `{ name, line }`, or `{ line, unreadable }`. */
function requiredOn(f, text, line) {
  const out = [];
  const code = text.trim();
  if (isJs(f)) {
    if (/^(\/\/|\/?\*)/.test(code)) return out;
    for (const m of text.matchAll(/(?<!function\s+)\brequireTool\s*\(/g)) {
      const name = /^\s*(["'`])([A-Za-z0-9._-]+)\1/.exec(text.slice(m.index + m[0].length))?.[2];
      out.push(name ? { name, line } : { line, unreadable: true });
    }
  } else {
    if (code.startsWith("#")) return out;
    for (const m of text.matchAll(/(?:^|[\s;&|(!{])require_tool[ \t]+(\S+)/g)) {
      const name = /^(["']?)([A-Za-z0-9._-]+)\1$/.exec(m[1])?.[2];
      out.push(name ? { name, line } : { line, unreadable: true });
    }
  }
  return out;
}

/** `git grep` lines of a tree (`rev`, or the working tree with null) that mention a requirement. */
function requireLines(rev) {
  let out;
  try {
    out = rawGit("grep", "-z", "-n", "-I", ...(rev ? [] : ["--untracked"]), "-E", REQUIRES, ...(rev ? [rev] : []));
  } catch (e) {
    // 1 is "no line matched".
    if (e.status === 1) return [];
    usage(`git grep failed: ${e.message}`);
  }
  return out
    .split("\n")
    .filter(Boolean)
    .map((record) => {
      const [path, line, text] = record.split("\0");
      return { file: rev ? path.slice(rev.length + 1) : path, line: Number(line), text };
    })
    .filter((r) => declaresTools(r.file))
    .sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}

const baseRequired = new Set();
let baseDeclarations = 0;
if (base)
  for (const r of requireLines(base))
    for (const t of requiredOn(r.file, r.text, r.line)) {
      baseDeclarations++;
      if (t.name) baseRequired.add(t.name);
    }
const knownTool = (name) => baseRequired.has(name) || baseTools.has(name) || baseCrates.has(name) || tableAtBase.has(name);
let declarations = 0;
for (const r of requireLines(null)) {
  if (!existsSync(join(ROOT, r.file))) continue;
  for (const t of requiredOn(r.file, r.text, r.line)) {
    declarations++;
    if (!checkChange) continue;
    const where = `${r.file}:${t.line}`;
    if (t.unreadable) {
      if (values.all || atBase(r.file) !== read(r.file))
        fail("dep-readable", where, "cannot read the tool this line requires: write its name as a string literal in requireTool, or as a plain word after require_tool");
      continue;
    }
    if (!knownTool(t.name)) noteNew("tool", t.name, where);
  }
}
// A scan that finds nothing would list no new tool: it checked nothing.
if (declarations === 0 && (!base || baseDeclarations > 0))
  cannotRead("the tool declarations", "no requireTool or require_tool call across the checkout");

// --- pnpm config ---------------------------------------------------------------------

/**
 * Top-level YAML keys with their indented lines (blank and comment lines
 * kept), and the top-level lines that are none of these.
 */
function yamlBlocks(text) {
  const blocks = new Map();
  const unreadable = [];
  let current = null;
  text.split("\n").forEach((line, i) => {
    const top = /^(['"]?)([\w-]+)\1\s*:(?:\s+(.*))?$/.exec(line);
    if (top) {
      current = { value: (top[3] ?? "").replace(/\s+#.*$/, "").trim(), line: i + 1, body: [] };
      // A key given twice: one of them would go unread.
      if (blocks.has(top[2])) unreadable.push(i + 1);
      blocks.set(top[2], current);
    } else if (/^\s/.test(line) || line.trim() === "" || line.startsWith("#") || /^-(\s|$)/.test(line)) {
      // A list may start at column 0 under its key.
      if (current) current.body.push({ text: line, line: i + 1 });
      else if (line.trim() !== "" && !line.startsWith("#")) unreadable.push(i + 1);
    } else {
      current = null;
      if (!/^(---|\.\.\.)\s*$/.test(line)) unreadable.push(i + 1);
    }
  });
  return { blocks, unreadable };
}
/** Map keys and list items of a block, with their indentation; a line that
 * is neither is `unreadable`. */
const entries = (block) =>
  (block?.body ?? []).flatMap(({ text, line }) => {
    if (text.trim() === "" || text.trim().startsWith("#")) return [];
    const indent = /^ */.exec(text)[0].length;
    const unquote = (s) => s.replace(/^(['"])(.*)\1$/, "$2");
    const item = /^\s*-\s*(.+?)\s*$/.exec(text);
    if (item) return [{ key: unquote(item[1].replace(/\s+#.*$/, "")), value: "", line, indent, item: true }];
    const map = /^\s*(['"][^'"]+['"]|[^:\s][^:]*?)\s*:(?:\s+(.*))?$/.exec(text);
    if (map) return [{ key: unquote(map[1]), value: unquote((map[2] ?? "").replace(/\s+#.*$/, "").trim()), line, indent }];
    return [{ line, unreadable: true }];
  });

if (!existsSync(join(ROOT, WORKSPACE)))
  fail("release-age", `${WORKSPACE}:1`, `${WORKSPACE} is missing: set minimumReleaseAge to at least ${MIN_RELEASE_AGE_MINUTES} (minutes) in it`);
else {
  const text = read(WORKSPACE);
  const { blocks, unreadable } = yamlBlocks(text);
  if (blocks.size === 0 && hasContent(text)) cannotRead(WORKSPACE, "no top-level key read");
  const at = (line) => `${WORKSPACE}:${line}`;
  const unreadableLine = (line, key) =>
    fail("dep-readable", at(line), `cannot read this line${key ? ` of ${key}` : ""}: write it in block style with lowercase true/false`);
  for (const line of unreadable) unreadableLine(line);
  // This reader understands block style only: a checked key written another
  // way is reported, not passed.
  const CHECKED = ["allowBuilds", "onlyBuiltDependencies", "minimumReleaseAgeExclude", "overrides", "packageExtensions", "dangerouslyAllowAllBuilds", "minimumReleaseAge"];
  // The entry form each checked block holds: a list of names or a map.
  const LISTS = ["onlyBuiltDependencies", "minimumReleaseAgeExclude"];
  for (const key of CHECKED) {
    const b = blocks.get(key);
    if (!b) continue;
    const flow = /^[[{]/.test(b.value) || b.body.some(({ text }) => /:\s*[[{]|^\s*-\s*[[{]/.test(text));
    const odd = key === "dangerouslyAllowAllBuilds" ? !/^(true|false)$/.test(b.value) : false;
    if (flow || odd || (b.value && !["minimumReleaseAge", "dangerouslyAllowAllBuilds"].includes(key)))
      fail("dep-readable", at(b.line), `${key} is not in block style with lowercase true/false: this check cannot read it`);
    for (const e of entries(b)) {
      const wrongForm = e.unreadable || (LISTS.includes(key) ? !e.item : e.item);
      if (wrongForm || (key === "allowBuilds" && !/^(true|false)$/.test(e.value))) unreadableLine(e.line, key);
    }
  }
  const age = blocks.get("minimumReleaseAge");
  if (!age || !/^\d+$/.test(age.value) || Number(age.value) < MIN_RELEASE_AGE_MINUTES)
    fail("release-age", at(age?.line ?? 1), `set minimumReleaseAge to at least ${MIN_RELEASE_AGE_MINUTES} (minutes)`);
  const allowAll = blocks.get("dangerouslyAllowAllBuilds");
  if (allowAll && allowAll.value === "true")
    fail("build-allowed", at(allowAll.line), "dangerouslyAllowAllBuilds lets every package run install scripts: remove it and name each package in allowBuilds");
  const before = yamlBlocks(atBase(WORKSPACE) ?? "").blocks;
  const readable = (key, from = blocks) => entries(from.get(key)).filter((e) => !e.unreadable);
  // `allowBuilds: false` denies a package its install scripts.
  const allowed = (from) => [...readable("allowBuilds", from).filter((e) => e.value === "true"), ...readable("onlyBuiltDependencies", from)];
  const allowedAtBase = new Set(allowed(before).map((e) => e.key));
  for (const e of allowed(blocks)) if (!allowedAtBase.has(e.key)) noteNew("install-scripts", e.key, at(e.line));
  const exemptAtBase = new Set(readable("minimumReleaseAgeExclude", before).map((e) => e.key));
  for (const e of readable("minimumReleaseAgeExclude"))
    if (!exemptAtBase.has(e.key)) noteNew("release-age-exempt", e.key, at(e.line));

  if (checkChange) {
    // Overrides replace a version anywhere in the tree: exact, like the rest.
    const oldOverrides = new Map(entries(before.get("overrides")).map((e) => [e.key, e.value]));
    for (const e of readable("overrides"))
      if ((values.all || oldOverrides.get(e.key) !== e.value) && !exact(e.value))
        fail("dep-pinned", at(e.line), `override ${e.key}: ${e.value} is not an exact version`);
    // Package extensions add dependencies to other packages: the entries on
    // the third indentation level (`<package>:` → `dependencies:` → name)
    // carry a version.
    const extensionDeps = (block) => {
      const list = entries(block).filter((e) => !e.unreadable);
      const levels = [...new Set(list.map((e) => e.indent))].sort((a, b) => a - b);
      return list.filter((e) => levels.indexOf(e.indent) >= 2 && e.value);
    };
    const oldExtensions = extensionDeps(before.get("packageExtensions"));
    const oldSpecs = new Set(oldExtensions.map((e) => `${e.key}=${e.value}`));
    const oldNames = new Set(oldExtensions.map((e) => e.key));
    for (const e of extensionDeps(blocks.get("packageExtensions"))) {
      if (!values.all && oldSpecs.has(`${e.key}=${e.value}`)) continue;
      if (!exact(e.value))
        fail("dep-pinned", at(e.line), `package extension ${e.key}: ${e.value} is not an exact version`);
      if (!baseNpm.has(e.key) && !oldNames.has(e.key)) noteNew("npm", e.key, at(e.line));
    }
  }
}

// Each new dependency is the user's decision, even when every check passes
// (navara-code-review, "Ask the user").
if (added.size)
  console.error(
    `check-deps: new since the base (each a decision for the user, navara-engine-dev references/dependencies.md): ${[...added].map(([dep, where]) => `${dep} (${where})`).join(", ")}`,
  );

// A finding in a file the change left as it was at the base is not the
// change's: it is marked, still printed and still fails.
const unchanged = (f) => {
  if (!base || !existsSync(join(ROOT, f))) return false;
  return atBase(f) === read(f);
};
for (const f of failures) {
  const where = /^\S+ (.+?):\d+ /.exec(f)?.[1];
  console.log(where && unchanged(where) ? `${f} (unchanged since the base: not the change's)` : f);
}
const scope = values.all
  ? "every dependency checked (--all)"
  : base
    ? `changes since merge base ${base.slice(0, 10)}, ${added.size} new since the base`
    : "no base found: added dependencies NOT checked, repository-wide checks only";
console.error(`check-deps: ${scope}, ${toolTable.tools.length} table tool(s), ${declarations} tool declaration(s), ${failures.length} finding(s)`);
process.exit(failures.length ? 1 : 0);
