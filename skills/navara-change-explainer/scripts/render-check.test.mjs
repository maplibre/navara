// node --test skills/navara-change-explainer/scripts/render-check.test.mjs
//
// The argument handling, and which browser it launches: a copy of the script
// runs against a fake playwright, with the installed Chrome found where
// Playwright's chrome channel looks (skipped on a machine without one).
//
// Faults planted by hand in render-check.mjs, each caught by the case named:
//   unknown option ignored          -> "exits 2 on an unknown option"
//   page count not checked          -> "exits 2 without a page or with two"
//   an exception exits 1            -> "exits 2 when the page cannot be read"
//   no fallback when Chrome fails   -> "falls back to Playwright's Chromium
//                                      when the installed Chrome fails to launch"
//   Chrome not tried when found     -> "launches the installed Chrome when it
//                                      is there"
// Not tested here, as they need Chromium: a page without a `pre.mermaid` and
// a `--section` that matches nothing exit 2, a parse error exits 1. Check
// them by running the script on such pages.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { chromePaths } from "../../../scripts/tools.mjs";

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

// A playwright whose chromium logs each launch and fails the chrome channel's
// when FAKE_CHROME_FAILS is set; its page reports one diagram that parses.
const FAKE_PLAYWRIGHT = `const fs = require("node:fs");
const page = {
  setContent: async () => {},
  addScriptTag: async () => {},
  evaluate: async () => ({ lines: ["0: ok"], failed: false, count: 1 }),
  $: async () => null,
  screenshot: async () => {},
};
exports.chromium = {
  launch: async (options = {}) => {
    fs.appendFileSync(process.env.FAKE_LOG, (options.channel ?? "bundled") + "\\n");
    if (options.channel && process.env.FAKE_CHROME_FAILS) throw new Error("chrome failed to launch");
    return { newPage: async () => page, close: async () => {} };
  },
};
`;
const hasChrome = chromePaths().some((p) => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

describe("render-check's browser", { skip: hasChrome ? false : "no installed Chrome where Playwright's chrome channel looks" }, () => {
  /** Runs a copy of the script against the fake playwright; returns its exit code and the launches. */
  const launch = (env = {}) => {
    const root = mkdtempSync(join(tmpdir(), "render-check-"));
    try {
      const at = (p) => join(root, p);
      mkdirSync(at("skills/x/scripts"), { recursive: true });
      mkdirSync(at("scripts"));
      mkdirSync(at("web/navara_three/node_modules/playwright"), { recursive: true });
      copyFileSync(SCRIPT, at("skills/x/scripts/render-check.mjs"));
      copyFileSync(fileURLToPath(new URL("../../../scripts/tools.mjs", import.meta.url)), at("scripts/tools.mjs"));
      writeFileSync(at("web/navara_three/package.json"), "{}\n");
      writeFileSync(at("web/navara_three/node_modules/playwright/package.json"), '{ "name": "playwright", "main": "index.js" }\n');
      writeFileSync(at("web/navara_three/node_modules/playwright/index.js"), FAKE_PLAYWRIGHT);
      writeFileSync(at("page.html"), '<pre class="mermaid">flowchart LR\nA --> B</pre>\n');
      const r = spawnSync(process.execPath, [at("skills/x/scripts/render-check.mjs"), at("page.html"), "--out", at("x.png")], {
        encoding: "utf8",
        env: { ...process.env, FAKE_LOG: at("launches"), ...env },
      });
      return { status: r.status, err: r.stderr, launches: readFileSync(at("launches"), "utf8").trim().split("\n") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("launches the installed Chrome when it is there", () => {
    const r = launch();
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.launches, ["chrome"]);
  });

  it("falls back to Playwright's Chromium when the installed Chrome fails to launch", () => {
    const r = launch({ FAKE_CHROME_FAILS: "1" });
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.launches, ["chrome", "bundled"]);
  });
});
