// node --test skills/navara-change-explainer/scripts/code-snippets.test.mjs
//
// Fills pages in a throwaway git repository, whose one commit gives `rev` and
// `mark` a diff to read.
//
// Faults planted by hand in code-snippets.mjs, each caught by the case named:
//   rows sliced one line off           -> "fills a marker with the numbered
//     (`slice(start, end)`)               lines of its range"
//   HTML in the code not escaped       -> "escapes the code"
//   common indent kept                 -> "drops the indent the lines share"
//   `rev` ignored                      -> "reads the file at `rev`"
//   `mark` ignored                     -> "marks the lines added since `mark`"
//   `open` ignored                     -> "unfolds with `open`"
//   old snippet not replaced           -> "fills again in place, and fills a
//     (marker regex without the block)   marker added next to a filled one"
//   no check of the range              -> "fails on a range the file does not
//                                         have, and leaves the page as it was"
//   every token left plain             -> "colors the tokens of a known
//                                         language, not of an unknown one"
//   `sha=` not compared                -> "keeps a snippet whose lines changed
//                                         since it was filled, and fails"
//   `sha=` not written on a first fill -> "records a hash of the lines on the
//                                         first fill"
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./code-snippets.mjs", import.meta.url));

const V1 = [
  "export function walk(z: number) {",
  "  if (z > 0) {",
  '    return "<div>";',
  "  }",
  "  return null;",
  "}",
].join("\n");
// Line 4 is added after the commit.
const V2 = [
  "export function walk(z: number) {",
  "  if (z > 0) {",
  '    return "<div>";',
  "    // added",
  "  }",
  "  return null;",
  "}",
].join("\n");

/** A repository holding walk.ts (V1 committed, V2 in the working tree) and notes.txt. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "code-snippets-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  // The user's global signing (such as through 1Password) would stop the commit.
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "walk.ts"), V1);
  writeFileSync(join(dir, "notes.txt"), "one\ntwo\n");
  git("add", ".");
  git("commit", "-q", "-m", "v1");
  writeFileSync(join(dir, "walk.ts"), V2);
  return dir;
}

/** Fills `page` in a fresh repository; returns the result and the page after. */
function fill(page, dir = repo()) {
  const file = join(dir, "page.html");
  writeFileSync(file, page);
  const result = spawnSync(process.execPath, [SCRIPT, file], {
    cwd: dir,
    encoding: "utf8",
  });
  return { result, page: readFileSync(file, "utf8"), dir, file };
}

/** The rows of the first snippet as [number, text, added]. */
function rows(page) {
  const pre = page.match(/<pre class="code">([\s\S]*?)<\/pre>/)[1];
  return [...pre.matchAll(/<span class="(row(?: add)?)"><span class="ln">(\d+)<\/span>([\s\S]*?)<\/span>(?=<span class="row|$)/g)].map(
    ([, cls, n, html]) => [
      Number(n),
      html
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&"),
      cls === "row add",
    ],
  );
}

describe("code-snippets", () => {
  it("fills a marker with the numbered lines of its range", () => {
    const { result, page } = fill('<!-- code: walk.ts:2-3 "the branch" -->');
    assert.equal(result.status, 0, result.stderr);
    assert.match(page, /<summary><span class="what">the branch<\/span> <code>walk\.ts:2-3<\/code><\/summary>/);
    assert.deepEqual(
      rows(page).map(([n, text]) => [n, text]),
      [
        [2, "if (z > 0) {"],
        [3, '  return "<div>";'],
      ],
    );
  });

  it("escapes the code", () => {
    const { page } = fill("<!-- code: walk.ts:3 -->");
    assert.match(page, /&lt;div&gt;/);
    assert.doesNotMatch(page, /<div>/);
  });

  it("drops the indent the lines share", () => {
    const { page } = fill("<!-- code: walk.ts:3-5 -->");
    assert.deepEqual(
      rows(page).map(([, text]) => text),
      ['  return "<div>";', "  // added", "}"],
    );
  });

  it("reads the file at `rev`", () => {
    const { page } = fill("<!-- code: walk.ts:4 rev=HEAD -->");
    assert.deepEqual(rows(page)[0].slice(0, 2), [4, "}"]);
    assert.match(page, /<span class="rev">@ HEAD<\/span>/);
  });

  it("marks the lines added since `mark`", () => {
    const { page } = fill("<!-- code: walk.ts:3-5 mark=HEAD -->");
    assert.deepEqual(
      rows(page).map(([n, , added]) => [n, added]),
      [
        [3, false],
        [4, true],
        [5, false],
      ],
    );
  });

  it("unfolds with `open`", () => {
    assert.match(fill("<!-- code: walk.ts:1 open -->").page, /<details class="src" open>/);
    assert.match(fill("<!-- code: walk.ts:1 -->").page, /<details class="src">/);
  });

  it("fills again in place, and fills a marker added next to a filled one", () => {
    const first = fill("<p>a</p><!-- code: walk.ts:1-2 --><p>b</p>");
    const again = fill(first.page, first.dir);
    assert.equal(again.page, first.page);
    const added = fill(
      first.page.replace("<p>b</p>", "<!-- code: notes.txt:1 --><p>b</p>"),
      first.dir,
    );
    assert.equal(added.page.match(/<details /g).length, 2);
    assert.equal(added.page.match(/<!-- \/code -->/g).length, 2);
    assert.match(added.page, /^<p>a<\/p><!-- code: walk\.ts:1-2 sha=[0-9a-f]{8} -->/);
    assert.match(added.page, /<p>b<\/p>$/);
  });

  it("fails on a range the file does not have, and leaves the page as it was", () => {
    const page = "<!-- code: walk.ts:1 --><!-- code: walk.ts:6-9 -->";
    const { result, page: after } = fill(page);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /walk\.ts has no lines 6-9/);
    assert.equal(after, page);
  });

  it("colors the tokens of a known language, not of an unknown one", () => {
    assert.match(fill("<!-- code: walk.ts:1 -->").page, /<span style="color:#[0-9A-F]{6};--shiki-dark:#[0-9A-F]{6}">export<\/span>/);
    assert.doesNotMatch(fill("<!-- code: notes.txt:1-2 -->").page, /style=/);
  });
  it("records a hash of the lines on the first fill", () => {
    const { page } = fill('<!-- code: walk.ts:1 open "the head" -->');
    assert.match(page, /^<!-- code: walk\.ts:1 open sha=[0-9a-f]{8} "the head" -->/);
  });

  it("keeps a snippet whose lines changed since it was filled, and fails", () => {
    const first = fill("<!-- code: walk.ts:5-6 -->");
    // A line added above the range moves other lines into it.
    writeFileSync(join(first.dir, "walk.ts"), `// header\n${V2}`);
    const again = fill(first.page + "<!-- code: notes.txt:1 -->", first.dir);
    assert.equal(again.result.status, 1);
    assert.match(again.result.stderr, /walk\.ts:5-6: its lines changed since sha=/);
    assert.ok(again.page.startsWith(first.page), "the changed snippet is kept");
    assert.match(again.page, /notes\.txt:1 sha=[0-9a-f]{8} -->/, "the others still fill");
    const taken = fill(again.page.replace(/ sha=[0-9a-f]{8}/, ""), first.dir);
    assert.equal(taken.result.status, 0, taken.result.stderr);
    assert.deepEqual(
      rows(taken.page).map(([n, text]) => [n, text]),
      [
        [5, "  // added"],
        [6, "}"],
      ],
    );
  });
});
