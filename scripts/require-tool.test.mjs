// node --test scripts/require-tool.test.mjs
//
// Sources require-tool.sh in bash, beside a copy of tools.mjs and a
// tools.json, with a PATH that holds only node and the tools a case gives it.
//
// Faults planted by hand in require-tool.sh, one at a time, 9, all caught by
// the test named:
//   a missing required tool returning instead of exiting, or exiting 1 ->
//   "a missing required tool exits 2 with tools.json's hint ..." (2);
//   a missing optional tool exiting, or returning 0 -> "a missing optional
//   tool returns 1 ..." (2);
//   any third word making the tool optional (no --flag mapping) -> "a
//   missing required tool exits 2 ..."; a present tool returning 1 -> "a
//   present tool returns 0"; tools.mjs's output not silenced -> "a present
//   tool returns 0"; the path of tools.mjs taken from the caller's directory
//   instead of the helper's -> every test (the caller runs elsewhere); a
//   name tools.json lacks taken as missing (status 1 read as optional) -> "a
//   name tools.json does not hold exits 2, even when optional".
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASH = spawnSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
const TOOLS = JSON.stringify({
  cargo: {},
  system: {
    ffmpeg: { install: "brew install ffmpeg", for: "video" },
    brotli: { install: "brew install brotli", for: "sizes" },
  },
});

/** Runs `script` in bash, from another directory, after sourcing the helper of a checkout with `tools` alone on PATH. */
function run(t, script, tools = []) {
  const root = mkdtempSync(join(tmpdir(), "require-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(HERE, "require-tool.sh"), join(root, "scripts/require-tool.sh"));
  copyFileSync(join(HERE, "tools.mjs"), join(root, "scripts/tools.mjs"));
  writeFileSync(join(root, "tools.json"), TOOLS);
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(process.execPath, join(root, "bin/node"));
  for (const name of tools) {
    writeFileSync(join(root, "bin", name), "#!/bin/sh\n");
    chmodSync(join(root, "bin", name), 0o755);
  }
  const r = spawnSync(BASH, ["-c", `. "${join(root, "scripts/require-tool.sh")}" || exit 2\n${script}`], {
    cwd: join(root, "elsewhere"),
    encoding: "utf8",
    env: { PATH: join(root, "bin") },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("a present tool returns 0, required or optional, and prints nothing", (t) => {
  const r = run(t, "require_tool ffmpeg && echo required\nrequire_tool ffmpeg optional && echo optional", ["ffmpeg"]);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "required\noptional\n");
  assert.equal(r.err, "");
});

test("a missing required tool exits 2 with tools.json's hint; a third word other than optional exits 2", (t) => {
  const r = run(t, "require_tool ffmpeg\necho went on");
  assert.equal(r.status, 2);
  assert.equal(r.err, "ffmpeg is missing: brew install ffmpeg\n");
  assert.equal(r.out, "");
  for (const third of ["yes", "Optional"]) {
    const other = run(t, `require_tool ffmpeg ${third}\necho went on`, ["ffmpeg"]);
    assert.equal(other.status, 2, third);
    assert.equal(other.out, "", third);
  }
});

test("a missing optional tool returns 1 and the script goes on", (t) => {
  const r = run(t, "if require_tool brotli optional; then echo has; else echo skipped; fi\necho went on");
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "skipped\nwent on\n");
  assert.equal(r.err, "");
});

test("a name tools.json does not hold exits 2, even when optional", (t) => {
  const r = run(t, "require_tool gzip optional\necho went on", ["gzip"]);
  assert.equal(r.status, 2);
  assert.equal(r.out, "");
  assert.match(r.err, /gzip is not a "system" tool of tools\.json/);
});
