// Parses and renders every Mermaid diagram of an explainer page, and
// screenshots one section of it.
//
//   node render-check.mjs <page.html> [--section <css selector>] [--out <png>]
//
// Prints one line per diagram: its index and "ok" or the parse error. Exits
// with 1 when a diagram fails to parse, 2 on a usage or tool error: an
// unknown option, a page without a `pre.mermaid`, or a `--section` that
// matches nothing.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

import { chromePaths, requireTool } from "../../../scripts/tools.mjs";

const USAGE =
  "usage: render-check.mjs <page.html> [--section <selector>] [--out <png>]";

let values;
let positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      section: { type: "string" },
      out: { type: "string", default: "render-check.png" },
    },
  }));
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exit(2);
}
if (positionals.length !== 1) {
  console.error(USAGE);
  process.exit(2);
}
const [file] = positionals;
const { section, out } = values;

/** Renders the page and returns the exit code. */
async function check() {
  const html = readFileSync(file, "utf8");
  const require = createRequire(
    new URL("../../../web/navara_three/package.json", import.meta.url),
  );
  const { chromium } = require("playwright");
  // The installed Chrome, as Playwright's bundled browsers are often missing;
  // Playwright's own Chromium when Chrome is not there or fails to launch.
  const chrome = requireTool("chrome", {
    install:
      "install Google Chrome; without it, Playwright's Chromium (pnpm -C web/navara_three exec playwright install chromium)",
    optional: true,
    paths: chromePaths(),
  });
  const browser = chrome
    ? await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch())
    : await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1000, height: 900 },
    });
    await page.setContent(`<!doctype html><meta charset="utf-8">${html}`);
    await page.addScriptTag({
      url: "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js",
    });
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
      return { lines, failed, count: diagrams.length };
    });
    if (results.count === 0) {
      console.error(`${file} has no pre.mermaid diagram.`);
      return 2;
    }
    console.log(results.lines.join("\n"));

    const target = section ? await page.$(section) : undefined;
    if (section && !target) {
      console.error(`No element matches ${section}.`);
      return 2;
    }
    await (target ?? page).screenshot({ path: out, fullPage: !target });
    console.log(`screenshot: ${out}`);
    return results.failed ? 1 : 0;
  } finally {
    await browser.close();
  }
}

check().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(2);
  },
);
