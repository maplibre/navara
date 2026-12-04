// node --test scripts/require-tool.test.mjs
//
// Sources require-tool.sh in bash with a PATH that holds only the tools a
// case gives it.
//
// Faults planted by hand in require-tool.sh, one at a time, each caught by
// the test named:
//   a missing required tool returning instead of exiting, exiting 1, or
//   printing no hint -> "a missing required tool exits 2 ..." (3);
//   a missing optional tool exiting, or returning 0 -> "a missing optional
//   tool returns 1 ..." (2);
//   any third argument making the tool optional -> "a missing required tool
//   exits 2 ..."; a present tool returning 1 -> "a present tool returns 0".
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "require-tool.sh");
const BASH = spawnSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();

/** Runs `script` in bash after sourcing the helper, with `tools` alone on PATH. */
function run(t, script, tools = []) {
  const dir = mkdtempSync(join(tmpdir(), "require-tool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  for (const name of tools) {
    writeFileSync(join(dir, "bin", name), "#!/bin/sh\n");
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const r = spawnSync(BASH, ["-c", `. "${HELPER}"\n${script}`], {
    encoding: "utf8",
    env: { PATH: join(dir, "bin") },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("a present tool returns 0, required or optional", (t) => {
  const r = run(t, 'require_tool ffmpeg "brew install ffmpeg" && echo required\nrequire_tool ffmpeg x optional && echo optional', ["ffmpeg"]);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "required\noptional\n");
  assert.equal(r.err, "");
});

test("a missing required tool exits 2 with its hint, whatever else is passed", (t) => {
  for (const third of ["", " yes", " Optional"]) {
    const r = run(t, `require_tool ffmpeg "brew install ffmpeg"${third}\necho went on`);
    assert.equal(r.status, 2, third);
    assert.equal(r.err, "ffmpeg is missing: brew install ffmpeg\n", third);
    assert.equal(r.out, "", third);
  }
});

test("a missing optional tool returns 1 and the script goes on", (t) => {
  const r = run(t, 'if require_tool brotli "brew install brotli" optional; then echo has; else echo skipped; fi\necho went on');
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "skipped\nwent on\n");
  assert.equal(r.err, "");
});
