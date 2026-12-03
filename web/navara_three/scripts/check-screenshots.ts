/**
 * Fails for each page an index page shows as a card (the gallery index, the
 * dev index at /dev) whose screenshot is missing, and for each file in the
 * screenshot directory that no such page shows.
 *
 *   pnpm check:screenshots               check this checkout
 *   pnpm check:screenshots --root <dir>  check the checkout at <dir>
 *
 * Exits 0 when clean, 1 on a finding, 2 on a usage or tool error or when it
 * finds no page.
 */
import { execFileSync } from "child_process";
import { existsSync, realpathSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { hasIndexCard, toScreenshotKey } from "../example/pageNames";
import { getExamplePages } from "../example-pages";

import {
  PAGES_DIR,
  REPO_ROOT,
  SCREENSHOTS_DIR,
  discoverPages,
} from "./devPages";

const CHECK = "check-screenshots";

export type ScreenshotReport = {
  /** Pages with an index card that git does not ignore. */
  pages: number;
  /** Screenshot files in the checkout. */
  screenshots: number;
  findings: string[];
};

/**
 * Files under the screenshot directory that the checkout holds: tracked or
 * untracked but not ignored, and present on disk.
 */
const listScreenshots = (repoRoot: string): string[] =>
  execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      SCREENSHOTS_DIR,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 1 << 24,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
    .split("\n")
    .filter((file) => file && existsSync(path.join(repoRoot, file)));

export const checkScreenshots = async (
  repoRoot = REPO_ROOT,
): Promise<ScreenshotReport> => {
  const pages = discoverPages(repoRoot).filter(({ name }) =>
    hasIndexCard(name),
  );
  if (pages.length === 0) {
    throw new Error(`no page with an index card under ${PAGES_DIR}`);
  }
  const screenshots = listScreenshots(repoRoot);
  const present = new Set(screenshots);
  const findings: string[] = [];

  for (const { name } of pages) {
    const file = `${SCREENSHOTS_DIR}/${toScreenshotKey(name)}.avif`;
    if (present.has(file)) continue;
    findings.push(
      `${CHECK} ${file}: page ${name} has no screenshot; run \`pnpm navara_three screenshots ${toScreenshotKey(name)}\` with the example dev server running`,
    );
  }

  const fileOf = (name: string) =>
    `${SCREENSHOTS_DIR}/${toScreenshotKey(name)}.avif`;
  const shown = new Set(pages.map(({ name }) => fileOf(name)));
  // A page git ignores exists only in this checkout; a screenshot of it that
  // git does not ignore would be committed without its page.
  const localPages = new Map(
    getExamplePages(path.join(repoRoot, PAGES_DIR))
      .filter(({ name }) => hasIndexCard(name) && !shown.has(fileOf(name)))
      .map(({ name }) => [fileOf(name), name]),
  );
  for (const file of screenshots) {
    if (shown.has(file)) continue;
    const local = localPages.get(file);
    if (local) {
      findings.push(
        `${CHECK} ${file}: page ${local} is ignored by git, so this screenshot would be committed without its page; delete it, or ignore it as the page is`,
      );
      continue;
    }
    findings.push(
      `${CHECK} ${file}: no index card shows this file; delete it, or rename it after its page (\`pnpm navara_three screenshots --help\`)`,
    );
  }

  return { pages: pages.length, screenshots: screenshots.length, findings };
};

const USAGE = "usage: pnpm check:screenshots [--root <dir>]";

const parseArgs = (args: string[]): { root: string } | "help" => {
  let root = REPO_ROOT;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--root" && i + 1 < args.length) {
      root = path.resolve(args[++i]);
      continue;
    }
    throw new Error(`unknown argument ${arg}`);
  }
  return { root };
};

const main = async () => {
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${CHECK}: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (options === "help") {
    console.log(USAGE);
    return 0;
  }
  let report: ScreenshotReport;
  try {
    report = await checkScreenshots(options.root);
  } catch (error) {
    console.error(`${CHECK}: ${(error as Error).message}`);
    return 2;
  }
  for (const finding of report.findings) console.log(finding);
  console.log(
    `${CHECK}: ${report.pages} pages with an index card, ${report.screenshots} screenshots, ${report.findings.length} findings`,
  );
  return report.findings.length > 0 ? 1 : 0;
};

// argv[1] is the path as typed (through a symlink, or /tmp on macOS), the
// module URL the resolved one.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main();
}
