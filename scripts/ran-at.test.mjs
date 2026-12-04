// node --test scripts/ran-at.test.mjs
//
// Faults planted by hand in a copy of ran-at.mjs, each caught by the case named:
//   untracked files left out (`add --update`)
//                                 -> "includes untracked files without writing ..."
//   real index written (no GIT_INDEX_FILE)
//                                 -> "includes untracked files without writing ..."
//   object store written (no GIT_OBJECT_DIRECTORY)
//                                 -> "includes untracked files without writing ..."
//   no alternate object directory
//                                 -> "prints a diff id for a changed file ..." and 5
//                                    others (write-tree finds no blob of an
//                                    unchanged file and exits 2)
//   git run in --dir instead of the top level
//                                 -> "gives the same cell from a subdirectory"
//   "clean" taken from the real index instead of the tree
//                                 -> "prints clean when a staged change is undone ..."
//   temporary index dated now (racy entries trusted by their stat)
//                                 -> "sees a same-size edit whose stat matches ..."
//   id cut to 7 digits            -> "prints a diff id for a changed file ..."
//   exit 0 outside a work tree    -> "exits with 2 outside a git work tree"
//   HEAD read before checking it exists
//                                 -> "exits with 2 without a commit"
//   positional accepted           -> "exits with 2 on an unknown option or a positional"
//   main-module guard on argv[1] without its real path
//                                 -> "runs when started through a symbolic link ..."
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./ran-at.mjs", import.meta.url));

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const OLD = new Date("2020-01-01T00:00:00Z");

/**
 * A repository with one commit of `a.txt` and a `.gitignore` that ignores
 * `*.log`. The files are dated before the index, so git trusts their cached
 * stat and reads none of them again, as in a checkout edited long ago.
 */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "ran-at-test-"));
  git(dir, "init", "-q");
  // No automatic maintenance: a commit would start it in the background, and
  // its objects/maintenance.lock comes and goes while a test compares the
  // object store before and after ran-at.
  git(dir, "config", "maintenance.auto", "false");
  git(dir, "config", "gc.auto", "0");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, ".gitignore"), "*.log\n");
  utimesSync(join(dir, "a.txt"), OLD, OLD);
  utimesSync(join(dir, ".gitignore"), OLD, OLD);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const run = (...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

/** The cell for `dir`, asserting exit 0. */
function cell(dir) {
  const result = run("--dir", dir);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const DIFF = /^[0-9a-f]{7,} diff [0-9a-f]{8}$/;

describe("ran-at", () => {
  it("prints clean for a tree equal to HEAD, ignored files included", () => {
    const dir = repo();
    writeFileSync(join(dir, "debug.log"), "noise\n");
    assert.equal(
      cell(dir),
      `${git(dir, "rev-parse", "--short", "HEAD")} clean`,
    );
  });

  it("prints a diff id for a changed file that changes with the content", () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "two\n");
    const first = cell(dir);
    assert.match(first, DIFF);
    assert.ok(first.startsWith(`${git(dir, "rev-parse", "--short", "HEAD")} `));
    writeFileSync(join(dir, "a.txt"), "three\n");
    assert.notEqual(cell(dir), first);
    writeFileSync(join(dir, "a.txt"), "two\n");
    assert.equal(cell(dir), first);
    rmSync(join(dir, "a.txt"));
    assert.match(cell(dir), DIFF);
    assert.notEqual(cell(dir), first);
  });

  it("includes untracked files without writing the real index or object store", () => {
    const dir = repo();
    writeFileSync(join(dir, "new.txt"), "x\n");
    const index = readFileSync(join(dir, ".git", "index"));
    const objects = readdirSync(join(dir, ".git", "objects"), {
      recursive: true,
    }).sort();
    const first = cell(dir);
    assert.match(first, DIFF);
    assert.deepEqual(readFileSync(join(dir, ".git", "index")), index);
    assert.deepEqual(
      readdirSync(join(dir, ".git", "objects"), { recursive: true }).sort(),
      objects,
    );
    assert.equal(git(dir, "status", "--porcelain"), "?? new.txt");
    writeFileSync(join(dir, "new.txt"), "y\n");
    assert.notEqual(cell(dir), first);
  });

  it("sees a same-size edit whose stat matches the index entry", () => {
    const dir = repo();
    git(dir, "config", "core.trustctime", "false");
    writeFileSync(join(dir, "a.txt"), "two\n");
    utimesSync(join(dir, "a.txt"), OLD, OLD);
    // The index written in the same second as the edit: git must read the file.
    utimesSync(join(dir, ".git", "index"), OLD, OLD);
    assert.match(cell(dir), DIFF);
    // Also after the temporary index is written for an untracked file.
    writeFileSync(join(dir, "new.txt"), "x\n");
    const edited = cell(dir);
    writeFileSync(join(dir, "a.txt"), "one\n");
    utimesSync(join(dir, "a.txt"), OLD, OLD);
    utimesSync(join(dir, ".git", "index"), OLD, OLD);
    assert.notEqual(cell(dir), edited);
  });

  it("prints clean when a staged change is undone in the tree", () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "two\n");
    git(dir, "add", "a.txt");
    writeFileSync(join(dir, "a.txt"), "one\n");
    assert.match(cell(dir), / clean$/);
  });

  it("tells two binary contents apart", () => {
    const dir = repo();
    writeFileSync(join(dir, "b.bin"), Buffer.from([0, 1, 2, 3]));
    const first = cell(dir);
    writeFileSync(join(dir, "b.bin"), Buffer.from([0, 1, 2, 4]));
    assert.notEqual(cell(dir), first);
  });

  it("gives the same cell from a subdirectory", () => {
    const dir = repo();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "c.txt"), "c\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "sub");
    writeFileSync(join(dir, "top.txt"), "untracked at the top\n");
    assert.equal(cell(join(dir, "sub")), cell(dir));
  });

  it("ignores the user's diff configuration", () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "two\n");
    const id = () => cell(dir).split(" ").at(-1);
    const first = id();
    for (const [key, value] of [
      ["diff.noprefix", "true"],
      ["diff.context", "0"],
      ["color.ui", "always"],
      ["diff.renames", "copies"],
      ["diff.algorithm", "patience"],
      ["core.abbrev", "12"],
    ]) {
      git(dir, "config", key, value);
    }
    assert.equal(id(), first);
  });

  it("reads a linked worktree's own HEAD and index", () => {
    const dir = repo();
    const tree = join(mkdtempSync(join(tmpdir(), "ran-at-wt-")), "wt");
    git(dir, "worktree", "add", "-q", "-b", "side", tree);
    writeFileSync(join(tree, "only-here.txt"), "w\n");
    assert.match(cell(tree), DIFF);
    assert.match(cell(dir), / clean$/);
  });

  it("exits with 2 outside a git work tree", () => {
    const result = run("--dir", mkdtempSync(join(tmpdir(), "ran-at-none-")));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not inside a git work tree/);
  });

  it("exits with 2 without a commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "ran-at-empty-"));
    git(dir, "init", "-q");
    const result = run("--dir", dir);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no commit at HEAD/);
  });

  it("exits with 2 on an unknown option or a positional", () => {
    assert.equal(run("--bogus").status, 2);
    assert.equal(run("extra").status, 2);
  });

  it("runs when started through a symbolic link to its directory", () => {
    const link = join(mkdtempSync(join(tmpdir(), "ran-at-link-")), "scripts");
    symlinkSync(dirname(SCRIPT), link);
    const result = spawnSync(process.execPath, [join(link, "ran-at.mjs"), "--bogus"], { encoding: "utf8" });
    rmSync(dirname(link), { recursive: true, force: true });
    assert.equal(result.status, 2, result.stdout + result.stderr);
  });
});
