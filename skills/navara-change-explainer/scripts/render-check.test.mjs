// node --test skills/navara-change-explainer/scripts/render-check.test.mjs
//
// The argument handling, and which browser it launches (launchBrowser with a
// stub chromium).
//
// Faults planted by hand in render-check.mjs, each caught by the case named:
//   unknown option ignored          -> "exits 2 on an unknown option"
//   page count not checked          -> "exits 2 without a page or with two"
//   an exception exits 1            -> "exits 2 when the page cannot be read"
//   no fallback when Chrome fails   -> "falls back to Playwright's Chromium
//     (`chromium.launch({ channel:      when the installed Chrome fails to launch"
//     "chrome" })` alone)
//   Chrome not tried when found     -> "launches the installed Chrome when it
//                                      is there"
//   Chrome tried when none is found -> "launches Playwright's Chromium when no
//                                      Chrome is installed"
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

import { launchBrowser } from "./render-check.mjs";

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

/** A chromium whose launches are recorded; the chrome channel's fails when asked. */
const stubChromium = ({ chromeFails = false } = {}) => {
  const launches = [];
  return {
    launches,
    chromium: {
      launch: async (options = {}) => {
        launches.push(options.channel ?? "bundled");
        if (options.channel && chromeFails) throw new Error("chrome failed to launch");
        return { launched: options.channel ?? "bundled" };
      },
    },
  };
};

describe("render-check's browser", () => {
  it("launches the installed Chrome when it is there", async () => {
    const s = stubChromium();
    assert.deepEqual(await launchBrowser(s.chromium, "/opt/google/chrome/chrome"), { launched: "chrome" });
    assert.deepEqual(s.launches, ["chrome"]);
  });

  it("falls back to Playwright's Chromium when the installed Chrome fails to launch", async () => {
    const s = stubChromium({ chromeFails: true });
    assert.deepEqual(await launchBrowser(s.chromium, "/opt/google/chrome/chrome"), { launched: "bundled" });
    assert.deepEqual(s.launches, ["chrome", "bundled"]);
  });

  it("launches Playwright's Chromium when no Chrome is installed", async () => {
    const s = stubChromium();
    assert.deepEqual(await launchBrowser(s.chromium, null), { launched: "bundled" });
    assert.deepEqual(s.launches, ["bundled"]);
  });
});
