// node --test scripts/check-skills-read.test.mjs
//
// Faults planted by hand in check-skills-read.mjs, grouped by what it
// reads, each caught here:
//
// Skill calls
//   Skill calls ignored, a plugin prefix compared unstripped.
// Read calls
//   a Read with a range counted as full, errored calls counted. By "a Read
//   counts as full only when its result reached the end of the file": the
//   recorded line counts ignored, the start line or the end not compared, a
//   range without the counts accepted, the tool's limit compared with `<=`,
//   a Read whose result is not in the transcript counted.
// `cat` commands
//   a piped or redirected `cat` counted, `cd` not followed, a preview
//   counted as full, a file that mentions the preview marker taken as a
//   preview, `||` and stderr redirects taken as a pipe or a stdout redirect,
//   heredoc lines taken as commands, a background command or one sent to
//   the background with `&` credited, a read inside a piped group or a
//   command substitution credited, `${VAR}` taken as a group, a whole
//   command dropped for a substitution elsewhere in it, a variable in a
//   `cat` path not expanded, an unassigned one credited, a read whose
//   failure was hidden (`2>/dev/null`, `|| echo`) credited ("a cat whose
//   failure was hidden ...").
// `git show <rev>:<path>`
//   not credited, a piped one credited, the revision not compared, a
//   `path@rev` claim matched by a working-file read, a shell variable in the
//   revision not expanded, `-C` not skipped, a `git show` with an option
//   (`--stat`) credited, symbolic revisions matched by prefix, short hashes
//   no longer matched by prefix, a `$(...)` or `export` reassignment
//   ignored, a revision with `/` matching a plain claim. By "a bare file
//   name at a revision ...": a bare name at a revision rejected as
//   malformed, matched by name below the root, or a bare `@` name matched
//   against working files; a file name with `@` read as a revision.
// The report lines
//   a hand-back report ignored, any tool's `message` taken as the report,
//   the first list taken instead of the last, the format check off, no
//   exit 2 without a report, a missing "Files read in full:" line accepted.
//   By "a file claim without its directory is malformed ...": a file claim
//   without a directory accepted, a leading `./` taken as a directory.
// A fixed output form
//   `--fixed-form` or the forked-skill marker ignored, the marker's path not
//   derived from the transcript's, an unreadable marker taken as none, an
//   omission accepted with one line present (either one), with no tool
//   calls, or with both lines present (left unchecked), the not-checked
//   count dropped, the hint at `--fixed-form` dropped, an unknown option
//   taken as a transcript; the exit 2 when no transcript was checked
//   removed, or a skipped transcript counted as checked (both caught by "a
//   forked skill's agent without the lines ..." and "--fixed-form accepts
//   ...").
// Not caught, as Claude Code writes one tool result per entry: the line
// counts of an entry with several results used for each of them.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-skills-read.mjs",
);
const REPO = "/repo";

let ids = 0;
const call = (name, input, id = `t${ids++}`) => ({
  type: "assistant",
  cwd: REPO,
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const persisted = (id) => ({
  type: "user",
  message: {
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        is_error: false,
        content: "<persisted-output>\nOutput too large (36KB). Full output saved to: /x\nPreview (first 2KB):\n# Rendering",
      },
    ],
  },
});
const error = (id) => ({
  type: "user",
  message: {
    content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "File does not exist." }],
  },
});
/**
 * A Read call and its result as Claude Code records them: the numbered
 * lines shown, and the line counts in `toolUseResult.file` (left out when
 * `counts` is false).
 */
function read(path, { input = {}, start = 1, shown = 3, total = shown, counts = true, id = `t${ids++}` } = {}) {
  const lines = Array.from({ length: shown }, (_, i) => `${start + i}\tline`).join("\n");
  return [
    call("Read", { file_path: path, ...input }, id),
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: lines }] },
      ...(counts
        ? { toolUseResult: { type: "text", file: { filePath: path, content: "", numLines: shown, startLine: start, totalLines: total } } }
        : {}),
    },
  ];
}
const text = (t) => ({
  type: "assistant",
  cwd: REPO,
  message: { content: [{ type: "text", text: t }] },
});

/**
 * Runs the script on a transcript made of `entries`; `marker` is written as
 * the `.forked-skill.json` Claude Code puts beside a forked skill's agent,
 * `args` go before the transcript.
 */
function check(entries, { marker, args = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skills-read-"));
  const file = join(dir, "agent-a1.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "user", message: { content: "brief" } }),
      ...entries.map((e) => JSON.stringify(e)),
    ].join("\n"),
  );
  if (marker !== undefined) writeFileSync(join(dir, "agent-a1.forked-skill.json"), marker);
  const r = spawnSync("node", [SCRIPT, ...args, file], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  return r;
}

const FORKED = JSON.stringify({ skillName: "code-review", attributionName: "code-review" });

const READS = [
  call("Skill", { skill: "navara-verify" }),
  call("Skill", { skill: "anthropic-skills:docx" }),
  call("Read", { file_path: `${REPO}/skills/navara-verify/references/spec-sources.md` }, "missing"),
  error("missing"),
  call("Bash", { command: `cat > ${REPO}/notes/plan.md <<'EOF'\nx\nEOF` }),
  call("Bash", { command: `cat ${REPO}/guide/RELEASE.md > /dev/null` }),
  call("Bash", { command: `cat ${REPO}/guide/RENDERING_PIPELINE.md` }, "big"),
  persisted("big"),
  // A file whose text mentions the preview marker is still read in full.
  call("Read", { file_path: `${REPO}/scripts/check-skills-read.mjs` }, "mentions"),
  {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "mentions",
          content: "1\t// a result that starts with <persisted-output> was cut",
        },
      ],
    },
  },
  call("Bash", {
    command: `cat > /tmp/x.sh <<'EOF'\ncat ${REPO}/skills/navara-verify/references/heredoc-only.md\nEOF\nsh /tmp/x.sh > /dev/null`,
  }),
  call("Bash", { command: `cat ${REPO}/guide/A.md 2>&1; cat ${REPO}/guide/B.md 2>/dev/null || echo missing` }),
  ...read(`${REPO}/skills/navara-engine-dev/SKILL.md`),
  ...read(`${REPO}/skills/navara-verify/references/iteration.md`),
  call("Bash", {
    command: `cd ${REPO}/skills/navara-verify && cat -n references/plan-check.md`,
  }),
  call("Read", {
    file_path: `${REPO}/skills/navara-verify/references/test-selection.md`,
    offset: 1,
    limit: 40,
  }),
  call("Bash", { command: `cat ${REPO}/guide/ARCHITECTURE.md | head -50` }),
  call("Bash", {
    command: `cd ${REPO} && B=dd048c1ae0395; git show $B:crates/a/src/known_bugs.rs`,
  }),
  call("Bash", { command: `git -C ${REPO} show "c3650562afbb:crates/a/src/explore.rs"` }),
  call("Bash", { command: `git show c3650562afbb:crates/a/src/steps.rs | head -40` }),
  call("Bash", { command: `git show --stat c3650562afbb:crates/a/src/stat.rs` }),
  call("Bash", { command: `git show HEAD:crates/a/src/head.rs` }),
  call("Bash", { command: `B=dd048c1ae0395; B=$(git rev-parse HEAD); git show $B:crates/a/src/moved.rs` }),
  call("Bash", { command: `git show origin/feature.v2:src/a.rs` }),
  call("Bash", { command: `cat ${REPO}/guide/BIG.md`, run_in_background: true }),
  call("Bash", { command: `cat ${REPO}/guide/AMP.md & echo started` }),
  ...read(`${REPO}/web/sprites/shapes@2x.json`),
  call("Bash", { command: `{ true; git show abc1234f:crates/grp.rs; } | head -5` }),
  call("Bash", { command: `X=$(git show abc1234f:crates/sub.rs); echo \${#X}` }),
  call("Bash", { command: `B=abc1234f; export B=$OTHER; git show $B:crates/exp.rs` }),
  call("Bash", { command: `C=abc1234f; git show \${C}:crates/braced.rs` }),
  call("Bash", { command: `OUT=${REPO}/out; ls $OUT; cat $OUT/spec.md` }),
  call("Bash", { command: `cat $NOWHERE/unset.md` }),
  call("Bash", {
    command: `git show "abc1234f:crates/loop.rs"; for f in a b; do echo "$f $(git show abc1234f:crates/$f | wc -l)"; done`,
  }),
];

test("passes claims the transcript supports", () => {
  const r = check([
    ...READS,
    text(
      [
        "Done. A sentence that mentions Skills read: in passing.",
        "",
        "Skills read: navara-verify, navara-engine-dev",
        "Files read in full: navara-verify/references/iteration.md,",
        "  skills/navara-verify/references/plan-check.md, guide/A.md,",
        "  scripts/check-skills-read.mjs, crates/a/src/known_bugs.rs@dd048c1ae,",
        "  src/explore.rs@c3650562afbb2cdef, crates/a/src/head.rs@HEAD,",
        "  sprites/shapes@2x.json, crates/braced.rs@abc1234f, crates/loop.rs@abc1234f,",
        "  out/spec.md",
      ].join("\n"),
    ),
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /13 claim\(s\), 0 unsupported/);
});

test("reads a report handed back through a tool call", () => {
  const r = check([
    ...READS,
    call("SubagentHandback", {
      message:
        "Report.\n\n**Skills read:** navara-verify, anthropic-skills:docx\nFiles read in full: none\n",
    }),
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /2 claim\(s\), 0 unsupported/);
});

test("takes the last list when the report quotes another first", () => {
  const r = check([
    ...READS,
    text(
      "The brief asked for:\nSkills read: navara-page-testing\n\nSkills read: navara-verify\nFiles read in full: none\n",
    ),
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a message sent to another agent is not the report", () => {
  const r = check([
    ...READS,
    call("SendMessage", {
      to: "main",
      message: "Skills read: navara-page-testing\nFiles read in full: none",
    }),
    text("Final.\n\nSkills read: navara-verify\nFiles read in full: none"),
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a message sent after the report does not replace it", () => {
  const r = check([
    ...READS,
    text("Final.\n\nSkills read: navara-verify\nFiles read in full: none"),
    call("SendMessage", {
      to: "other",
      message: "Skills read: navara-page-testing\nFiles read in full: none",
    }),
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

for (const [what, report, pattern] of [
  [
    "a skill never loaded",
    "Skills read: navara-verify, navara-page-testing\nFiles read in full: none",
    /navara-page-testing claimed as loaded/,
  ],
  [
    "a file read only in part (Read with a range)",
    "Skills read: navara-verify\nFiles read in full: references/test-selection.md",
    /test-selection.md claimed as read in full/,
  ],
  [
    "a file read only in part (cat piped on)",
    "Skills read: navara-verify\nFiles read in full: guide/ARCHITECTURE.md",
    /ARCHITECTURE.md claimed as read in full/,
  ],
  [
    "a Read whose result was an error",
    "Skills read: navara-verify\nFiles read in full: references/spec-sources.md",
    /spec-sources.md claimed as read in full/,
  ],
  [
    "a file written with a heredoc",
    "Skills read: navara-verify\nFiles read in full: notes/plan.md",
    /plan.md claimed as read in full/,
  ],
  [
    "a cat whose failure was hidden (stderr discarded, then || echo)",
    "Skills read: navara-verify\nFiles read in full: guide/B.md",
    /B.md claimed as read in full/,
  ],
  [
    "a cat redirected away",
    "Skills read: navara-verify\nFiles read in full: guide/RELEASE.md",
    /RELEASE.md claimed as read in full/,
  ],
  [
    "a cat that is only text inside a heredoc",
    "Skills read: navara-verify\nFiles read in full: references/heredoc-only.md",
    /heredoc-only.md claimed as read in full/,
  ],
  [
    "a cat whose output was cut to a preview",
    "Skills read: navara-verify\nFiles read in full: guide/RENDERING_PIPELINE.md",
    /RENDERING_PIPELINE.md claimed as read in full/,
  ],
  [
    "a file read at a revision only in part (git show piped on)",
    "Skills read: navara-verify\nFiles read in full: crates/a/src/steps.rs@c3650562afbb",
    /steps.rs@c3650562afbb claimed as read in full/,
  ],
  [
    "a file read at another revision",
    "Skills read: navara-verify\nFiles read in full: crates/a/src/explore.rs@dd048c1ae",
    /explore.rs@dd048c1ae claimed as read in full/,
  ],
  [
    "a working file claimed but only read at a revision",
    "Skills read: navara-verify\nFiles read in full: crates/a/src/known_bugs.rs",
    /known_bugs.rs claimed as read in full/,
  ],
  [
    "a git show with an option",
    "Skills read: navara-verify\nFiles read in full: crates/a/src/stat.rs@c3650562afbb",
    /stat.rs@c3650562afbb claimed as read in full/,
  ],
  [
    "a symbolic revision other than the one read",
    "Skills read: navara-verify\nFiles read in full: crates/a/src/head.rs@HEAD~3",
    /head.rs@HEAD~3 claimed as read in full/,
  ],
  [
    "a revision assigned before a $(...) reassignment",
    "Skills read: navara-verify\nFiles read in full: crates/a/src/moved.rs@dd048c1ae",
    /moved.rs@dd048c1ae claimed as read in full/,
  ],
  [
    "a plain claim matched by a read at a revision with a slash",
    "Skills read: navara-verify\nFiles read in full: origin/feature.v2",
    /origin\/feature.v2 claimed as read in full/,
  ],
  [
    "a cat run in the background",
    "Skills read: navara-verify\nFiles read in full: guide/BIG.md",
    /BIG.md claimed as read in full/,
  ],
  [
    "a cat sent to the background with &",
    "Skills read: navara-verify\nFiles read in full: guide/AMP.md",
    /AMP.md claimed as read in full/,
  ],
  [
    "a git show inside a piped group",
    "Skills read: navara-verify\nFiles read in full: crates/grp.rs@abc1234f",
    /grp.rs@abc1234f claimed as read in full/,
  ],
  [
    "a git show inside a command substitution",
    "Skills read: navara-verify\nFiles read in full: crates/sub.rs@abc1234f",
    /sub.rs@abc1234f claimed as read in full/,
  ],
  [
    "a revision assigned before an export reassignment",
    "Skills read: navara-verify\nFiles read in full: crates/exp.rs@abc1234f",
    /exp.rs@abc1234f claimed as read in full/,
  ],
  [
    "a cat of a path through a variable never assigned",
    "Skills read: navara-verify\nFiles read in full: $NOWHERE/unset.md",
    /\$NOWHERE\/unset.md claimed as read in full/,
  ],
  [
    "a file never opened",
    "Skills read: navara-verify\nFiles read in full: references/state-exploration.md",
    /state-exploration.md claimed as read in full/,
  ],
]) {
  test(`fails on ${what}`, () => {
    const r = check([...READS, text(report)]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, pattern);
  });
}

test("exits 2 without a Skills read line, tool calls or the fixed format", () => {
  assert.equal(check([...READS, text("No list here.")]).status, 2);
  assert.equal(
    check([...READS, text("Skills read: navara-verify")]).status,
    2,
    "a missing Files read in full line",
  );
  assert.equal(check([text("Skills read: navara-verify")]).status, 2);
  const prose = check([
    ...READS,
    text("Skills read: navara-verify and the references of it\nFiles read in full: none"),
  ]);
  assert.equal(prose.status, 2);
  assert.match(prose.stderr, /not skill names or paths/);
  assert.equal(
    spawnSync("node", [SCRIPT], { encoding: "utf8" }).status,
    2,
  );
});

test("a file claim without its directory is malformed, not matched by name", () => {
  for (const claim of ["SKILL.md", "check-skills-read.mjs", "./iteration.md"]) {
    const r = check([...READS, text(`Skills read: navara-verify\nFiles read in full: ${claim}`)]);
    assert.equal(r.status, 2, `${claim}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /not skill names or paths/, claim);
    assert.match(r.stderr, /each path with its directory/, claim);
  }
});

// WORKER.md: an agent whose brief or starting skill fixes its output form
// leaves the two lines out. That omission is reported per transcript as not
// checked, apart from a broken transcript (exit 2).
test("a forked skill's agent without the lines is not checked", () => {
  const r = check([...READS, text('[{"file":"a.rs","line":3}]')], { marker: FORKED });
  // Nothing was checked: exit 2, as for every check that ran on nothing.
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /agent-a1\.jsonl not checked: started by the forked skill code-review/);
  assert.match(r.stderr, /1 transcript\(s\), 1 not checked, 0 claim\(s\), 0 unsupported/);
});

test("--fixed-form accepts a transcript without the lines", () => {
  const r = check([...READS, text("| # | finding |")], { args: ["--fixed-form"] });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /no transcript was checked/);
  assert.match(r.stderr, /not checked: its brief fixes the output form \(--fixed-form\)/);
});

test("lines that are there are checked, forked skill or --fixed-form", () => {
  const report = text("Skills read: navara-page-testing\nFiles read in full: none");
  for (const opts of [{ marker: FORKED }, { args: ["--fixed-form"] }]) {
    const r = check([...READS, report], opts);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /navara-page-testing claimed as loaded/);
  }
});

test("a valid omission does not excuse a broken transcript", () => {
  for (const opts of [{ marker: FORKED }, { args: ["--fixed-form"] }]) {
    const one = check([...READS, text("Skills read: navara-verify")], opts);
    assert.equal(one.status, 2, `only one of the two lines: ${one.stderr}`);
    const other = check([...READS, text("Files read in full: none")], opts);
    assert.equal(other.status, 2, `only the other line: ${other.stderr}`);
    assert.equal(check([text("x")], opts).status, 2, "no tool calls");
  }
});

test("a forked-skill marker it cannot read exits 2", () => {
  for (const marker of ["", "not json", "{}", '{"skillName":""}', '{"skillName":3}']) {
    // The lines are fine, so only the marker can fail the run.
    const r = check([...READS, text("Skills read: navara-verify\nFiles read in full: none")], {
      marker,
    });
    assert.equal(r.status, 2, `${JSON.stringify(marker)}: ${r.stderr}`);
    assert.match(r.stderr, /forked-skill\.json/);
  }
});

test("without a marker or --fixed-form a missing pair names the option", () => {
  const r = check([...READS, text("No list here.")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--fixed-form/);
});

test("an unknown option exits 2", () => {
  const r = check([...READS, text("x")], { args: ["--fixed"] });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
  assert.equal(spawnSync("node", [SCRIPT, "--fixed-form"], { encoding: "utf8" }).status, 2);
});

test("one checked transcript beside a skipped one decides the exit", () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-read-"));
  const write = (name, entries) =>
    writeFileSync(join(dir, name), entries.map((e) => JSON.stringify(e)).join("\n"));
  write("agent-a1.jsonl", [...READS, text("| # | finding |")]);
  writeFileSync(join(dir, "agent-a1.forked-skill.json"), FORKED);
  write("agent-a2.jsonl", [...READS, text("Skills read: none\nFiles read in full: none")]);
  const r = spawnSync("node", [SCRIPT, join(dir, "agent-a1.jsonl"), join(dir, "agent-a2.jsonl")], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  // "none / none" was found and checked: a checked result.
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /2 transcript\(s\), 1 not checked, 0 claim\(s\)/);
});

test("a bare file name at a revision is the file at the repository root", () => {
  const ok = check([
    ...READS,
    call("Bash", { command: "git show dd048c1ae:Makefile.toml" }),
    text("Skills read: navara-verify\nFiles read in full: Makefile.toml@dd048c1ae"),
  ]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  // Not matched by name: the transcript read crates/a/src/known_bugs.rs.
  const deep = check([...READS, text("Skills read: navara-verify\nFiles read in full: known_bugs.rs@dd048c1ae")]);
  assert.equal(deep.status, 1, deep.stdout + deep.stderr);
  assert.match(deep.stdout, /known_bugs\.rs@dd048c1ae claimed as read in full/);
  // A working-file read of a root file does not support a claim at a revision.
  const plain = check([
    ...READS,
    ...read(`${REPO}/Makefile.toml`),
    text("Skills read: navara-verify\nFiles read in full: Makefile.toml@dd048c1ae"),
  ]);
  assert.equal(plain.status, 1, plain.stdout + plain.stderr);
  // A bare name with `@` is not matched by name against working files either.
  const named = check([...READS, text("Skills read: navara-verify\nFiles read in full: shapes@2x.json")]);
  assert.equal(named.status, 1, named.stdout + named.stderr);
});

test("a Read counts as full only when its result reached the end of the file", () => {
  const big = `${REPO}/guide/BIG_READ.md`;
  const claim = (path) => text(`Skills read: navara-verify\nFiles read in full: ${path}`);
  // Cut at the tool's 2,000 lines of a 2,500-line file.
  const cut = check([...READS, ...read(big, { shown: 2000, total: 2500 }), claim("guide/BIG_READ.md")]);
  assert.equal(cut.status, 1, cut.stdout + cut.stderr);
  assert.match(cut.stdout, /BIG_READ\.md claimed as read in full/);
  // The same cut without the recorded counts: 2,000 numbered lines may be cut.
  const bare = check([...READS, ...read(big, { shown: 2000, counts: false }), claim("guide/BIG_READ.md")]);
  assert.equal(bare.status, 1, bare.stdout + bare.stderr);
  // A Read whose result the transcript does not hold.
  const lost = check([...READS, call("Read", { file_path: big }), claim("guide/BIG_READ.md")]);
  assert.equal(lost.status, 1, lost.stdout + lost.stderr);
  // A range that started below line 1.
  const tail = check([...READS, ...read(big, { input: { offset: 3 }, start: 3, shown: 10, total: 12 }), claim("guide/BIG_READ.md")]);
  assert.equal(tail.status, 1, tail.stdout + tail.stderr);
  // A range that covered the whole file is a full read.
  const whole = check([...READS, ...read(big, { input: { offset: 1, limit: 3000 }, shown: 2500, total: 2500 }), claim("guide/BIG_READ.md")]);
  assert.equal(whole.status, 0, whole.stdout + whole.stderr);
  // A range without the recorded counts may have stopped before the end.
  const ranged = check([...READS, ...read(big, { input: { limit: 10 }, shown: 10, counts: false }), claim("guide/BIG_READ.md")]);
  assert.equal(ranged.status, 1, ranged.stdout + ranged.stderr);
  // A short file without the recorded counts.
  const short = check([...READS, ...read(big, { shown: 10, counts: false }), claim("guide/BIG_READ.md")]);
  assert.equal(short.status, 0, short.stdout + short.stderr);
});

test("a commented-out command, a command inside a string and the other forms of a read", () => {
  const entries = [
    ...READS,
    call("Bash", { command: `# cat ${REPO}/guide/C.md` }),
    call("Bash", { command: `echo "cat ${REPO}/guide/D.md"` }),
    call("Bash", { command: `bash -c "cat ${REPO}/guide/E.md"` }),
    call("Bash", { command: `cat -- ${REPO}/guide/F.md` }),
    call("Bash", { command: `cat ${REPO}/guide/G.md ${REPO}/guide/H.md` }),
    call("Bash", { command: `cat < ${REPO}/guide/I.md` }),
    call("Bash", { command: `/bin/cat ${REPO}/guide/J.md` }),
    call("Bash", { command: `git --no-pager show abc1234f:crates/pager.rs` }),
  ];
  const claim = (path) => check([...entries, text(`Skills read: navara-verify\nFiles read in full: ${path}`)]);
  for (const path of ["guide/F.md", "guide/G.md", "guide/H.md"]) assert.equal(claim(path).status, 0, path);
  // Not run, or run in a way it does not credit: a finding, never a pass.
  for (const path of ["guide/C.md", "guide/D.md", "guide/E.md", "guide/I.md", "guide/J.md", "crates/pager.rs@abc1234f"]) {
    const r = claim(path);
    assert.equal(r.status, 1, `${path}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /claimed as read in full/, path);
  }
});

test("report lines are read in their other forms, not from a comment or a quote", () => {
  const lines = (report) => check([...READS, text(report)]);
  // An HTML comment or a quote before the lines is not the report.
  const quoted = lines(
    "<!-- Skills read: navara-page-testing -->\n> Skills read: navara-page-testing\n\n- **Skills read:** navara-verify\n- **Files read in full:** none",
  );
  assert.equal(quoted.status, 0, quoted.stdout + quoted.stderr);
  // Lowercase labels and a list on the next lines are read.
  const listed = lines("skills read:\n  navara-page-testing\nfiles read in full: none");
  assert.equal(listed.status, 1, listed.stdout + listed.stderr);
  assert.match(listed.stdout, /navara-page-testing claimed as loaded/);
  // Only in a comment: no report.
  assert.equal(lines("<!-- Skills read: navara-verify\nFiles read in full: none -->").status, 2);
  // Items separated by `;` are not names it can read.
  assert.equal(lines("Skills read: navara-verify; navara-engine-dev\nFiles read in full: none").status, 2);
});
