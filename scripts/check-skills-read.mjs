#!/usr/bin/env node
// Checks an agent's `Skills read:` and `Files read in full:` lines
// (skills/WORKER.md) against what its transcript shows it did, so a report
// that claims a read the agent never made is caught by the lead.
//
//   node scripts/check-skills-read.mjs [--fixed-form] <transcript.jsonl>...
//
// In Claude Code an agent's transcript is the file the Agent tool's
// `output_file` links to (`~/.claude/projects/<project>/<session>/subagents/
// agent-<id>.jsonl`).
//
// An agent whose brief or starting skill fixes the form of its output leaves
// the two lines out (WORKER.md). Such a transcript without either line is
// reported as not checked, not as a format error: the lead passes
// `--fixed-form` for agents whose brief fixed the form, and an agent started
// by a forked skill is recognized by the `agent-<id>.forked-skill.json`
// Claude Code writes beside its transcript (its `skillName` is named in the
// report). Lines that are there are checked either way.
//
// A skill counts as loaded by a Skill tool call with its name, or by a full
// read of its SKILL.md (a brief may point at a development copy). A file
// counts as read in full by a Read call whose result ran from the file's
// first line to its last, or by a shell `cat` of it whose output is not
// piped on (a variable in its path expands when it was assigned a literal
// path earlier in the command). A claimed path matches a
// read whose absolute path ends with it; a claim without a directory
// (`SKILL.md`) would match any file of that name, so it is malformed. A claim
// `<path>@<rev>` is a file read at a revision, by a `git show <rev>:<path>`
// not piped on; its path is relative to the repository root, as in
// `git show`, so a bare name there (`Makefile.toml@<rev>`) is the root file.
//
// A call whose result was an error or was cut to a preview does not count,
// nor does a `cat` piped on or with stdout redirected. A Read counts by the
// line counts Claude Code records with its result (`toolUseResult.file`:
// `startLine`, `numLines`, `totalLines`); without them, a Read with no range
// counts when its numbered lines stay under the tool's limit of
// READ_LINE_LIMIT, and a Read whose result is not in the transcript does not
// count.
//
// Exit 1 when a claim has no matching read, printing
// `skills-read <transcript> <claim> <why>`; exit 2 when a transcript holds
// no tool call, has only one of the two lines, lacks both without a fixed
// output form, or has a forked-skill marker it cannot read (its format
// changed, or the agent did not report them), when no transcript was
// checked (each one left out for its fixed output form), or on a usage
// error.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

const args = process.argv.slice(2);
const fixedForm = args.includes("--fixed-form");
const paths = args.filter((a) => a !== "--fixed-form");
if (paths.length === 0 || paths.some((p) => p.startsWith("-"))) {
  console.error("usage: check-skills-read.mjs [--fixed-form] <transcript.jsonl>...");
  process.exit(2);
}

/**
 * The skill that forked the agent of <file>, from the marker Claude Code
 * writes beside its transcript, or null without one; exits 2 on a marker
 * it cannot read.
 */
function forkedSkill(file) {
  const marker = file.replace(/\.jsonl$/, ".forked-skill.json");
  if (marker === file || !existsSync(marker)) return null;
  let name;
  try {
    name = JSON.parse(readFileSync(marker, "utf8")).skillName;
  } catch {}
  if (typeof name !== "string" || !name) {
    console.error(
      `check-skills-read: ${marker} has no "skillName"; the marker's format may have changed`,
    );
    process.exit(2);
  }
  return name;
}

// The lines the Read tool returns without a range.
const READ_LINE_LIMIT = 2000;

/**
 * Whether a Read result ran from the file's first line to its last: from
 * the line counts recorded with it, or, without them, from its numbered
 * lines (`<n>\t<text>`) when the call had no range.
 */
function readToEnd(entry, block, input) {
  const file = entry.toolUseResult?.file;
  if (file && Number.isInteger(file.totalLines) && Number.isInteger(file.numLines))
    return (file.startLine ?? 1) <= 1 && (file.startLine ?? 1) + file.numLines - 1 >= file.totalLines;
  if (input?.offset != null || input?.limit != null) return false;
  const numbers = [...resultText(block).matchAll(/^\s*(\d+)\t/gm)];
  return Number(numbers.at(-1)?.[1] ?? 0) < READ_LINE_LIMIT;
}

/** Tool calls and the final report text of one transcript. */
function parse(file) {
  const calls = [];
  // Report candidates in transcript order: text blocks and hand-back messages.
  const texts = [];
  const failed = new Set();
  // Per Read call, whether its result reached the end of the file.
  const ended = new Map();
  const inputs = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    // A call whose result is an error (file not found, too large, denied)
    // showed the agent nothing; output too large for the tool was cut to a
    // preview and saved to a file the agent did not see.
    if (entry.type === "user") {
      const results = content.filter((block) => block.type === "tool_result");
      for (const block of results) {
        if (block.is_error || /^\s*<persisted-output>/.test(resultText(block)))
          failed.add(block.tool_use_id);
        // The recorded line counts belong to the entry's one result.
        const input = inputs.get(block.tool_use_id);
        if (input) ended.set(block.tool_use_id, readToEnd(results.length === 1 ? entry : {}, block, input));
      }
      continue;
    }
    if (entry.type !== "assistant") continue;
    for (const block of content) {
      if (block.type === "tool_use") {
        calls.push({
          id: block.id,
          name: block.name,
          input: block.input ?? {},
          cwd: entry.cwd,
        });
        if (block.name === "Read") inputs.set(block.id, block.input ?? {});
        if (block.name === "SubagentHandback" && typeof block.input?.message === "string")
          texts.push(block.input.message);
      }
      if (block.type === "text") texts.push(block.text);
    }
  }
  for (let i = calls.length - 1; i >= 0; i--)
    if (failed.has(calls[i].id)) calls.splice(i, 1);
  // The report is the last text or hand-back that holds the lines.
  const report = texts.filter((t) => /^[\s*_-]*Skills read:/im.test(t)).pop();
  // A "Files read in full:" line anywhere means the agent meant to report.
  const filesLine = texts.some((t) => /^[\s*_-]*Files read in full:/im.test(t));
  for (const call of calls) if (call.name === "Read") call.ended = ended.get(call.id) === true;
  return { calls, report, filesLine };
}

/**
 * Comma- or line-separated items after a line that starts with `label:`, up
 * to a blank line or the next such label; the last occurrence counts.
 */
function claimed(report, label) {
  const lines = [
    ...report.matchAll(
      new RegExp(
        `^[\\s*_-]*${label}:[*_]*([^\\n]*(?:\\n(?![\\s*_-]*(?:Skills read|Files read in full):)(?!\\s*\\n)[^\\n]*)*)`,
        "gim",
      ),
    ),
  ];
  const m = lines.pop();
  if (!m) return [];
  return m[1]
    .split(/[,\n]/)
    .map((s) => s.replace(/^[\s*`-]+|[\s*`.;]+$/g, ""))
    .map((s) => s.replace(/[`*]/g, ""))
    .filter((s) => s && !/^(none|n\/a)$/i.test(s));
}

/** The text of a tool_result block. */
const resultText = (block) =>
  typeof block.content === "string"
    ? block.content
    : (block.content ?? []).map((c) => c.text ?? "").join("");

/** Paths a shell command prints in full with `cat` (not piped on). */
function catPaths(command, cwd) {
  const out = [];
  const vars = {};
  let dir = cwd;
  // A heredoc's body is input, not commands that ran.
  const body = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g;
  // A group, subshell or command substitution can be piped, redirected or
  // captured as a whole, which the split below cannot see: each is replaced
  // by a placeholder, so reads inside one credit nothing; an unbalanced one
  // leaves the command uncredited (`${VAR}` is a variable, not a group).
  let ran = command.replace(body, (m) => m.split("\n")[0]).replace(/\$\{(\w+)\}/g, "$$$1");
  for (let prev; prev !== ran; ) {
    prev = ran;
    ran = ran.replace(/\$\([^()]*\)|`[^`]*`|\{[^{}]*\}|\([^()]*\)/g, "_");
  }
  if (/[{}()`]/.test(ran)) return out;
  const parts = ran.split(/(&&|\|\||;|\n)/);
  for (let s = 0; s < parts.length; s += 2) {
    const statement = parts[s];
    // A read whose failure could not be seen (its stderr discarded, or a
    // fallback after `||`) may have read nothing.
    const unseenFailure = parts[s + 1] === "||" || /\b2>\s*\/dev\/null\b/.test(statement);
    const words = statement.trim().split(/\s+/);
    if (words[0] === "cd" && words[1]) {
      const to = words[1].replace(/^["']|["']$/g, "");
      dir = isAbsolute(to) ? to : join(dir ?? "/", to);
      continue;
    }
    // A literal assignment is remembered; any other (`B=$(git rev-parse X)`)
    // leaves the variable unknown.
    const assign = /^(?:(?:export|declare|local|readonly|typeset)(?:\s+-\w+)*\s+)?([A-Za-z_]\w*)=(.*)$/.exec(
      statement.trim(),
    );
    if (assign) {
      const value = assign[2].replace(/^["']|["']$/g, "");
      if (/^[\w./~^-]+$/.test(value)) vars[assign[1]] = value;
      else delete vars[assign[1]];
      continue;
    }
    const piped = statement.split("|");
    // Stderr redirects (`2>&1`, `2>/dev/null`) leave the output on screen.
    const own = piped[0].replace(/\b2>(&1|\s*\S+)/g, " ");
    const first = own.trim().split(/\s+/);
    // Piped on, or stdout or stdin redirected (`cat > f <<EOF`,
    // `cat f > /dev/null`): the agent did not see the whole file.
    // A lone `&` sends the command to the background: its output may never
    // have reached the agent.
    if (piped.length > 1 || /[<>]/.test(own) || /&/.test(own.replace(/&&/g, "")) || unseenFailure) continue;
    if (first[0] === "git") {
      // `git [-C <dir>] [-c <k=v>] show <rev>:<path>...` prints whole blobs.
      let i = 1;
      while (first[i] === "-C" || first[i] === "-c") i += 2;
      if (first[i] !== "show" || first.slice(i + 1).some((a) => a.startsWith("-"))) continue;
      for (const arg of first.slice(i + 1)) {
        const m = /^(\S+?):(\S+)$/.exec(
          arg.replace(/^["']|["']$/g, "").replace(/\$\{?(\w+)\}?/g, (s, v) => vars[v] ?? s),
        );
        if (m && !m[1].includes("$")) out.push({ path: normalize(m[2]), rev: m[1] });
      }
      continue;
    }
    if (first[0] !== "cat") continue;
    for (const arg of first.slice(1)) {
      if (arg.startsWith("-")) continue;
      const p = arg.replace(/^["']|["']$/g, "").replace(/\$(\w+)/g, (s, v) => vars[v] ?? s);
      // A variable never assigned a literal path names no known file.
      if (p.includes("$")) continue;
      out.push({ path: normalize(isAbsolute(p) ? p : join(dir ?? "/", p)) });
    }
  }
  return out;
}

const failures = [];
let checked = 0;
let notChecked = 0;
let transcriptsChecked = 0;
for (const file of paths) {
  if (!existsSync(file)) {
    console.error(`check-skills-read: no such file ${file}`);
    process.exit(2);
  }
  const { calls, report, filesLine } = parse(file);
  const skill = forkedSkill(file);
  if (calls.length > 0 && !report && !filesLine && (fixedForm || skill)) {
    notChecked++;
    console.error(
      `check-skills-read: ${file} not checked: ${
        fixedForm
          ? "its brief fixes the output form (--fixed-form)"
          : `started by the forked skill ${skill}, which fixes the output form`
      }, so WORKER.md leaves both lines out`,
    );
    continue;
  }
  const hasFilesLine = report && /^[\s*_-]*Files read in full:/im.test(report);
  if (calls.length === 0 || !report || !hasFilesLine) {
    console.error(
      `check-skills-read: ${file} has ${calls.length} tool calls, ${report ? "a" : "no"} "Skills read:" line and ${hasFilesLine ? "a" : "no"} "Files read in full:" line; the transcript format may have changed, or the agent did not report both lines (pass --fixed-form when its brief fixed the form of its output)`,
    );
    process.exit(2);
  }
  transcriptsChecked++;
  const fullReads = [];
  const skills = new Set();
  for (const { name, input, cwd, ended } of calls) {
    if (name === "Skill" && input.skill) skills.add(input.skill.replace(/^.*:/, ""));
    if (name === "Read" && input.file_path && ended) fullReads.push({ path: normalize(input.file_path) });
    // A command run in the background showed the agent none of its output.
    if (name === "Bash" && input.command && !input.run_in_background)
      fullReads.push(...catPaths(input.command, cwd));
  }
  // `path@rev` is a file read at a revision (`git show <rev>:<path>`), a
  // revision without `/`; two hashes match when one is a prefix of the other
  // (a short hash), other revisions only when equal.
  const atRev = (s) => /^(.+)@([^@/]+)$/.exec(s);
  const samePath = (p, claim) => p === claim || p.endsWith(`/${claim.replace(/^\.?\//, "")}`);
  const hash = (r) => /^[0-9a-f]{7,40}$/.test(r);
  const sameRev = (a, b) =>
    a === b || (hash(a) && hash(b) && (a.startsWith(b) || b.startsWith(a)));
  // A path names its directory: a bare file name matches any file so named.
  const withDirectory = (c) => c.replace(/^\.\//, "").includes("/");
  const readsFully = (claim) => {
    const c = atRev(claim);
    // A claim with `@` may also be a file name (`shapes@2x.png`). At a
    // revision the path is repository-relative, so a bare name is the root
    // file, never one deeper of that name.
    return fullReads.some(
      ({ path, rev }) =>
        (c &&
          rev !== undefined &&
          (withDirectory(c[1]) ? samePath(path, c[1]) : path === c[1]) &&
          sameRev(rev, c[2])) ||
        (rev === undefined && withDirectory(claim) && samePath(path, claim)),
    );
  };
  const skillClaims = claimed(report, "Skills read");
  const fileClaims = claimed(report, "Files read in full");
  const malformed = [
    ...skillClaims.filter((c) => !/^[a-z0-9][a-z0-9:-]*$/.test(c)),
    ...fileClaims.filter((c) => /\s/.test(c) || !(withDirectory(c) || atRev(c))),
  ];
  if (malformed.length) {
    console.error(
      `check-skills-read: ${file} lists ${malformed.map((c) => `"${c}"`).join(", ")}, which are not skill names or paths with their directory. WORKER.md's format: "Skills read: <skill>, <skill>" and "Files read in full: <path>, <path>", each path with its directory`,
    );
    process.exit(2);
  }
  for (const skill of skillClaims) {
    checked++;
    const bare = skill.replace(/^.*:/, "");
    if (!skills.has(bare) && !readsFully(`${bare}/SKILL.md`))
      failures.push(
        `skills-read ${file} ${skill} claimed as loaded, but no Skill call or full read of its SKILL.md`,
      );
  }
  for (const path of fileClaims) {
    checked++;
    if (!readsFully(path))
      failures.push(
        `skills-read ${file} ${path} claimed as read in full, but only partial reads or none`,
      );
  }
}
for (const f of failures) console.log(f);
console.error(
  `check-skills-read: ${paths.length} transcript(s), ${notChecked} not checked, ${checked} claim(s), ${failures.length} unsupported`,
);
if (transcriptsChecked === 0) {
  console.error("check-skills-read: no transcript was checked: each one left the lines out for a fixed output form");
  process.exit(2);
}
process.exit(failures.length ? 1 : 0);
