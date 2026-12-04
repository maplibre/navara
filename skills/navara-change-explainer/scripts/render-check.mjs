// Parses and renders every Mermaid diagram of an explainer page, and
// screenshots one section of it.
//
//   node render-check.mjs <page.html> [--section <css selector>] [--out <png>]
//
// Prints one line per diagram: its index and "ok" or the parse error. Exits
// with 1 when a diagram fails to parse, 2 on a usage or tool error: an
// unknown option, a page without a `pre.mermaid`, or a `--section` that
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

/** Renders the page and returns the exit code. */
async function check(file, section, out) {
  const html = readFileSync(file, "utf8");
  const require = createRequire(
    new URL("../../../web/navara_three/package.json", import.meta.url),
  );
  const { chromium } = require("playwright");
  const chrome = requireTool("chrome", {
    install:
      "install Google Chrome; without it, Playwright's Chromium (pnpm -C web/navara_three exec playwright install chromium)",
    optional: true,
    paths: chromePaths(),
  });
  const browser = await launchBrowser(chromium, chrome);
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
