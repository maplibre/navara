// @vitest-environment node
//
// Faults planted by hand in check-screenshots.ts, pageNames.ts and
// devPages.ts, each seen failing the test named after it:
//
// | # | Fault                                                            | Caught by                                      |
// | - | ---------------------------------------------------------------- | ---------------------------------------------- |
// | 1 | every page counts as missing (`present.has` check dropped)       | passes when every card has its screenshot      |
// | 2 | a dev page's `meta.ts` reason accepted instead of a screenshot   | reports a dev page without a screenshot whatever its meta.ts says |
// | 3 | a dev page without a screenshot skipped (gallery pages only)     | reports each card without a screenshot ...     |
// | 4 | the finding's command names the page path, not its key           | reports each card without a screenshot ...     |
// | 5 | `hasIndexCard` filter dropped (index pages checked)              | passes when every card has its screenshot      |
// | 6 | `isDevIndexCard` keeps `dev/index`                               | passes when every card has its screenshot      |
// | 7 | gallery key keeps `examples/` (`toScreenshotKey` wrong)          | passes when every card has its screenshot      |
// | 8 | dev key not dash-joined (`toDashUrlName` skipped)                | passes when every card has its screenshot      |
// | 9 | git-ignored pages checked (`discoverPages` ignore filter dropped) | skips a page that git ignores                  |
// | 10| orphan loop dropped                                              | reports a screenshot no card shows             |
// | 11| an ignored page's screenshot passes when git does not ignore it  | reports the screenshot of a page git ignores   |
// | 18| an ignored page's ignored screenshot reported                    | skips a page that git ignores                  |
// | 12| a screenshot git ignores counted as present                      | counts only screenshots the checkout holds     |
// | 13| exit 0 with findings                                             | CLI exits 1 on a finding                       |
// | 14| zero pages pass (throw dropped)                                  | CLI exits 2 when it finds no page              |
// | 15| an unknown argument accepted                                     | CLI exits 2 on an unknown argument             |
// | 16| `--root` ignored (checks this checkout)                          | CLI exits 0 on a clean checkout                |
// | 17| entry guard compares argv[1] as typed with the module's real path | CLI runs when started through a symlink        |
import { execFileSync, spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath } from "url";

import { afterEach, describe, expect, it } from "vitest";

import { checkScreenshots } from "./check-screenshots";
import { PAGES_DIR, SCREENSHOTS_DIR } from "./devPages";

const PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A git repository with the given repo-relative files. `page:<dir>` adds a
 * page's `main.ts`, `shot:<key>` a screenshot.
 */
const fixture = (files: (string | [string, string])[]) => {
  const root = mkdtempSync(path.join(tmpdir(), "check-screenshots-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(
    path.join(root, ".gitignore"),
    "*.local\nweb/**/example/pages/release-video\n",
  );
  for (const entry of files) {
    const [name, content] = typeof entry === "string" ? [entry, ""] : entry;
    const file = name.startsWith("page:")
      ? `${PAGES_DIR}/${name.slice(5)}/main.ts`
      : name.startsWith("shot:")
        ? `${SCREENSHOTS_DIR}/${name.slice(5)}`
        : name;
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
};

const meta = (dir: string, extra = "") =>
  [
    `${PAGES_DIR}/${dir}/meta.ts`,
    `export default { covers: ["x"], lookFor: "x", params: {}, evidenceFor: []${extra} };`,
  ] as [string, string];

/** The files the findings name, in order. */
const files = async (root: string) =>
  (await checkScreenshots(root)).findings.map((f) => f.split(" ")[1]);

const shot = (key: string) => `${SCREENSHOTS_DIR}/${key}.avif:`;

describe("checkScreenshots", () => {
  it("passes when every card has its screenshot", async () => {
    const root = fixture([
      "page:examples/getting-started/hello-world",
      "shot:getting-started/hello-world.avif",
      "page:atmosphere",
      "shot:atmosphere.avif",
      "page:debug/fit-bounds",
      "shot:debug-fit-bounds.avif",
      // Index pages, the shared detail entry and a category without pages
      // show no card of their own.
      "page:index",
      "page:dev/index",
      "page:detail",
      `${PAGES_DIR}/debug/empty/.keep`,
    ]);
    expect(await checkScreenshots(root)).toEqual({
      pages: 3,
      screenshots: 3,
      findings: [],
    });
  });

  it("reports each card without a screenshot with the command that fixes it", async () => {
    const root = fixture([
      "page:examples/getting-started/hello-world",
      "page:debug/fit-bounds",
      // A screenshot under the other page's key does not count.
      "shot:examples/getting-started/hello-world.avif",
      "shot:debug/fit-bounds.avif",
    ]);
    const { findings } = await checkScreenshots(root);
    expect(findings.slice(0, 2)).toEqual([
      `check-screenshots ${shot("debug-fit-bounds")} page debug/fit-bounds has no screenshot; run \`pnpm navara_three screenshots debug-fit-bounds\` with the example dev server running`,
      `check-screenshots ${shot("getting-started/hello-world")} page examples/getting-started/hello-world has no screenshot; run \`pnpm navara_three screenshots getting-started/hello-world\` with the example dev server running`,
    ]);
  });

  it("reports a dev page without a screenshot whatever its meta.ts says", async () => {
    const root = fixture([
      "page:debug/bench",
      meta("debug/bench", `, noScreenshot: "prints timings only"`),
    ]);
    expect(await files(root)).toEqual([shot("debug-bench")]);
  });

  it("skips a page that git ignores, and its screenshot", async () => {
    const root = fixture([
      "page:camera",
      "shot:camera.avif",
      "page:release-video",
      "page:debug/try.local",
      "shot:debug-try.local.avif",
      [".git/info/exclude", `${SCREENSHOTS_DIR}/debug-try.local.avif\n`],
    ]);
    expect(await checkScreenshots(root)).toEqual({
      pages: 1,
      screenshots: 1,
      findings: [],
    });
  });

  it("reports the screenshot of a page git ignores", async () => {
    const root = fixture([
      "page:camera",
      "shot:camera.avif",
      "page:release-video",
      "shot:release-video.avif",
    ]);
    const { findings } = await checkScreenshots(root);
    expect(findings).toEqual([
      expect.stringMatching(
        /release-video\.avif: page release-video is ignored by git/,
      ),
    ]);
  });

  it("reports a screenshot no card shows", async () => {
    const root = fixture([
      "page:camera",
      "shot:camera.avif",
      "shot:camera.png",
      "shot:removed-page.avif",
      // An index page has no card, so a screenshot under its key is stale.
      "page:index",
      "shot:index.avif",
    ]);
    expect(await files(root)).toEqual([
      shot("camera").replace(".avif", ".png"),
      shot("index"),
      shot("removed-page"),
    ]);
  });

  it("counts only screenshots the checkout holds", async () => {
    const root = fixture([
      "page:camera",
      "shot:camera.avif",
      [".git/info/exclude", `${SCREENSHOTS_DIR}/camera.avif\n`],
    ]);
    expect(await files(root)).toEqual([shot("camera")]);
  });
});

describe("check-screenshots CLI", () => {
  const run = (...args: string[]) =>
    spawnSync(
      path.join(PACKAGE_DIR, "node_modules/.bin/tsx"),
      ["scripts/check-screenshots.ts", ...args],
      { cwd: PACKAGE_DIR, encoding: "utf8" },
    );

  it("exits 0 on a clean checkout", () => {
    const root = fixture(["page:camera", "shot:camera.avif"]);
    const result = run("--root", root);
    expect(result.stdout).toBe(
      "check-screenshots: 1 pages with an index card, 1 screenshots, 0 findings\n",
    );
    expect(result.status).toBe(0);
  });

  it("exits 1 on a finding", () => {
    const root = fixture(["page:camera"]);
    const result = run("--root", root);
    expect(result.stdout).toContain(`check-screenshots ${shot("camera")}`);
    expect(result.status).toBe(1);
  });

  it("exits 2 when it finds no page", () => {
    const root = fixture(["page:index", "shot:camera.avif"]);
    const result = run("--root", root);
    expect(result.stderr).toContain("no page with an index card");
    expect(result.status).toBe(2);
  });

  it("runs when started through a symlink", () => {
    const root = fixture(["page:camera", "shot:camera.avif"]);
    const link = path.join(root, "linked-scripts");
    symlinkSync(path.join(PACKAGE_DIR, "scripts"), link);
    const result = spawnSync(
      path.join(PACKAGE_DIR, "node_modules/.bin/tsx"),
      [path.join(link, "check-screenshots.ts"), "--root", root],
      { cwd: PACKAGE_DIR, encoding: "utf8" },
    );
    expect(result.stdout).toContain("0 findings");
    expect(result.status).toBe(0);
  });

  it("exits 2 on an unknown argument", () => {
    for (const args of [["--all"], ["--root"]]) {
      const result = run(...args);
      expect(result.stderr).toContain("usage: pnpm check:screenshots");
      expect(result.status).toBe(2);
    }
  });
});
