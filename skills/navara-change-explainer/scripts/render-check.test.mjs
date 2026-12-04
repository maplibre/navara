// node --test skills/navara-change-explainer/scripts/render-check.test.mjs
//
// The argument handling only: every case exits before a browser starts.
//
// Faults planted by hand in render-check.mjs, each caught by the case named:
//   unknown option ignored          -> "exits 2 on an unknown option"
//   page count not checked          -> "exits 2 without a page or with two"
//   an exception exits 1            -> "exits 2 when the page cannot be read"
// Not tested here, as they need Chromium: a page without a `pre.mermaid` and
// a `--section` that matches nothing exit 2, a parse error exits 1. Check
// them by running the script on such pages.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./render-check.mjs", import.meta.url));
const run = (...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

describe("render-check arguments", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "render-check-")), "none.html");

  it("exits 2 on an unknown option", () => {
    const result = run(missing, "--selector=#states");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown option '--selector'/);
  });

  it("exits 2 without a page or with two", () => {
    for (const result of [run(), run(missing, missing)]) {
      assert.equal(result.status, 2);
      assert.match(result.stderr, /^usage:/);
    }
  });

  it("exits 2 when the page cannot be read", () => {
    const result = run(missing, "--section", "#states");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /ENOENT/);
  });
});
