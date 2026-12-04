// node --test .claude/hooks/subagent-worker.test.mjs
//
// Faults planted by hand in a copy of subagent-worker.sh, each with the test
// that caught it:
//   backslash, quote, tab, CR or newline left unescaped, the text used as
//     printf's format, the WORKER.md path left out of the text, another
//     hookEventName, jq used to build the JSON
//                                   injects WORKER.md verbatim as valid JSON
//   other control characters not dropped
//                                   stays valid JSON when WORKER.md holds ...
//   a checkout without WORKER.md exiting 0, exiting 2, printing to stdout or
//     no message on stderr          fails visibly in a checkout without ...
//   CLAUDE_PROJECT_DIR ignored, the git fallback dropped
//                                   reads WORKER.md from CLAUDE_PROJECT_DIR,
//                                   else from the checkout git names
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "subagent-worker.sh");

/** The first `tool` on PATH. */
const which = (tool) =>
  (process.env.PATH ?? "")
    .split(delimiter)
    .map((d) => join(d, tool))
    .find((p) => existsSync(p));
const BASH = which("bash");

// A PATH with only the tools the hook needs, so it cannot lean on jq.
const BIN = mkdtempSync(join(tmpdir(), "subagent-worker-bin-"));
for (const tool of ["tr", "git"]) symlinkSync(which(tool), join(BIN, tool));
after(() => rmSync(BIN, { recursive: true, force: true }));

/** A checkout holding `worker` as skills/WORKER.md (none when undefined). */
function checkout(worker) {
  const dir = mkdtempSync(join(tmpdir(), "subagent-worker-"));
  if (worker !== undefined) {
    mkdirSync(join(dir, "skills"));
    writeFileSync(join(dir, "skills/WORKER.md"), worker);
  }
  return dir;
}

/** Runs the hook with CLAUDE_PROJECT_DIR set to a checkout of `worker`. */
function hook(worker) {
  const dir = checkout(worker);
  const r = spawnSync(BASH, [HOOK], {
    env: { PATH: BIN, CLAUDE_PROJECT_DIR: dir },
    encoding: "utf8",
  });
  rmSync(dir, { recursive: true, force: true });
  return { ...r, dir };
}

test("injects WORKER.md verbatim as valid JSON", () => {
  const worker =
    '# Rules\n\n- A "quoted" rule with a back\\slash,\ta tab, a CR\r and `code`.\n- $HOME and %s are not expanded.\n';
  const r = hook(worker);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "SubagentStart");
  const context = out.hookSpecificOutput.additionalContext;
  assert.ok(context.includes(worker.trimEnd()), context);
  assert.ok(context.includes(`${r.dir}/skills/WORKER.md`));
});

test("stays valid JSON when WORKER.md holds other control characters", () => {
  const r = hook("# Rules\n\fpage\u001b[1mbold\u001b[0m\u0000\n");
  assert.equal(r.status, 0, r.stderr);
  const context = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes("page[1mbold[0m"), context);
});

test("fails visibly in a checkout without WORKER.md", () => {
  const r = hook(undefined);
  // 1, a non-blocking hook error: reported, and the agent still starts.
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^subagent-worker: no .*skills\/WORKER\.md: the agent starts without its rules/m);
});

test("reads WORKER.md from CLAUDE_PROJECT_DIR, else from the checkout git names", () => {
  const project = checkout("# From the project\n");
  const cwd = checkout("# From git\n");
  execFileSync("git", ["init", "-q"], { cwd });
  const context = (env) =>
    JSON.parse(spawnSync(BASH, [HOOK], { cwd, env: { PATH: BIN, ...env }, encoding: "utf8" }).stdout)
      .hookSpecificOutput.additionalContext;
  try {
    assert.match(context({ CLAUDE_PROJECT_DIR: project }), /# From the project/);
    assert.match(context({}), /# From git/);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
