#!/usr/bin/env node
// Checks the structure of the agent skills under skills/ that a script can
// decide, so a renamed heading or a moved file does not silently break the
// skills that point at it.
//
//   node scripts/check-skills.mjs
//
// Checks (repository-wide):
//   skill-frontmatter  SKILL.md has a `name` equal to its directory and a
//                      `description`
//   skill-description  the description fits the 1024-character limit of the
//                      Agent Skills format
//   skill-size         the SKILL.md body, the lines after the frontmatter (the
//                      whole file without one), is under 500 lines; each
//                      skill once, a published one through its symlink
//                      ref: https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices#token-budgets
//   skill-trigger      the description says when to load the skill: "Use
//                      when", "Use whenever", "Use after" or "Use before"
//   skill-listed       every skill is linked from AGENTS.md
//   skill-link         every relative Markdown link resolves, and its
//                      `#fragment` (same-file `#x` included) is the anchor
//                      GitHub gives a heading of the target Markdown file; a
//                      fragment on another file (`tool.mjs#L12`) is not a
//                      heading and is not checked
//   skill-section      a quoted section after a skill or file name
//                      (`navara-verify, "Two kinds of specification"`,
//                      `iteration.md "A fresh worktree"`) is a heading or a
//                      bold lead in that skill or file
//   skill-published    a skill symlinked from a package keeps its files in
//                      `<package>/skills/<name>/`, and the package's `files`
//                      lists `skills`
//   script-test        every script in a skill directory or under a
//                      directory `pnpm test:scripts` takes tests from (its
//                      globs in package.json) has a `<name>.test.mjs` beside
//                      it that those globs match (as node expands them: never
//                      through a symlinked directory, so a published
//                      skill's test needs a glob that names its real path),
//                      or states
//                      `test: none, <why>`; every test those globs match
//                      opens with a `//` comment block that lists the faults
//                      planted in what it tests (a line with "Faults")
//
// Exit 1 when a check fails, printing `<check> <file>:<line> <why>`; exit 2 on
// an unknown option, a tool error, or when no skill, link, section reference
// or `test:scripts` glob is found.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  globSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A tool error (git missing, an unreadable file) is not a finding.
process.on("uncaughtException", (e) => {
  console.error(`check-skills: ${e.message}`);
  process.exit(2);
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = "skills";
const DESCRIPTION_LIMIT = 1024;
const BODY_LIMIT = 500;

if (process.argv.length > 2) {
  console.error(
    `unknown argument: ${process.argv[2]}\nusage: check-skills.mjs`,
  );
  process.exit(2);
}

const failures = [];
const fail = (check, where, why) => failures.push(`${check} ${where} ${why}`);
const read = (f) => readFileSync(join(ROOT, f), "utf8");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
/** Lines in `text`, a last line without a newline included. */
const lineCount = (text) =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

/** Markdown files under `dir`, following symlinks, as repo-relative paths. */
function markdownFiles(dir) {
  const out = [];
  for (const entry of readdirSync(join(ROOT, dir))) {
    if (entry === "node_modules") continue;
    const path = join(dir, entry);
    if (!existsSync(join(ROOT, path))) {
      fail("skill-link", `${path}:1`, "is a broken symlink");
      continue;
    }
    const stat = statSync(join(ROOT, path));
    if (stat.isDirectory()) out.push(...markdownFiles(path));
    else if (entry.endsWith(".md")) out.push(path);
  }
  return out;
}

const skillDirs = existsSync(join(ROOT, SKILLS))
  ? readdirSync(join(ROOT, SKILLS)).filter((d) =>
      existsSync(join(ROOT, SKILLS, d, "SKILL.md")),
    )
  : [];
if (skillDirs.length === 0) {
  console.error(`check-skills: no ${SKILLS}/*/SKILL.md found`);
  process.exit(2);
}
const skillNames = new Set(skillDirs);

// --- frontmatter, description, listing ---------------------------------------

const FRONTMATTER = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;

function frontmatter(text) {
  const m = FRONTMATTER.exec(text);
  if (!m) return null;
  const fields = {};
  let key = null;
  for (const line of m[1].split("\n")) {
    const field = /^([a-z][\w-]*):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1];
      fields[key] = field[2].replace(/^[>|]-?\s*$/, "");
    } else if (key) {
      fields[key] += ` ${line.trim()}`;
    }
  }
  for (const k of Object.keys(fields))
    fields[k] = fields[k].trim().replace(/^(["'])(.*)\1$/s, "$2");
  return fields;
}

// The router loads a skill from this sentence. A lower-case "use" ("do not
// use when", "use navara-usage instead") names what the skill does not cover.
const TRIGGER = /\bUse (?:when|whenever|after|before)\b/;

const agents = existsSync(join(ROOT, "AGENTS.md")) ? read("AGENTS.md") : "";
let largest = null;
for (const dir of skillDirs) {
  const file = `${SKILLS}/${dir}/SKILL.md`;
  const text = read(file);
  const head = FRONTMATTER.exec(text);
  const bodyStart = head?.[0].length ?? 0;
  const bodyLines = lineCount(text.slice(bodyStart));
  if (!largest || bodyLines > largest.lines) largest = { lines: bodyLines, file };
  if (bodyLines >= BODY_LIMIT)
    fail(
      "skill-size",
      `${file}:${lineOf(text, bodyStart) + BODY_LIMIT - 1}`,
      `${head ? `body is ${bodyLines} lines after the frontmatter` : `has no frontmatter, so all ${bodyLines} lines count as the body`} (keep it under ${BODY_LIMIT}); move detail read only in some cases into references/ files that SKILL.md links`,
    );
  const fields = frontmatter(text);
  const descriptionLine = lineOf(text, text.indexOf("\ndescription:") + 1);
  if (!fields) {
    fail("skill-frontmatter", `${file}:1`, "has no `---` frontmatter");
    continue;
  }
  if (fields.name !== dir)
    fail(
      "skill-frontmatter",
      `${file}:2`,
      `name "${fields.name ?? ""}" differs from the directory "${dir}"`,
    );
  if (!fields.description)
    fail("skill-frontmatter", `${file}:1`, "has no description");
  else {
    if (fields.description.length > DESCRIPTION_LIMIT)
      fail(
        "skill-description",
        `${file}:${descriptionLine}`,
        `description is ${fields.description.length} characters (limit ${DESCRIPTION_LIMIT}); keep the triggers and the neighboring skill, move the rest into the body`,
      );
    if (!TRIGGER.test(fields.description))
      fail(
        "skill-trigger",
        `${file}:${descriptionLine}`,
        'description has no "Use when", "Use whenever", "Use after" or "Use before"; add a sentence that says when an agent loads the skill',
      );
  }
  if (!agents.includes(`](${SKILLS}/${dir}/SKILL.md)`))
    fail(
      "skill-listed",
      `${file}:1`,
      `AGENTS.md does not link ${SKILLS}/${dir}/SKILL.md; add it to the Skills section`,
    );
}

// --- links and section references --------------------------------------------

const files = markdownFiles(SKILLS);
const tracked = execFileSync("git", ["ls-files"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "pipe"],
})
  .split("\n")
  .filter(Boolean);

/** The skill directory a file belongs to (`skills/<name>`), or null. */
const skillOf = (file) => {
  const parts = file.split("/");
  return parts.length > 2 && skillNames.has(parts[1])
    ? `${SKILLS}/${parts[1]}`
    : null;
};

/** Resolves the file a section reference names, or null. */
function target(name, from) {
  if (skillNames.has(name)) return `${SKILLS}/${name}/SKILL.md`;
  const skill = skillOf(from);
  if (name === "SKILL.md") return skill ? `${skill}/SKILL.md` : null;
  if (name.includes("/")) {
    for (const base of [skill, dirname(from), "."].filter(Boolean)) {
      const p = join(base, name);
      if (existsSync(join(ROOT, p))) return p;
    }
  }
  const own = skill
    ? files.filter((f) => f.startsWith(`${skill}/`) && basename(f) === name)
    : [];
  if (own.length === 1) return own[0];
  // Skill files on disk (new ones may not be tracked yet), then the rest of
  // the repository.
  const inSkills = files.filter((f) => basename(f) === basename(name));
  if (inSkills.length === 1) return inSkills[0];
  const anywhere = tracked.filter((f) => basename(f) === basename(name));
  return anywhere.length === 1 ? anywhere[0] : null;
}

const normalize = (s) =>
  s
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Headings, bold leads and table row labels of a Markdown file, normalized. */
function sections(file) {
  const out = [];
  for (const line of read(file).split("\n")) {
    const heading = /^#+\s+(?:\d+\.\s+)?(.*)$/.exec(line);
    if (heading) out.push(normalize(heading[1]));
    const bold = /^\s*(?:[-*]|\d+\.)?\s*\*\*(.+?)\*\*/.exec(line);
    if (bold) out.push(normalize(bold[1]));
    const row = /^\|([^|]+)\|/.exec(line);
    if (row) out.push(normalize(row[1]));
  }
  return out;
}

const blank = (s) => s.replace(/[^\n]/g, " ");
/** `text` with fenced code blocks blanked, lines kept. */
const withoutFences = (text) =>
  text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, blank);
/** `text` with fenced code blocks and inline code blanked, lines kept. */
const withoutCode = (text) =>
  withoutFences(text).replace(/`[^`\n]*`/g, blank);

// GitHub's heading anchor: the heading's rendered text, lower-cased, with
// every character but letters, marks, digits, `_`, `-` and spaces dropped and
// each space turned into `-`; a repeated anchor gets `-1`, `-2`, ...
// ref: https://github.com/Flet/github-slugger
const headingText = (source) =>
  source
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, "$1$2")
    .trim();
const githubSlug = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");

const anchorsByFile = new Map();
/** The anchors GitHub gives the headings of the Markdown file at `path`. */
function anchors(path) {
  if (anchorsByFile.has(path)) return anchorsByFile.get(path);
  const out = new Set();
  const repeats = new Map();
  for (const line of withoutFences(readFileSync(path, "utf8")).split("\n")) {
    const heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (!heading) continue;
    const base = githubSlug(headingText(heading[1]));
    let anchor = base;
    while (out.has(anchor)) {
      repeats.set(base, (repeats.get(base) ?? 0) + 1);
      anchor = `${base}-${repeats.get(base)}`;
    }
    out.add(anchor);
  }
  anchorsByFile.set(path, out);
  return out;
}

const decodeFragment = (fragment) => {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
};

const LINK = /\]\(([^)\s]+)\)/g;
// A skill name or a Markdown file, then an optional comma or parenthesis, then
// a quoted phrase. Line breaks inside the reference are allowed.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SECTION = new RegExp(
  `\`?([\\w./-]+\\.md|${[...skillNames].map(escape).join("|")})\`?,?\\s+\\(?"([^"\\n]{3,80}(?:\\n[^"\\n]{0,80})?)"`,
  "g",
);
let links = 0;
let fragments = 0;
let references = 0;

for (const file of files) {
  const text = read(file);
  for (const m of withoutCode(text).matchAll(LINK)) {
    const [, href, fragment] = /^([^#]*)(?:#(.*))?$/.exec(m[1]);
    if (/^[a-z]+:/i.test(href)) continue;
    const where = `${file}:${lineOf(text, m.index)}`;
    // From the file's real directory: a published skill is a symlink into
    // its package, and the package is where the link must resolve.
    const path = href
      ? join(realpathSync(join(ROOT, dirname(file))), href)
      : realpathSync(join(ROOT, file));
    if (href) {
      links++;
      if (!existsSync(path)) {
        fail("skill-link", where, `link target ${href} does not exist`);
        continue;
      }
    }
    if (!fragment || !path.endsWith(".md")) continue;
    fragments++;
    if (!anchors(path).has(decodeFragment(fragment)))
      fail(
        "skill-link",
        where,
        `#${fragment} is not a heading anchor of ${href || basename(file)}; link the anchor GitHub gives the heading (lower case, punctuation dropped, spaces as -) or restore the heading`,
      );
  }
  for (const m of text.matchAll(SECTION)) {
    const [, name, quoted] = m;
    if (!name.endsWith(".md") && !skillNames.has(name)) continue;
    references++;
    const where = `${file}:${lineOf(text, m.index)}`;
    const resolved = target(name, file);
    if (!resolved) {
      fail("skill-section", where, `cannot find the file ${name}`);
      continue;
    }
    const wanted = normalize(quoted);
    if (!sections(resolved).some((s) => s.startsWith(wanted)))
      fail(
        "skill-section",
        where,
        `"${quoted.replace(/\s+/g, " ")}" is not a heading or bold lead in ${resolved}; update the reference or the heading`,
      );
  }
}

// A regex that stops matching after a format change would check nothing.
for (const [count, what] of [
  [links, "relative links"],
  [references, "section references"],
]) {
  if (count > 0) continue;
  console.error(
    `check-skills: found no ${what} in ${files.length} Markdown files; nothing would be checked`,
  );
  process.exit(2);
}

// --- published skills ---------------------------------------------------------

for (const dir of skillDirs) {
  const link = join(ROOT, SKILLS, dir);
  if (!lstatSync(link).isSymbolicLink()) continue;
  const real = relative(ROOT, resolve(dirname(link), readlinkSync(link)));
  const where = `${SKILLS}/${dir}:1`;
  const m = /^(.*)\/skills\/([^/]+)$/.exec(real);
  if (!m || m[2] !== dir) {
    fail(
      "skill-published",
      where,
      `points to ${real}; a published skill lives in <package>/skills/${dir}`,
    );
    continue;
  }
  const manifest = join(m[1], "package.json");
  if (!existsSync(join(ROOT, manifest))) {
    fail("skill-published", where, `${m[1]} has no package.json`);
    continue;
  }
  let pkg;
  try {
    pkg = JSON.parse(read(manifest));
  } catch (e) {
    fail("skill-published", `${manifest}:1`, `is not valid JSON: ${e.message}`);
    continue;
  }
  if (
    !Array.isArray(pkg.files) ||
    !pkg.files.some((f) =>
      ["skills", "skills/", `skills/${dir}`, `skills/${dir}/`].includes(f),
    )
  )
    fail(
      "skill-published",
      `${manifest}:1`,
      `"files" does not list "skills", so ${dir} is not packed`,
    );
}

// --- scripts have tests --------------------------------------------------------

// `pnpm test:scripts` runs the `*.test.mjs` files its globs match; those globs
// say where a script's test can live.
const testScripts = JSON.parse(read("package.json")).scripts?.["test:scripts"];
const testGlobs = (testScripts ?? "")
  .split(/\s+/)
  .map((t) => t.replace(/^['"]|['"]$/g, ""))
  .filter((t) => t.endsWith(".test.mjs"));
if (testGlobs.length === 0) {
  console.error(
    "check-skills: package.json `test:scripts` names no *.test.mjs glob; nothing would be checked",
  );
  process.exit(2);
}
const globToRegExp = (glob) =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, "\0")
      .replace(/\*/g, "[^/]*")
      .replace(/\0/g, "(?:.*/)?")}$`,
  );
const testPatterns = testGlobs.map(globToRegExp);
// The files `node --test` runs: its globs do not descend a symbolic link to
// a directory, and neither does globSync, so the pattern alone is not enough.
const globbed = new Set(globSync(testGlobs, { cwd: ROOT }));
const runByTestScripts = (path) =>
  existsSync(join(ROOT, path))
    ? globbed.has(path)
    : testPatterns.some((p) => p.test(path));
const REAL_ROOT = realpathSync(ROOT);
// Scripts reached through a symlinked directory, by real path, with the
// path they were reached at.
const viaLink = new Map();

const SCRIPT = /\.(mjs|cjs|js|mts|ts|sh|bash|py|rb)$/;
/**
 * Scripts (by extension or executable bit) under `dir`, recursively, into
 * `out`; the tests `pnpm test:scripts` runs into `tests`.
 */
function scriptsUnder(dir, out, tests) {
  for (const entry of readdirSync(join(ROOT, dir))) {
    const reached = join(dir, entry);
    // A broken symlink is already a skill-link finding.
    if (entry === "node_modules" || !existsSync(join(ROOT, reached))) continue;
    const stat = statSync(join(ROOT, reached));
    if (stat.isDirectory()) {
      scriptsUnder(reached, out, tests);
      continue;
    }
    // A file is judged at its real path, where the globs can reach it.
    const path = relative(REAL_ROOT, join(realpathSync(join(ROOT, dir)), entry));
    if (path !== reached) viaLink.set(path, reached);
    if (entry.endsWith(".test.mjs")) {
      if (runByTestScripts(path)) tests.add(path);
    } else if (SCRIPT.test(entry) || (stat.mode & 0o111) !== 0) out.add(path);
  }
}
// Every skill directory, and the directories the globs start from.
const scripts = new Set();
const tests = new Set();
for (const dir of skillDirs) scriptsUnder(join(SKILLS, dir), scripts, tests);
for (const glob of testGlobs) {
  const parts = glob.split("/");
  // Up to the first wildcard, or the glob's directory (-1) when it has none.
  const root = parts
    .slice(0, parts.findIndex((p) => p.includes("*")))
    .join("/");
  if (existsSync(join(ROOT, root)) && statSync(join(ROOT, root)).isDirectory())
    scriptsUnder(root, scripts, tests);
}
for (const path of [...scripts].sort()) {
  const stem = basename(path).replace(/\.[^.]+$/, "");
  const test = join(dirname(path), `${stem}.test.mjs`);
  const hasTest = existsSync(join(ROOT, test));
  if (hasTest && runByTestScripts(test)) continue;
  if (/test: none, \S/.test(read(path))) continue;
  const link = viaLink.has(path)
    ? ` (reached as ${viaLink.get(path)} through a symbolic link, which node --test does not follow: add a glob that names ${test})`
    : "";
  fail(
    "script-test",
    `${path}:1`,
    hasTest
      ? `has ${stem}.test.mjs beside it, but pnpm test:scripts (${testGlobs.join(" ")}) does not run it${link}; move both under one of its globs, or state "test: none, <why>" in the script`
      : runByTestScripts(test)
        ? `has no ${stem}.test.mjs beside it (run by pnpm test:scripts); add one, or state "test: none, <why>" in the script`
        : `is outside the directories pnpm test:scripts runs tests from (${testGlobs.join(" ")})${link}; move it under one with a ${stem}.test.mjs, or state "test: none, <why>" in it`,
  );
}

// A check that has never failed proves nothing (navara-harness-design,
// "Checking the harness"): its test lists the faults it was seen to catch.
for (const path of [...tests].sort()) {
  const lines = read(path).split("\n");
  const end = lines.findIndex(
    (l, i) => !/^\s*(\/\/.*)?$/.test(l) && !(i === 0 && l.startsWith("#!")),
  );
  if (!lines.slice(0, end < 0 ? lines.length : end).some((l) => /\bFaults\b/.test(l)))
    fail(
      "script-test",
      `${path}:1`,
      'opens with no fault list: start it with a // comment block that names each fault planted in what it tests and the test that caught it, under a line with "Faults"',
    );
}

for (const f of failures) console.log(f);
console.error(
  `check-skills: ${skillDirs.length} skills, ${files.length} Markdown files, ${links} links, ${fragments} link fragments, ${references} section references, ${scripts.size} scripts, ${tests.size} script tests, ${failures.length} finding(s); largest SKILL.md body ${largest.lines} lines (${largest.file})`,
);
process.exit(failures.length ? 1 : 0);
