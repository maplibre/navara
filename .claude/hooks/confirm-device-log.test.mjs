// node --test .claude/hooks/confirm-device-log.test.mjs
//
// Faults planted by hand in confirm-device-log.sh, grouped by what they
// break, each caught here:
//
// Matching the command, each caught by "asks before ..." or "stays silent on ..."
//   the pattern no longer matching `device-log`, the `deviceLog.ts`
//   alternative dropped, the hook asking on every command, the word
//   boundary before `device-log` dropped (asks on `pnpm run confirm-device-log`),
//   the boundary after it dropped (asks on `cat device-log.md`), the
//   runner required before deviceLog.ts dropped (asks on `sed … deviceLog.ts`),
//   `tsx` dropped from the runners.
// The decision
//   the decision changed from "ask" to "allow".
// Reading the input, each caught by "asks when ..."
//   the jq check dropped (a PATH without jq let every command through), jq's
//   failure ignored (unparsable or empty input let the command through),
//   `-e` dropped from jq (empty input read as no command).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "confirm-device-log.sh");

/** The first `tool` on PATH, or undefined. */
const which = (tool) =>
  (process.env.PATH ?? "")
    .split(delimiter)
    .map((d) => join(d, tool))
    .find((p) => existsSync(p));
const BASH = which("bash");
const HAS_JQ = which("jq") !== undefined;

// A PATH holding only what the hook needs besides jq.
const NO_JQ = mkdtempSync(join(tmpdir(), "confirm-device-log-"));
for (const tool of ["grep", "cat"]) symlinkSync(which(tool), join(NO_JQ, tool));
after(() => rmSync(NO_JQ, { recursive: true, force: true }));

/** Runs the hook on `input` (a Bash tool call with `command` when a string). */
const run = (command, { input, path = process.env.PATH } = {}) =>
  spawnSync(BASH, [HOOK], {
    input: input ?? JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, PATH: path },
  });

/** The hook's decision, asserting it asked. */
const asked = (r) => {
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.equal(out.permissionDecision, "ask");
  return out.permissionDecisionReason;
};

const needsJq = { skip: !HAS_JQ && "jq is not installed: the hook asks on every command" };

for (const command of [
  "cargo run -p debug_tile_server -- device-log",
  "pnpm tsx tools/deviceLog.ts --port 8787",
  "pnpm -C debug_tile_server run device-log 8765 /tmp/probe.log",
  "cd debug_tile_server && pnpm device-log 8765 probe.log",
  "npx tsx src/deviceLog.ts 8765 probe.log",
  "node --import tsx debug_tile_server/src/deviceLog.ts 8765 x.log",
]) {
  test(`asks before ${command}`, needsJq, () => {
    assert.match(asked(run(command)), /device log server/);
  });
}

for (const command of [
  "cargo run -p debug_tile_server -- serve",
  // Commands that only name the hook or the server's source.
  "node --test .claude/hooks/confirm-device-log.test.mjs",
  "cat .claude/hooks/confirm-device-log.sh",
  "sed -n 1,20p debug_tile_server/src/deviceLog.ts",
  "git diff -- .claude/hooks/confirm-device-log.sh debug_tile_server/src/deviceLog.ts",
  // Each boundary alone: a longer name ending in device-log, and a file
  // named after it.
  "pnpm run confirm-device-log",
  "cat device-log.md",
]) {
  test(`stays silent on ${command}`, needsJq, () => {
    const r = run(command);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  });
}

test("asks when jq is missing", () => {
  assert.match(asked(run("ls", { path: NO_JQ })), /jq/);
});

test("asks when the input cannot be read", needsJq, () => {
  for (const input of ["not json", ""])
    assert.match(asked(run(undefined, { input })), /cannot read/, JSON.stringify(input));
});
