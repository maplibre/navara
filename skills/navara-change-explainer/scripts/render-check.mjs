// Parses and renders every Mermaid diagram of an explainer page, checks every
// figure that draws on a canvas, and screenshots one section of the page.
//
//   node render-check.mjs <page.html> [--section <css selector>] [--out <png>]
//
// Prints one line per diagram: its index and "ok" or the parse error; one
// line per `figure.mech` canvas: "ok", "blank" when every pixel has the same
// color, "has no control" when its figure has no range input or button
// (a picture the reader cannot drive belongs in an img or a diagram), or
// "does not respond to <control>" when setting a range input of
// its figure to its minimum and to its maximum, or clicking a button of its
// figure (other than one marked `data-reset`), draws the same pixels; and
// "page error: <message>" per uncaught error or `console.error` of the page. Exits with 1 on any
// of those failures, 2 on a usage or tool error: an unknown option, a page
// with neither a `pre.mermaid` nor a `figure.mech`, or a `--section` that
// matches nothing.
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { chromePaths, requireTool } from "../../../scripts/tools.mjs";

const USAGE =
  "usage: render-check.mjs <page.html> [--section <selector>] [--out <png>]";

/**
 * The browser for the check: the installed Chrome when `chrome` (its path,
 * or null) names one, as Playwright's bundled browsers are often missing;
 * Playwright's own Chromium when there is none or it fails to launch.
 */
export async function launchBrowser(chromium, chrome) {
  if (!chrome) return chromium.launch();
  return chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
}

/**
 * The line for one figure's canvas: `blank` when it draws nothing, `has no
 * control` when its figure has no range input or button to drive it, else
 * the first control whose minimum and maximum draw the same pixels, else
 * `ok`.
 */
export function figureVerdict({ blank, controls }) {
  if (blank) return "blank";
  if (controls.length === 0) return "has no control";
  const still = controls.find((c) => c.atMin === c.atMax);
  return still ? `does not respond to ${still.label}` : "ok";
}

/**
 * Reads every `figure.mech` canvas in the page: whether all its pixels are
 * one color, and its pixels with each range input of its figure at the
 * minimum and at the maximum. Runs in the page.
 */
async function readFigures() {
  const frames = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const pixels = (canvas) => {
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext("2d");
    ctx.drawImage(canvas, 0, 0);
    return ctx.getImageData(0, 0, copy.width, copy.height).data;
  };
  const isBlank = (data) => {
    for (let i = 4; i < data.length; i += 4) {
      for (let k = 0; k < 4; k++) if (data[i + k] !== data[k]) return false;
    }
    return true;
  };
  const key = (data) => {
    let h = 2166136261;
    for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i], 16777619);
    return String(h >>> 0);
  };
  const set = async (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await frames();
  };
  await frames();
  const results = [];
  for (const canvas of document.querySelectorAll("figure.mech canvas")) {
    const figure = canvas.closest("figure.mech");
    const controls = [];
    for (const input of figure.querySelectorAll('input[type="range"]')) {
      const label = input.getAttribute("aria-label") || input.name || input.id || "a range input";
      const was = input.value;
      await set(input, input.min || "0");
      const atMin = key(pixels(canvas));
      await set(input, input.max || "100");
      const atMax = key(pixels(canvas));
      await set(input, was);
      controls.push({ label, atMin, atMax });
    }
    for (const button of figure.querySelectorAll("button:not([data-reset])")) {
      const label = button.getAttribute("aria-label") || button.textContent.trim() || "a button";
      const atMin = key(pixels(canvas));
      button.click();
      await frames();
      controls.push({ label, atMin, atMax: key(pixels(canvas)) });
    }
    results.push({ blank: isBlank(pixels(canvas)), controls });
  }
  return results;
}

/** Renders the page and returns the exit code. */
async function check(file, section, out) {
  const html = readFileSync(file, "utf8");
  const require = createRequire(
    new URL("../../../web/navara_three/package.json", import.meta.url),
  );
  const { chromium } = require("playwright");
  const chrome = requireTool("chrome", { optional: true, paths: chromePaths() });
  const browser = await launchBrowser(chromium, chrome);
  try {
    const page = await browser.newPage({
      viewport: { width: 1000, height: 900 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.setContent(`<!doctype html><meta charset="utf-8">${html}`);
    const counts = await page.evaluate(() => ({
      diagrams: document.querySelectorAll("pre.mermaid").length,
      figures: document.querySelectorAll("figure.mech canvas").length,
    }));
    if (counts.diagrams === 0 && counts.figures === 0) {
      console.error(
        `${file} has neither a pre.mermaid diagram nor a figure.mech canvas.`,
      );
      return 2;
    }
    let failed = false;
    if (counts.diagrams > 0) {
      await page.addScriptTag({
        url: "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js",
      });
      failed = await checkDiagrams(page);
    }
    for (const [index, figure] of (await page.evaluate(readFigures)).entries()) {
      const verdict = figureVerdict(figure);
      if (verdict !== "ok") failed = true;
      console.log(`canvas ${index}: ${verdict}`);
    }
    for (const message of errors) {
      failed = true;
      console.log(`page error: ${message}`);
    }

    const target = section ? await page.$(section) : undefined;
    if (section && !target) {
      console.error(`No element matches ${section}.`);
      return 2;
    }
    await (target ?? page).screenshot({ path: out, fullPage: !target });
    console.log(`screenshot: ${out}`);
    return failed ? 1 : 0;
  } finally {
    await browser.close();
  }
}

/** Parses and renders the diagrams; prints a line each; true when one fails. */
async function checkDiagrams(page) {
  const results = await page.evaluate(async () => {
    mermaid.initialize({ startOnLoad: false });
    const lines = [];
    let failed = false;
    const diagrams = [...document.querySelectorAll("pre.mermaid")];
    for (const [index, element] of diagrams.entries()) {
      try {
        await mermaid.parse(element.textContent);
        lines.push(`${index}: ok`);
      } catch (error) {
        failed = true;
        lines.push(`${index}: ERROR ${error.message}`);
      }
    }
    await mermaid.run({ querySelector: "pre.mermaid", suppressErrors: true });
    return { lines, failed };
  });
  console.log(results.lines.join("\n"));
  return results.failed;
}

/** Runs the command line; returns the exit code. */
async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        section: { type: "string" },
        out: { type: "string", default: "render-check.png" },
      },
    });
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    console.error(USAGE);
    return 2;
  }
  return check(positionals[0], values.section, values.out);
}

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
const startedAsScript = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (startedAsScript)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error);
      process.exit(2);
    },
  );
