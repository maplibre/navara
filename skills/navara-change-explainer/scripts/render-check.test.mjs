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
//   a blank canvas passes           -> "names a canvas that draws nothing",
//     (blank check removed)              "exits 1 on a canvas that draws nothing"
//   a control's effect not checked  -> "names a control that does not change its
//     (equal min/max accepted)          canvas", "exits 1 on a control that does
//                                       not change its canvas"
//   a figure without a control      -> "names a figure without a control"
//     passes (check removed)
//   page errors ignored             -> "exits 1 on a script error"
//   console errors ignored          -> "exits 1 on a console error"
//   buttons not clicked             -> "exits 1 on a button that does not change
//                                       its canvas"
//   data-reset buttons clicked too  -> "leaves out a button marked data-reset"
//   a page with figures but no      -> "passes a page whose only figure is a
//     diagram exits 2                   canvas that responds"
//   a page with neither exits 0     -> "exits 2 on a page with neither a diagram
//                                       nor a figure"
// The browser cases run only when Chrome or Playwright's Chromium launches,
// and say so when skipped. Not tested here: a Mermaid parse error exits 1 and
// a `--section` that matches nothing exits 2, as the diagrams load Mermaid
// from the network. Check them by running the script on such pages.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { figureVerdict, launchBrowser } from "./render-check.mjs";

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

describe("figureVerdict", () => {
  it("passes a canvas that draws and responds to every control", () => {
    assert.equal(
      figureVerdict({ blank: false, controls: [{ label: "t", atMin: "a", atMax: "b" }] }),
      "ok",
    );
  });

  it("names a figure without a control", () => {
    assert.equal(figureVerdict({ blank: false, controls: [] }), "has no control");
  });

  it("names a canvas that draws nothing", () => {
    assert.equal(figureVerdict({ blank: true, controls: [] }), "blank");
  });

  it("names a control that does not change its canvas", () => {
    assert.equal(
      figureVerdict({
        blank: false,
        controls: [
          { label: "time", atMin: "a", atMax: "b" },
          { label: "step", atMin: "c", atMax: "c" },
        ],
      }),
      "does not respond to step",
    );
  });
});

const FIGURE = (draw, extra = "") => `<figure class="mech">
<canvas width="80" height="40"></canvas>
<input type="range" aria-label="time" min="0" max="10" value="5">
<figcaption>a figure</figcaption></figure>
<script>
const canvas = document.querySelector("canvas");
const input = document.querySelector("input");
const ctx = canvas.getContext("2d");
function draw() { ${draw} }
input.addEventListener("input", draw);
draw();
${extra}
</script>`;

const PAGES = {
  ok: FIGURE("ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 80, 40); ctx.fillStyle = '#000'; ctx.fillRect(Number(input.value) * 7, 0, 8, 40);"),
  blank: FIGURE(""),
  still: FIGURE("ctx.fillStyle = '#000'; ctx.fillRect(10, 10, 8, 8);"),
  error: FIGURE("ctx.fillStyle = '#000'; ctx.fillRect(Number(input.value) * 7, 0, 8, 40);", "undefinedFunction();"),
  none: "<p>No diagram and no figure.</p>",
  consoleError: FIGURE("ctx.fillStyle = '#000'; ctx.fillRect(Number(input.value) * 7, 0, 8, 40);", "console.error('the data did not load');"),
  stepButton: FIGURE(
    "ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 80, 40); ctx.fillStyle = '#000'; ctx.fillRect(Number(input.value) * 7, 0, 8, 40);",
    "const b = document.createElement('button'); b.textContent = 'next'; b.onclick = () => {}; document.querySelector('figure').append(b);",
  ),
  resetButton: FIGURE(
    "ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 80, 40); ctx.fillStyle = '#000'; ctx.fillRect(Number(input.value) * 7, 0, 8, 40);",
    "const b = document.createElement('button'); b.textContent = 'reset'; b.dataset.reset = ''; b.onclick = () => {}; document.querySelector('figure').append(b);",
  ),
};

const browserLaunches = spawnSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    `import { createRequire } from "node:module";
const { chromium } = createRequire(${JSON.stringify(fileURLToPath(new URL("../../../web/navara_three/package.json", import.meta.url)))})("playwright");
const b = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
await b.close();`,
  ],
  { encoding: "utf8" },
).status === 0;

describe("render-check's figures", { skip: browserLaunches ? false : "no Chrome or Chromium launches here" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "render-check-"));
  const page = (name) => {
    const file = join(dir, `${name}.html`);
    writeFileSync(file, PAGES[name]);
    return run(file, "--out", join(dir, `${name}.png`));
  };

  it("passes a page whose only figure is a canvas that responds", () => {
    const result = page("ok");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^canvas 0: ok$/m);
  });

  it("exits 1 on a canvas that draws nothing", () => {
    const result = page("blank");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^canvas 0: blank$/m);
  });

  it("exits 1 on a control that does not change its canvas", () => {
    const result = page("still");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^canvas 0: does not respond to time$/m);
  });

  it("exits 1 on a script error", () => {
    const result = page("error");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^page error: .*undefinedFunction/m);
  });

  it("exits 1 on a console error", () => {
    const result = page("consoleError");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^page error: the data did not load$/m);
  });

  it("exits 1 on a button that does not change its canvas", () => {
    const result = page("stepButton");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^canvas 0: does not respond to next$/m);
  });

  it("leaves out a button marked data-reset", () => {
    const result = page("resetButton");
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it("exits 2 on a page with neither a diagram nor a figure", () => {
    const result = page("none");
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /neither a pre\.mermaid diagram nor a figure\.mech/);
  });
});
