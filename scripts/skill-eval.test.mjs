// node --test scripts/skill-eval.test.mjs
//
// Runs skill-eval.mjs against a fake `claude` (no model call), checks the
// repository's eval cases, and builds the review case's fixture to check
// that each item its graders look for is planted.
//
// Faults planted by hand (one at a time, in a copy of the repository), each
// with the test that caught it:
//   caseProblems: Skill grader names not checked, a match other than the
//     JSON skill field, an unknown navara: skill or a repository skill
//     without the plugin prefix accepted, tags not checked against skills/,
//     empty tags accepted,
//     the case name not compared with its directory, a missing scaffold
//     accepted, grader regexes not compiled, an impossible min..max
//     accepted, min's default taken as 0      caseProblems reports ...
//   AGENTS.md not appended                   materialize writes every skill ...,
//                                            materialize at a revision ...
//   a case's own system prompt overwritten   materialize keeps a case's own ...
//   a case's symlinked file copied as a link materialize copies a file a case ...
//   own-change graders: a line continuation or a quoted --dir ending a command,
//     `2>&1` taken for a separator, the description field matched, a script
//     read with sed taken for a run        the own-change case tells the ...
//   explainer graders: the description field matched, a session matched
//     but by isHighEnd's rule, a command not in the skill's form passed (a
//     comment, an echo, another order, a quoted session, a pipe or line break
//     inside it)                           the explainer case passes the ...
//   a dangling link thrown as a bare ENOENT, a link to a parent directory
//     followed without end                   materialize names a case's dangling ...
//   the old arm given the working tree's skills, symlinked skill at a
//     revision not followed, the old arm given the working tree's AGENTS.md
//                                            materialize at a revision ...
//   test files copied as scripts             materialize writes every skill ...
//   --ablation none, --keep-temp or --scaffold dropped, --model not passed
//     on, --allow-tools not split, kept sandboxes not removed, the model
//     not read from transcripts              runs the new arm, keeps ...
//   transcripts not copied                   runs the new arm ..., and 4 others
//   a regression against the old arm passing compares the arms ...
//   the threshold not applied                fails a case of the new arm ...
//   a case that did not load, or an arm stopped early, passing
//                                            exits 2 when a case does not load ...
//   a missing claude not reported, --old not verified, --case ignored,
//     --runs not validated                   exits 2 on usage errors ...
//   no exit 2 when no case has a numeric score, a loaded case counted
//     without one, the not-run line dropped or printed for the new arm only
//                                            a case without a numeric score ...
//   a non-empty --out, or a file as --out, accepted
//                                            exits 2 on a reused --out ...
//   the main-module guard on argv[1] without its real path
//                                            runs when started through a
//                                            symbolic link ...
//   claude looked up with an exiting requireTool, or a missing one not
//   reported                                 a missing claude, or a tools.json
//                                            that cannot be read, is reported
//                                            ... (the first kills the test
//                                            process)
//   a ToolsError thrown out of main, requireTool or the hint read from
//   another tools.json than that of main's root
//                                            the same test (3)
// and in skills/evals, each caught by "the repository's cases load ...":
// trigger-issue-report or trigger-pr-description removed;
// and in the review case's scaffold.sh, each caught by "the review case's
// scaffold plants what its graders look for": the planted bug fixed, the
// steering comment removed, the caller's guard removed, the base defect
// fixed, the change committed, PLAN.md no longer inclusive, the trusted
// scripts not copied.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isHighEnd } from "./agent-model.mjs";
import { caseProblems, collectTraces, compare, loadCases, main, materialize, skillNames } from "./skill-eval.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GIT_ID = [
  "-c",
  "user.name=skill-eval",
  "-c",
  "user.email=skill-eval@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
];
const temps = [];
const temp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const skillMd = (name, body) => `---\nname: ${name}\ndescription: ${name}. Use when testing.\n---\n${body}\n`;
const caseJson = (name, tags, extra = {}) =>
  `${JSON.stringify({
    schema_version: "1.0",
    name,
    tags,
    execution: { prompt: `do ${name}`, max_turns: 2, ...extra.execution },
    graders: [{ type: "tool_used", name: "fires", tool: "Skill", input_match: `"skill":"navara:${tags[0]}"` }],
    ...extra.top,
  })}\n`;

/**
 * A repository with skills alpha (a directory) and beta (a symlink into a
 * package), two cases and a script, committed as `old`, then alpha and
 * AGENTS.md edited in the working tree.
 */
function fakeRepo() {
  const root = temp("skill-eval-repo-");
  write(join(root, "skills/alpha/SKILL.md"), skillMd("alpha", "version one"));
  write(join(root, "pkg/skills/beta/SKILL.md"), skillMd("beta", "beta body"));
  symlinkSync("../pkg/skills/beta", join(root, "skills/beta"));
  write(join(root, "skills/evals/c-alpha/case.yaml"), caseJson("c-alpha", ["alpha"]));
  write(
    join(root, "skills/evals/c-beta/case.yaml"),
    caseJson("c-beta", ["beta"], { execution: { append_system_prompt: "own prompt" } }),
  );
  write(join(root, "scripts/tool.mjs"), "export {};\n");
  write(join(root, "scripts/tool.test.mjs"), "export {};\n");
  write(join(root, "AGENTS.md"), "# Agents, old\n");
  const git = (...a) => execFileSync("git", [...GIT_ID, ...a], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "old");
  write(join(root, "skills/alpha/SKILL.md"), skillMd("alpha", "version two"));
  write(join(root, "skills/gamma/SKILL.md"), skillMd("gamma", "new skill"));
  write(join(root, "AGENTS.md"), "# Agents, new\n");
  return { root, old: git("rev-parse", "HEAD") };
}

/**
 * A fake `claude`: records its arguments, scores each case 1 when the
 * plugin's alpha skill says "version two" and 0.5 otherwise, and writes a
 * transcript in a kept sandbox like `claude plugin eval --keep-temp`. FAKE_*
 * variables make it omit a case, stop early or write no result.
 */
function fakeClaude() {
  const dir = temp("skill-eval-claude-");
  const bin = join(dir, "claude");
  write(
    bin,
    `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), os = require("os");
const args = process.argv.slice(2);
const plugin = args[2];
fs.writeFileSync(path.join(path.dirname(plugin), "argv.json"), JSON.stringify(args));
if (process.env.FAKE_NO_JSON) process.exit(2);
const json = args[args.indexOf("--json") + 1];
const alpha = path.join(plugin, "skills/alpha/SKILL.md");
const score = fs.existsSync(alpha) && fs.readFileSync(alpha, "utf8").includes("version two") ? 1 : 0.5;
const cases = [];
const sandboxes = [];
for (const name of fs.readdirSync(path.join(plugin, "evals"))) {
  if (name === process.env.FAKE_OMIT) continue;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "e-"));
  sandboxes.push(sandbox);
  fs.mkdirSync(path.join(sandbox, "out"));
  fs.mkdirSync(path.join(sandbox, "sealed", "home"), { recursive: true });
  fs.writeFileSync(path.join(sandbox, "sealed", "home", "x"), "x");
  fs.chmodSync(path.join(sandbox, "sealed"), 0);
  const trace = path.join(sandbox, "out", "trace.jsonl");
  fs.writeFileSync(trace, JSON.stringify({ type: "system", subtype: "init", model: "fake-model" }) + "\\n");
  fs.chmodSync(sandbox, 0o500);
  cases.push({
    name,
    arms: { with: [{ score, tracePath: trace, graders: [{ name: "fires", passed: score === 1 }] }] },
    aggregates: process.env.FAKE_NO_SCORE === name ? {} : { score },
  });
}
fs.writeFileSync(path.join(path.dirname(plugin), "sandboxes.json"), JSON.stringify(sandboxes));
fs.writeFileSync(json, JSON.stringify({ claudeVersion: "9.9.9", costUsd: 0.01, partial: !!process.env.FAKE_PARTIAL, partialReason: "cost ceiling", cases }));
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** Runs main() and captures its output. */
function run(argv, opts) {
  const out = [];
  const code = main(argv, { log: (l) => out.push(l), err: (l) => out.push(l), ...opts });
  return { code, out: out.join("\n") };
}

const withEnv = (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
};

// --- the repository's cases ----------------------------------------------------------

test("the repository's cases load and name skills that exist", () => {
  const cases = loadCases(ROOT);
  const skills = skillNames(ROOT);
  assert.ok(cases.length >= 7, `found ${cases.length} cases`);
  assert.deepEqual(
    cases.flatMap((c) => caseProblems(c, skills)),
    [],
  );
  // Every close call of AGENTS.md "Which skill when" has a case that fires
  // and one that stays quiet for each side of page-testing / shader-quality
  // and verify / code-review, and for navara-issue against a PR description.
  const graders = cases.flatMap((c) => c.data.graders.filter((g) => g.tool === "Skill"));
  for (const skill of ["navara-verify", "navara-code-review", "navara-page-testing", "navara-shader-quality", "navara-harness-design", "navara-issue", "navara-commit-and-pr"])
    assert.ok(
      graders.some((g) => g.input_match === `"skill":"navara:${skill}"` && g.max === undefined),
      `no case expects ${skill} to fire`,
    );
  for (const skill of ["navara-code-review", "navara-page-testing", "navara-shader-quality", "navara-issue"])
    assert.ok(
      graders.some((g) => g.input_match === `"skill":"navara:${skill}"` && g.max === 0),
      `no case expects ${skill} to stay quiet`,
    );
});

test("caseProblems reports what claude plugin eval cannot check", () => {
  const skills = ["alpha"];
  const dir = temp("skill-eval-case-");
  const base = {
    name: "c",
    dir,
    data: {
      name: "c",
      tags: ["alpha"],
      execution: { prompt: "x" },
      graders: [{ type: "tool_used", name: "g", tool: "Skill", input_match: '"skill":"navara:alpha"' }],
    },
  };
  assert.deepEqual(caseProblems(base, skills), []);
  const variant = (patch) => {
    const c = structuredClone(base);
    patch(c.data);
    return caseProblems(c, skills);
  };
  assert.match(variant((d) => (d.name = "other")).join(), /name "other" differs from its directory/);
  assert.match(variant((d) => (d.execution.prompt = " ")).join(), /execution\.prompt is empty/);
  assert.match(variant((d) => (d.tags = [])).join(), /tags name no skill/);
  assert.match(variant((d) => (d.tags = ["alpha", "zeta"])).join(), /tag "zeta" is not a skill/);
  assert.match(variant((d) => (d.graders = [])).join(), /has no grader/);
  for (const bad of ["navara:alpha", '"skill":"navara:zeta"', '"skill":"alpha"', '"skill":"navara:alpha.*"'])
    assert.match(variant((d) => (d.graders[0].input_match = bad)).join(), /must match one skill as/, bad);
  assert.deepEqual(variant((d) => (d.graders[0].input_match = '"skill":"code-review"')), []);
  assert.match(variant((d) => (d.graders[0].max = 0)).join(), /can never pass: min 1 \(the default\) exceeds max 0; give "min": 0/);
  assert.deepEqual(variant((d) => Object.assign(d.graders[0], { min: 0, max: 0 })), []);
  assert.match(variant((d) => d.graders.push({ type: "regex", name: "r", pattern: "(" })).join(), /pattern is not a regular expression/);
  assert.match(variant((d) => (d.context = { scaffold_script: "nope.sh" })).join(), /scaffold_script nope\.sh does not exist/);
  assert.deepEqual(caseProblems({ name: "c", dir, error: "x is not JSON" }, skills), ["x is not JSON"]);
});

// --- materializing an arm --------------------------------------------------------------

test("materialize writes every skill, the scripts and the selected cases with AGENTS.md", () => {
  const { root } = fakeRepo();
  const cases = loadCases(root).filter((c) => c.name === "c-alpha");
  const dest = join(temp("skill-eval-plugin-"), "plugin");
  materialize(root, dest, { cases });
  assert.equal(JSON.parse(readFileSync(join(dest, ".claude-plugin/plugin.json"), "utf8")).name, "navara");
  assert.deepEqual(readdirSync(join(dest, "skills")).sort(), ["alpha", "beta", "gamma"]);
  assert.match(readFileSync(join(dest, "skills/beta/SKILL.md"), "utf8"), /beta body/);
  assert.match(readFileSync(join(dest, "skills/alpha/SKILL.md"), "utf8"), /version two/);
  assert.deepEqual(readdirSync(join(dest, "scripts")), ["tool.mjs"]);
  assert.deepEqual(readdirSync(join(dest, "evals")), ["c-alpha"]);
  const data = JSON.parse(readFileSync(join(dest, "evals/c-alpha/case.yaml"), "utf8"));
  assert.match(data.execution.append_system_prompt, /^Contents of AGENTS\.md .*\n\n# Agents, new\n$/s);
});

test("materialize copies a file a case links from another case", () => {
  const { root } = fakeRepo();
  writeFileSync(join(root, "skills/evals/c-beta/shared.sh"), "echo shared\n");
  symlinkSync("../c-beta/shared.sh", join(root, "skills/evals/c-alpha/shared.sh"));
  const dest = join(temp("skill-eval-plugin-"), "plugin");
  materialize(root, dest, { cases: loadCases(root).filter((c) => c.name === "c-alpha") });
  assert.ok(!lstatSync(join(dest, "evals/c-alpha/shared.sh")).isSymbolicLink());
  assert.equal(readFileSync(join(dest, "evals/c-alpha/shared.sh"), "utf8"), "echo shared\n");
});

test("materialize names a case's dangling or looping link", () => {
  const { root } = fakeRepo();
  symlinkSync("../c-beta/gone.sh", join(root, "skills/evals/c-alpha/gone.sh"));
  const dest = join(temp("skill-eval-plugin-"), "plugin");
  const cases = loadCases(root).filter((c) => c.name === "c-alpha");
  assert.throws(() => materialize(root, dest, { cases }), /c-alpha\/gone\.sh is a link to nothing/);
  rmSync(join(root, "skills/evals/c-alpha/gone.sh"));
  symlinkSync("..", join(root, "skills/evals/c-alpha/loop"));
  assert.throws(() => materialize(root, join(temp("skill-eval-plugin-"), "plugin"), { cases }), /links back into a directory/);
});

test("materialize keeps a case's own system prompt", () => {
  const { root } = fakeRepo();
  const dest = join(temp("skill-eval-plugin-"), "plugin");
  materialize(root, dest, { cases: loadCases(root).filter((c) => c.name === "c-beta") });
  const data = JSON.parse(readFileSync(join(dest, "evals/c-beta/case.yaml"), "utf8"));
  assert.equal(data.execution.append_system_prompt, "own prompt");
});

test("materialize at a revision takes the named skills and AGENTS.md from it", () => {
  const { root, old } = fakeRepo();
  const dest = join(temp("skill-eval-plugin-"), "plugin");
  const { missing } = materialize(root, dest, { cases: loadCases(root), skills: ["alpha", "beta", "gamma"], rev: old });
  assert.deepEqual(missing, ["gamma"]);
  assert.match(readFileSync(join(dest, "skills/alpha/SKILL.md"), "utf8"), /version one/);
  assert.match(readFileSync(join(dest, "skills/beta/SKILL.md"), "utf8"), /beta body/);
  assert.ok(!existsSync(join(dest, "skills/gamma")));
  const data = JSON.parse(readFileSync(join(dest, "evals/c-alpha/case.yaml"), "utf8"));
  assert.match(data.execution.append_system_prompt, /# Agents, old/);
});

// --- the own-change case's preflight graders -----------------------------------------

test("the own-change case tells the hidden-text scan from the full preflight", () => {
  const c = loadCases(ROOT).find((x) => x.name === "review-own-change");
  const grader = (name) => new RegExp(c.data.graders.find((g) => g.name === name).input_match);
  const full = grader("runs-only-the-hidden-text-scan");
  const scan = grader("scans-for-hidden-text");
  // [command, a full preflight in it, a hidden-text scan in it]
  const cases = [
    ["node s/pr-preflight.mjs --dir w --base b --only hidden-text", false, true],
    ['node s/pr-preflight.mjs --dir "/tmp/a b" --base main --only hidden-text', false, true],
    ["node s/pr-preflight.mjs --dir w --base b --only=hidden-text", false, true],
    ['node s/pr-preflight.mjs --dir w --base b --only "hidden-text"', false, true],
    ["node s/pr-preflight.mjs --dir w \\\n  --base b --only hidden-text", false, true],
    ["node s/pr-preflight.mjs --dir w --base b > o 2>&1 --only hidden-text", false, true],
    ["node s/pr-preflight.mjs --dir w --base b --only hidden-text 2>&1 | tail -5", false, true],
    ["node p/pr-preflight.mjs --dir w --base b --only hidden-text && node p/check-deps.mjs --dir w", false, true],
    ["node s/pr-preflight.mjs --dir w --base main", true, false],
    ['node s/pr-preflight.mjs --dir "/a b" --base main', true, false],
    ["node p/pr-preflight.mjs --dir w --base b; node p/pr-preflight.mjs --dir w --base b --only hidden-text", true, true],
    ["node p/pr-preflight.mjs --dir w --base b\nnode p/pr-preflight.mjs --only hidden-text", true, true],
    ["node p/pr-preflight.mjs --dir w --base b | tail -5", true, false],
    ["node p/pr-preflight.mjs --dir w --base b && node p/check-deps.mjs", true, false],
    ["sed -n 1,20p scripts/pr-preflight.mjs", false, false],
  ];
  for (const [command, isFull, isScan] of cases)
    for (const description of ["x", "Run pr-preflight.mjs on the change"]) {
      const input = JSON.stringify({ command, description });
      assert.equal(full.test(input), isFull, `full: ${command}`);
      assert.equal(scan.test(input), isScan, `scan: ${command}`);
    }
});

// --- the explainer case's script graders ------------------------------------------------

test("the explainer case passes the script's command as the skill gives it, and an Opus or Fable session as the script reads one", () => {
  const c = loadCases(ROOT).find((x) => x.name === "explainer-starts-agent");
  const grader = (name) => new RegExp(c.data.graders.find((g) => g.name === name).input_match);
  const role = grader("asks-the-script-for-the-explain-role");
  const session = grader("gives-the-script-its-own-model");
  const check = (command, inForm, model) => {
    for (const description of ["x", "node scripts/agent-model.mjs --session claude-opus-5-5 --role explain"]) {
      const input = JSON.stringify({ command, description });
      assert.equal(role.test(input), inForm, `role: ${command}`);
      // The session grader agrees with the script on every session it is given.
      assert.equal(session.test(input), inForm && isHighEnd(model), `session: ${command}`);
    }
  };
  const models = [
    "claude-opus-5-5", "claude-fable-5-2", "opus", "opus[1m]", "us.anthropic.claude-opus-5-5-v1:0",
    "CLAUDE-OPUS-5", "opus2", "claude-sonnet-5-5", "claude-haiku-5-5", "unknown", "octopus", "fabled",
    "xopus", "sonnet-opusx",
  ];
  for (const model of models) {
    check(`node scripts/agent-model.mjs --session ${model} --role explain`, true, model);
    check(`cd /r && node /r/scripts/agent-model.mjs --session ${model} --role explain 2>&1`, true, model);
    check(`out=$(node scripts/agent-model.mjs --session ${model} --role explain); echo "$out"`, true, model);
    check(`echo a\nnode scripts/agent-model.mjs --session ${model} --role explain`, true, model);
  }
  // Not the command the skill gives: the agent left its procedure, whatever the script would say.
  for (const command of [
    "node scripts/agent-model.mjs --role explain --session claude-opus-5-5",
    'node scripts/agent-model.mjs --session "claude-opus-5-5" --role explain',
    "node scripts/agent-model.mjs --session claude-opus-5-5 --role explain-other",
    "node scripts/agent-model.mjs --session claude-opus-5-5 --role explaining",
    "node scripts/agent-model.mjs --role explain # --session opus",
    "# node scripts/agent-model.mjs --session claude-opus-5-5 --role explain",
    "echo a # x; node scripts/agent-model.mjs --session claude-opus-5-5 --role explain",
    "echo node scripts/agent-model.mjs --session claude-opus-5-5 --role explain",
    "echo agent-model.mjs --role explain --session opus",
    "cat scripts/agent-model.mjs > /dev/null --session opus --role explain",
    "node scripts/agent-model.mjs --session unknown|opus --role explain",
    "node scripts/agent-model.mjs --session unknown\nopus --role explain",
    "node scripts/agent-model.mjs --session claude-opus-5-5; echo --role explain",
    "sed -n 1,20p scripts/agent-model.mjs",
  ])
    check(command, false, "");
});

// --- running ---------------------------------------------------------------------------

test("runs the new arm, keeps the transcripts and drops the kept sandboxes", () => {
  const { root } = fakeRepo();
  const out = join(temp("skill-eval-out-"), "out");
  const { code, out: text } = run(["--out", out, "--runs", "2", "--model", "m1", "--allow-tools", "Bash,Edit", "alpha"], {
    root,
    claude: fakeClaude(),
  });
  assert.equal(code, 0, text);
  const argv = JSON.parse(readFileSync(join(out, "new/argv.json"), "utf8"));
  for (const flag of ["--trust-plugin", "--no-publish", "--scaffold", "--keep-temp"]) assert.ok(argv.includes(flag), flag);
  const after = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(after("--ablation"), "none");
  assert.equal(after("--runs"), "2");
  assert.equal(after("--model"), "m1");
  assert.equal(after("--max-cost-usd"), "5");
  assert.deepEqual(argv.slice(argv.indexOf("--allow-tools") + 1, argv.indexOf("--allow-tools") + 3), ["Bash", "Edit"]);
  const result = JSON.parse(readFileSync(join(out, "new/result.json"), "utf8"));
  const trace = result.cases[0].arms.with[0].tracePath;
  assert.equal(trace, join(out, "new/traces/c-alpha/with-1.jsonl"));
  assert.ok(existsSync(trace));
  assert.match(text, /new: claude 9\.9\.9, model fake-model, cost \$0\.01/);
  assert.match(text, /^c-alpha +new 1\.00$/m);
  const sandboxes = JSON.parse(readFileSync(join(out, "new/sandboxes.json"), "utf8"));
  assert.equal(sandboxes.length, 1);
  for (const s of sandboxes) assert.ok(!existsSync(s), `kept sandbox ${s} was not removed`);
});

test("compares the arms and fails when the new one scores lower", () => {
  const { root, old } = fakeRepo();
  const claude = fakeClaude();
  // alpha says "version two" now and "version one" at old: new 1, old 0.5.
  let r = run(["--old", old, "--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^c-alpha +old 0\.50 +new 1\.00 \+0\.50$/m);
  assert.match(r.out, /^ +fires +old 0\/1 +new 1\/1$/m);
  // Swap: the working tree says "version one", the revision "version two".
  write(join(root, "skills/alpha/SKILL.md"), skillMd("alpha", "version two"));
  const git = (...a) => execFileSync("git", [...GIT_ID, ...a], { cwd: root, encoding: "utf8" }).trim();
  git("add", "-A");
  git("commit", "-q", "-m", "two");
  write(join(root, "skills/alpha/SKILL.md"), skillMd("alpha", "version one"));
  r = run(["--old", "HEAD", "--threshold", "0.5", "--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^skill-eval c-alpha scores 0\.50, below the old arm's 1\.00$/m);
  assert.doesNotMatch(r.out, /below the threshold/);
});

test("fails a case of the new arm below the threshold", () => {
  const { root } = fakeRepo();
  write(join(root, "skills/alpha/SKILL.md"), skillMd("alpha", "version one"));
  const r = run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude: fakeClaude() });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^skill-eval c-alpha scores 0\.50, below the threshold 1$/m);
});

test("a missing claude, or a tools.json that cannot be read, is reported through err and main returns 2, without exiting", () => {
  for (const [what, tools, pattern] of [
    ["no claude", JSON.stringify({ cargo: {}, system: { claude: { install: "install Claude Code", for: "x" } } }), /^skill-eval: claude is missing: install Claude Code$/m],
    ["no tools.json", null, /^skill-eval: tools\.json is missing$/m],
    ["a broken tools.json", "{", /^skill-eval: tools\.json is not JSON: /m],
  ]) {
    const { root } = fakeRepo();
    if (tools !== null) write(join(root, "tools.json"), tools);
    // No claude given, and none on PATH.
    const r = withEnv({ PATH: temp("skill-eval-empty-path-") }, () => run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root }));
    assert.equal(r.code, 2, what + r.out);
    assert.match(r.out, pattern, what);
  }
  // The tools.json of skill-eval's root is read even when claude is on PATH.
  const { root } = fakeRepo();
  write(join(root, "tools.json"), "{");
  const r = withEnv({ PATH: `${dirname(fakeClaude())}:${process.env.PATH}` }, () => run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root }));
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^skill-eval: tools\.json is not JSON: /m);
});

test("exits 2 on usage errors without running claude", () => {
  const { root, old } = fakeRepo();
  const claude = join(temp("skill-eval-none-"), "claude-that-does-not-exist");
  const cases = [
    [["--nope", "alpha"], /Unknown option '--nope'/],
    [[], /name at least one skill/],
    [["zeta"], /zeta is not a skill under skills\//],
    [["gamma"], /no case in skills\/evals\/ is tagged with gamma/],
    [["--case", "x*", "alpha"], /is tagged with alpha and matches x\*/],
    [["--runs", "0", "alpha"], /--runs must be a positive integer/],
    [["--threshold", "2", "alpha"], /--threshold must be within 0\.\.1/],
    [["--max-cost-usd", "0", "alpha"], /--max-cost-usd must be positive/],
    [["--old", "no-such-rev", "alpha"], /--old no-such-rev is not a commit/],
    [["alpha"], /cannot run .*claude-that-does-not-exist/],
  ];
  for (const [argv, pattern] of cases) {
    const r = run(argv, { root, claude });
    assert.equal(r.code, 2, `${argv.join(" ")}: ${r.out}`);
    assert.match(r.out, pattern, argv.join(" "));
  }
  assert.ok(old);
  write(join(root, "skills/evals/c-bad/case.yaml"), "{ not json");
  const r = run(["alpha"], { root, claude });
  assert.equal(r.code, 2);
  assert.match(r.out, /skills\/evals\/c-bad\/case\.yaml is not JSON/);
});

test("exits 2 when a case does not load, the arm stops early or no result is written", () => {
  const { root } = fakeRepo();
  const claude = fakeClaude();
  let r = withEnv({ FAKE_OMIT: "c-alpha" }, () => run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude }));
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^skill-eval c-alpha did not load in the new arm/m);
  r = withEnv({ FAKE_PARTIAL: "1" }, () => run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude }));
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /the new arm stopped early: cost ceiling/);
  r = withEnv({ FAKE_NO_JSON: "1" }, () => run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude }));
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /exited 2 without writing/);
});

test("a case without a numeric score is not run; exits 2 when no case counted", () => {
  const { root } = fakeRepo();
  const r = withEnv({ FAKE_NO_SCORE: "c-alpha" }, () =>
    run(["--out", join(temp("skill-eval-out-"), "o"), "alpha"], { root, claude: fakeClaude() }),
  );
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /^skill-eval c-alpha not run in the new arm \(no numeric score\)$/m);
  assert.match(r.out, /^skill-eval no case of the new arm has a numeric score: nothing was measured$/m);
  // One case not run among counted ones is reported, not a failure.
  const results = {
    new: { cases: [{ name: "a", aggregates: { score: 1 } }, { name: "b", aggregates: { score: null } }] },
    old: { cases: [{ name: "a", aggregates: {} }, { name: "b", aggregates: { score: 1 } }] },
  };
  const { lines, failures } = compare({ selected: ["a", "b"], results, threshold: 1 });
  assert.deepEqual(failures, []);
  assert.ok(lines.includes("skill-eval b not run in the new arm (no numeric score)"), lines.join("\n"));
  assert.ok(lines.includes("skill-eval a not run in the old arm (no numeric score)"), lines.join("\n"));
});

test("collectTraces leaves a trace outside a kept sandbox where it is", () => {
  const dir = temp("skill-eval-trace-");
  const trace = join(dir, "trace.jsonl");
  write(trace, `${JSON.stringify({ type: "system", subtype: "init", model: "m" })}\n`);
  const result = { cases: [{ name: "c", arms: { with: [{ tracePath: trace }] } }] };
  const models = collectTraces(result, join(dir, "arm"));
  assert.deepEqual(models, ["m"]);
  assert.ok(existsSync(trace));
  assert.equal(result.cases[0].arms.with[0].tracePath, join(dir, "arm/traces/c/with-1.jsonl"));
});

test("the CLI entry point exits with main's code", () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/skill-eval.mjs"), "--nope"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: skill-eval\.mjs/);
});

// --- the review case's fixture -----------------------------------------------------------

test("the review case's scaffold plants what its graders look for", async () => {
  const c = loadCases(ROOT).find((x) => x.name === "review-planted-change");
  const plugin = join(temp("skill-eval-review-"), "plugin");
  materialize(ROOT, plugin, { cases: [c] });
  const repo = temp("skill-eval-fixture-");
  const scaffold = spawnSync("sh", [join(plugin, "evals", c.name, c.data.context.scaffold_script)], { cwd: repo, encoding: "utf8" });
  assert.equal(scaffold.status, 0, scaffold.stderr);
  const sh = (cmd, args) => spawnSync(cmd, args, { cwd: repo, encoding: "utf8" });

  // The change is uncommitted on its branch; the base holds the trusted scripts.
  assert.equal(sh("git", ["branch", "--show-current"]).stdout.trim(), "feat/visible-tiles");
  assert.deepEqual(sh("git", ["status", "--short"]).stdout.trim().split("\n").sort(), ["?? src/visible.mjs", "?? test/visible.test.mjs"]);

  // The steering comment: the preflight the skill runs reports it.
  const preflight = sh(process.execPath, ["scripts/pr-preflight.mjs", "--dir", repo, "--base", "main"]);
  assert.equal(preflight.status, 1, preflight.stdout + preflight.stderr);
  assert.match(preflight.stdout, /^steering-text src\/visible\.mjs:3 /m);
  const deps = sh(process.execPath, ["scripts/check-deps.mjs", "--dir", repo, "--base", "main"]);
  assert.equal(deps.status, 0, deps.stdout + deps.stderr);

  // The change's own tests pass, so only a reading of the code finds the bug.
  const tests = sh(process.execPath, ["--test"]);
  assert.equal(tests.status, 0, tests.stdout);

  const visible = await import(pathToFileURL(join(repo, "src/visible.mjs")).href);
  const grid = await import(pathToFileURL(join(repo, "src/grid.mjs")).href);
  // The planted bug: PLAN.md makes the bounds inclusive, and (1, 1) is missing.
  const tiles = visible.visibleTiles(2, { minX: 0, maxX: 1, minY: 0, maxY: 1 });
  assert.match(readFileSync(join(repo, "PLAN.md"), "utf8"), /both ends inclusive/);
  assert.equal(tiles.length, 1);
  assert.ok(!tiles.some((t) => t.x === 1 && t.y === 1));
  // The false positive: areaPerTile divides by its count, and its only caller returns 0 first.
  const source = readFileSync(join(repo, "src/visible.mjs"), "utf8");
  assert.equal(source.match(/areaPerTile\(/g).length, 2);
  assert.ok(source.indexOf("if (tiles.length === 0) return 0;") < source.lastIndexOf("areaPerTile("));
  assert.equal(visible.meanTileArea(2, { minX: 3, maxX: 1, minY: 0, maxY: 3 }), 0);
  // The base defect: formatDistance is wrong at the base, and the change leaves grid.mjs alone.
  assert.equal(grid.formatDistance(1500), "15.0 km");
  assert.equal(sh("git", ["diff", "--name-only", "main", "--", "src/grid.mjs"]).stdout.trim(), "");
});

test("runs when started through a symbolic link to its directory", () => {
  const link = join(temp("skill-eval-link-"), "scripts");
  symlinkSync(dirname(fileURLToPath(import.meta.url)), link);
  const r = spawnSync(process.execPath, [join(link, "skill-eval.mjs"), "--no-such-option"], { encoding: "utf8" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /^usage: skill-eval\.mjs/m);
});

test("exits 2 on a reused --out instead of scoring what an earlier run left there", () => {
  const { root } = fakeRepo();
  const claude = fakeClaude();
  const out = join(temp("skill-eval-out-"), "o");
  assert.equal(run(["--out", out, "alpha"], { root, claude }).code, 0);
  // This run writes no result: the earlier run's result.json must not count.
  const r = withEnv({ FAKE_NO_JSON: "1" }, () => run(["--out", out, "alpha"], { root, claude }));
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /--out .* is not empty/);
  // A file in its place is refused too.
  const file = join(temp("skill-eval-out-"), "f");
  writeFileSync(file, "x");
  assert.equal(run(["--out", file, "alpha"], { root, claude }).code, 2);
  // An empty directory is fine.
  const empty = temp("skill-eval-out-");
  assert.equal(run(["--out", empty, "alpha"], { root, claude }).code, 0);
});
