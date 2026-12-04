// @vitest-environment node
//
// Faults planted by hand in generate-screenshots.ts, each seen failing the
// test named after it:
//
// | # | Fault                                                  | Caught by                                    |
// | - | ------------------------------------------------------ | -------------------------------------------- |
// | 1 | `hasIndexCard` filter dropped (index.avif, dev.avif)   | lists only the pages an index card shows     |
// | 2 | gallery key keeps `examples/`, or its URL not `/demo/` | lists only the pages an index card shows     |
// | 3 | entry guard compares argv[1] as typed with the real path | runs when started through a symlink        |
// | 4 | a full run captures a page git ignores                 | leaves out the pages git ignores             |
import { execFileSync, spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath } from "url";

import { afterEach, describe, expect, it } from "vitest";

import { PAGES_DIR } from "./devPages";
import { listCapturedPages, listScreenshotPages } from "./generate-screenshots";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** A pages directory with a `main.ts` in each named page directory. */
const pagesDir = (names: string[]) => {
  const dir = mkdtempSync(path.join(tmpdir(), "screenshot-pages-"));
  dirs.push(dir);
  for (const name of names) {
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, "main.ts"), "");
  }
  return dir;
};

describe("listScreenshotPages", () => {
  it("lists only the pages an index card shows", () => {
    const dir = pagesDir([
      "index",
      "dev/index",
      "detail",
      "atmosphere",
      "debug/fit-bounds",
      "examples/getting-started/hello-world",
    ]);
    expect(listScreenshotPages(dir)).toEqual([
      { name: "atmosphere", url: "/atmosphere" },
      { name: "debug-fit-bounds", url: "/debug-fit-bounds" },
      {
        name: "getting-started/hello-world",
        url: "/demo/getting-started/hello-world",
      },
    ]);
  });
});

describe("listCapturedPages", () => {
  it("leaves out the pages git ignores", () => {
    const root = mkdtempSync(path.join(tmpdir(), "screenshot-repo-"));
    dirs.push(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(
      path.join(root, ".gitignore"),
      "web/**/example/pages/release-video\n",
    );
    for (const name of ["atmosphere", "release-video"]) {
      mkdirSync(path.join(root, PAGES_DIR, name), { recursive: true });
      writeFileSync(path.join(root, PAGES_DIR, name, "main.ts"), "");
    }
    expect(listCapturedPages(root)).toEqual([
      { name: "atmosphere", url: "/atmosphere" },
    ]);
  });
});

describe("generate-screenshots CLI", () => {
  it("runs when started through a symlink", () => {
    const scripts = path.dirname(fileURLToPath(import.meta.url));
    const dir = mkdtempSync(path.join(tmpdir(), "screenshot-link-"));
    dirs.push(dir);
    const link = path.join(dir, "scripts");
    symlinkSync(scripts, link);
    const result = spawnSync(
      path.join(scripts, "../node_modules/.bin/tsx"),
      [path.join(link, "generate-screenshots.ts"), "--help"],
      { encoding: "utf8" },
    );
    expect(result.stdout).toContain("Screenshot Generator");
    expect(result.status).toBe(0);
  });
});
