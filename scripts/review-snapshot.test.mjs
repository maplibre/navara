// node --test scripts/review-snapshot.test.mjs
//
// Faults planted by hand in a copy of review-snapshot.mjs, each caught by the
// case named:
//   untracked files left out (`add --update`)
//                                 -> "snapshots tracked, staged and untracked ..."
//   real index written (no GIT_INDEX_FILE)
//                                 -> "snapshots tracked, staged and untracked ..."
//   ignored files added (`add --force`)
//                                 -> "snapshots tracked, staged and untracked ..."
//   --exclude dropped             -> "keeps HEAD's version of an excluded ..."
//   an --exclude that matches nothing accepted
//                                 -> "exits with 2 on an --exclude that matches ..."
//   --exclude passed as a pathspec (globs), or the quoted-form or escape hint dropped
//                                 -> "matches an --exclude literally and hints ..."
//   excludes recorded one per line (a newline in a path splits it)
//                                 -> "keeps an excluded path holding a newline ..."
//   an --exclude checked against the index (a deletion refused)
//                                 -> "leaves out an excluded deletion"
//   the previous snapshot's excludes not carried
//                                 -> "keeps the previous snapshot's excludes ..."
//   paths printed C-quoted (no -z) -> "prints a non-ASCII path as it is named"
//   excluded paths removed (`rm --cached`) instead of reset
//                                 -> "keeps HEAD's version of an excluded ..."
//   temporary index dated now (racy entries trusted by their stat)
//                                 -> "sees a same-size edit whose stat matches ..."
//   base taken as the --base tip instead of the merge base
//                                 -> "takes the merge base with --base ..."
//   snapshot not parented on HEAD (a root commit)
//                                 -> "snapshots tracked, staged and untracked ..."
//                                    and 4 others
//   --prev ignored (always the whole change)
//                                 -> "reviews only the fixes since --prev" and 2 others
//   base-moved check left out (always "fixes" with --prev)
//                                 -> "reviews the whole change again after a rebase"
//                                    and "... after a merge of the target branch"
//   renames reported as one path  -> "reviews only the fixes since --prev"
//   an empty range accepted       -> "exits with 2 when the range changes no path"
//   worktree added again for the same snapshot (git fails)
//                                 -> "reuses the worktree of an identical snapshot"
//   an existing worktree path reused unchecked, or ignored files left in it,
//   or the advised commands naming another path
//                                 -> "refuses a worktree path that holds anything ..."
//   a registered but deleted worktree path not added again (no --force)
//                                 -> "adds the worktree again after its directory ..."
//   snapshot dated now (a new commit and worktree per run)
//                                 -> "reuses the worktree of an identical snapshot"
//   snapshot needs a configured identity
//                                 -> "needs no identity and never signs"
//   the snapshot signed (`commit-tree -S`)
//                                 -> "needs no identity and never signs"
//   run in --dir instead of the top level
//                                 -> "works from a subdirectory"
//   --prev or --base not checked to be commits
//                                 -> "exits with 2 on a bad ref"
//   exit 0 outside a work tree    -> "exits with 2 outside a git work tree"
//   positional accepted, --base optional
//                                 -> "exits with 2 on a usage error"
//   main-module guard on argv[1] without its real path
//                                 -> "runs when started through a symbolic link"
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./review-snapshot.mjs", import.meta.url));
const OLD = new Date("2020-01-01T00:00:00Z");
const ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...ID, ...args],
    { cwd, encoding: "utf8" },
  ).trim();

/**
 * A repository on `main` with one commit of `a.txt` and `b.txt`, a
 * `.gitignore` for `*.log`, and a `feat` branch checked out. Files are dated
 * before the index, as in a checkout edited long ago. Returns the repository
 * and the temporary directory the script's worktrees go to.
 */
function repo() {
  const top = realpathSync(
    mkdtempSync(join(tmpdir(), "review-snapshot-test-")),
  );
  const dir = join(top, "repo");
  const tmp = join(top, "tmp");
  mkdirSync(dir);
  mkdirSync(tmp);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "maintenance.auto", "false");
  git(dir, "config", "gc.auto", "0");
  for (const [f, c] of [
    ["a.txt", "one\n"],
    ["b.txt", "bee\n"],
    [".gitignore", "*.log\n"],
  ]) {
    writeFileSync(join(dir, f), c);
    utimesSync(join(dir, f), OLD, OLD);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "switch", "-q", "-c", "feat");
  return { dir, tmp };
}

const run = (r, ...args) =>
  spawnSync(process.execPath, [SCRIPT, "--dir", r.dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: r.tmp },
  });

/** The printed lines as {worktree, base, head, scope, target, change, paths}, asserting exit 0. */
function snap(r, ...args) {
  const result = run(r, ...args);
  assert.equal(result.status, 0, result.stderr);
  const out = { paths: [] };
  for (const line of result.stdout.trim().split("\n")) {
    const [key, ...rest] = line.split(" ");
    if (key === "path") out.paths.push(rest.join(" "));
    else out[key] = rest.join(" ");
  }
  return out;
}

/** The two commands the "not a clean checkout" error advises. */
const advice = (stderr) => [...stderr.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

const show = (r, rev, path) => git(r.dir, "show", `${rev}:${path}`);
const files = (r, rev) =>
  git(r.dir, "ls-tree", "-r", "--name-only", rev).split("\n");

describe("review-snapshot", () => {
  it("snapshots tracked, staged and untracked files without writing the index or the tree", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    writeFileSync(join(r.dir, "b.txt"), "staged\n");
    git(r.dir, "add", "b.txt");
    writeFileSync(join(r.dir, "new.txt"), "x\n");
    writeFileSync(join(r.dir, "debug.log"), "noise\n");
    const index = readFileSync(join(r.dir, ".git", "index"));
    const status = git(r.dir, "status", "--porcelain");

    const s = snap(r, "--base", "main");
    assert.equal(show(r, s.head, "a.txt"), "two");
    assert.equal(show(r, s.head, "b.txt"), "staged");
    assert.equal(show(r, s.head, "new.txt"), "x");
    assert.ok(!files(r, s.head).includes("debug.log"));
    assert.deepEqual(readFileSync(join(r.dir, ".git", "index")), index);
    assert.equal(git(r.dir, "status", "--porcelain"), status);
    assert.equal(
      git(r.dir, "rev-parse", `${s.head}^`),
      git(r.dir, "rev-parse", "HEAD"),
    );
    assert.equal(s.scope, "whole");
    assert.deepEqual(s.paths, ["a.txt", "b.txt", "new.txt"]);
    // The worktree holds the snapshot, outside the checkout.
    assert.equal(s.worktree, join(r.tmp, `navara-review-${s.head}`));
    assert.equal(git(s.worktree, "rev-parse", "HEAD"), s.head);
    assert.equal(readFileSync(join(s.worktree, "new.txt"), "utf8"), "x\n");
  });

  it("keeps HEAD's version of an excluded tracked file and drops an excluded untracked directory", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    writeFileSync(join(r.dir, "b.txt"), "someone else's edit\n");
    mkdirSync(join(r.dir, "scratch"));
    writeFileSync(join(r.dir, "scratch", "x.txt"), "x\n");
    const s = snap(
      r,
      "--base",
      "main",
      "--exclude",
      "b.txt",
      "--exclude",
      "scratch",
    );
    assert.equal(show(r, s.head, "b.txt"), "bee");
    assert.ok(!files(r, s.head).some((f) => f.startsWith("scratch/")));
    assert.deepEqual(s.paths, ["a.txt"]);
  });

  it("exits with 2 on an --exclude that matches no changed path", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const result = run(r, "--base", "main", "--exclude", '"docs/\\343\\203\\241.md"');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--exclude matches no changed path/);
    // An unchanged file is not a path to leave out either.
    assert.equal(run(r, "--base", "main", "--exclude", "b.txt").status, 2);
  });

  it("matches an --exclude literally and hints at git status's quoted form", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    writeFileSync(join(r.dir, "a1.txt"), "part of the change\n");
    for (const f of ["notes for me.txt", "メモ.md", "a[1].txt"]) writeFileSync(join(r.dir, f), "x\n");
    const s = snap(r, "--base", "main", "--exclude", "notes for me.txt", "--exclude", "メモ.md", "--exclude", "a[1].txt");
    assert.deepEqual(s.paths, ["a.txt", "a1.txt"]);
    for (const printed of ['"notes for me.txt"', "\\343\\203\\241\\343\\203\\242.md", 'q\\"x.txt']) {
      const result = run(r, "--base", "main", "--exclude", printed);
      assert.equal(result.status, 2, printed);
      assert.match(result.stderr, /pass the plain path/, printed);
    }
  });

  it("keeps an excluded path holding a newline across rounds", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    writeFileSync(join(r.dir, "a\nb.txt"), "someone else's\n");
    const first = snap(r, "--base", "main", "--exclude", "a\nb.txt");
    writeFileSync(join(r.dir, "a.txt"), "three\n");
    const second = snap(r, "--base", "main", "--prev", first.head);
    assert.deepEqual(second.paths, ["a.txt"]);
    assert.ok(!files(r, second.head).includes("a\nb.txt"));
  });

  it("leaves out an excluded deletion", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    rmSync(join(r.dir, "b.txt"));
    const s = snap(r, "--base", "main", "--exclude", "b.txt");
    assert.equal(show(r, s.head, "b.txt"), "bee");
    assert.deepEqual(s.paths, ["a.txt"]);
  });

  it("keeps the previous snapshot's excludes in a fix round", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    writeFileSync(join(r.dir, "b.txt"), "someone else's edit\n");
    const first = snap(r, "--base", "main", "--exclude", "b.txt");
    writeFileSync(join(r.dir, "a.txt"), "three\n");
    const second = snap(r, "--base", "main", "--prev", first.head);
    assert.equal(show(r, second.head, "b.txt"), "bee");
    assert.deepEqual(second.paths, ["a.txt"]);
  });

  it("prints a non-ASCII path as it is named", () => {
    const r = repo();
    writeFileSync(join(r.dir, "メモ.md"), "x\n");
    assert.deepEqual(snap(r, "--base", "main").paths, ["メモ.md"]);
  });

  it("sees a same-size edit whose stat matches the index entry", () => {
    const r = repo();
    git(r.dir, "config", "core.trustctime", "false");
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    utimesSync(join(r.dir, "a.txt"), OLD, OLD);
    // The index written in the same second as the edit: git must read the file.
    utimesSync(join(r.dir, ".git", "index"), OLD, OLD);
    const s = snap(r, "--base", "main");
    assert.equal(show(r, s.head, "a.txt"), "two");
  });

  it("takes the merge base with --base, so the branch's commits are in the change", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "committed\n");
    git(r.dir, "commit", "-qam", "feat work");
    const forkPoint = git(r.dir, "rev-parse", "main");
    // main moves on after the branch left it.
    git(r.dir, "switch", "-q", "main");
    writeFileSync(join(r.dir, "c.txt"), "upstream\n");
    git(r.dir, "add", "c.txt");
    git(r.dir, "commit", "-qm", "upstream work");
    git(r.dir, "switch", "-q", "feat");
    writeFileSync(join(r.dir, "b.txt"), "uncommitted\n");

    const s = snap(r, "--base", "main");
    assert.equal(s.base, forkPoint);
    assert.equal(s.target, `${forkPoint}..${s.head}`);
    assert.equal(s.change, s.target);
    assert.deepEqual(s.paths, ["a.txt", "b.txt"]);
  });

  it("reviews only the fixes since --prev", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    writeFileSync(join(r.dir, "b.txt"), "bee two\n");
    const first = snap(r, "--base", "main");
    // The fix: rename b.txt and edit nothing else.
    git(r.dir, "mv", "-f", "b.txt", "c.txt");
    const second = snap(r, "--base", "main", "--prev", first.head);
    assert.equal(second.scope, "fixes");
    assert.equal(second.target, `${first.head}..${second.head}`);
    assert.equal(second.change, `${second.base}..${second.head}`);
    assert.deepEqual(second.paths, ["b.txt", "c.txt"]);
  });

  it("reviews the whole change again after a rebase onto a moved base", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "feat\n");
    git(r.dir, "commit", "-qam", "feat work");
    const first = snap(r, "--base", "main");
    git(r.dir, "switch", "-q", "main");
    writeFileSync(join(r.dir, "c.txt"), "upstream\n");
    git(r.dir, "add", "c.txt");
    git(r.dir, "commit", "-qm", "upstream work");
    git(r.dir, "switch", "-q", "feat");
    git(r.dir, "rebase", "-q", "main");
    const second = snap(r, "--base", "main", "--prev", first.head);
    assert.equal(second.scope, "whole");
    assert.equal(
      second.target,
      `${git(r.dir, "rev-parse", "main")}..${second.head}`,
    );
    assert.deepEqual(second.paths, ["a.txt"]);
  });

  it("reviews the whole change again after a merge of the target branch", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "feat\n");
    git(r.dir, "commit", "-qam", "feat work");
    const first = snap(r, "--base", "main");
    git(r.dir, "switch", "-q", "main");
    writeFileSync(join(r.dir, "c.txt"), "upstream\n");
    git(r.dir, "add", "c.txt");
    git(r.dir, "commit", "-qm", "upstream work");
    git(r.dir, "switch", "-q", "feat");
    git(r.dir, "merge", "-q", "--no-edit", "main");
    const second = snap(r, "--base", "main", "--prev", first.head);
    assert.equal(second.scope, "whole");
    assert.deepEqual(second.paths, ["a.txt"]);
  });

  it("exits with 2 when the range changes no path", () => {
    const r = repo();
    const clean = run(r, "--base", "main");
    assert.equal(clean.status, 2);
    assert.match(clean.stderr, /nothing to review/);
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const first = snap(r, "--base", "main");
    const again = run(r, "--base", "main", "--prev", first.head);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /nothing to review/);
  });

  it("reuses the worktree of an identical snapshot", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const first = snap(r, "--base", "main");
    // Into the next second: a snapshot dated now would differ.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    const second = snap(r, "--base", "main");
    assert.equal(second.head, first.head);
    assert.equal(second.worktree, first.worktree);
  });

  it("refuses a worktree path that holds anything but the clean snapshot", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const first = snap(r, "--base", "main");
    writeFileSync(join(first.worktree, "notes.txt"), "left by a reviewer\n");
    const result = run(r, "--base", "main");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /is not a clean checkout/);
    // An ignored file left behind counts too.
    rmSync(join(first.worktree, "notes.txt"));
    writeFileSync(join(first.worktree, "build.log"), "left by a reviewer\n");
    const ignored = run(r, "--base", "main");
    assert.equal(ignored.status, 2);
    // The advice works as printed: its first command, run in the checkout.
    const [listed, unlisted] = advice(ignored.stderr);
    execFileSync("sh", ["-c", listed], { cwd: r.dir });
    assert.equal(run(r, "--base", "main").status, 0);
    // A directory git no longer lists takes the second command.
    const away = join(r.tmp, "away");
    renameSync(first.worktree, away);
    git(r.dir, "worktree", "prune");
    renameSync(away, first.worktree);
    const stale = run(r, "--base", "main");
    assert.equal(stale.status, 2);
    assert.equal(advice(stale.stderr)[1], unlisted);
    execFileSync("sh", ["-c", unlisted], { cwd: r.dir });
    assert.equal(run(r, "--base", "main").status, 0);
  });

  it("adds the worktree again after its directory was deleted", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const first = snap(r, "--base", "main");
    rmSync(first.worktree, { recursive: true, force: true });
    const second = snap(r, "--base", "main");
    assert.equal(git(second.worktree, "rev-parse", "HEAD"), first.head);
  });

  it("needs no identity and never signs", () => {
    const r = repo();
    git(r.dir, "config", "commit.gpgsign", "true");
    git(r.dir, "config", "gpg.program", "false");
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const empty = join(r.tmp, "empty-config");
    writeFileSync(empty, "");
    const result = spawnSync(
      process.execPath,
      [SCRIPT, "--dir", r.dir, "--base", "main"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TMPDIR: r.tmp,
          GIT_CONFIG_GLOBAL: empty,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "",
          GIT_AUTHOR_EMAIL: "",
          GIT_COMMITTER_NAME: "",
          GIT_COMMITTER_EMAIL: "",
          EMAIL: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it("works from a subdirectory", () => {
    const r = repo();
    mkdirSync(join(r.dir, "sub"));
    writeFileSync(join(r.dir, "sub", "s.txt"), "s\n");
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const s = snap({ ...r, dir: join(r.dir, "sub") }, "--base", "main");
    assert.deepEqual(s.paths, ["a.txt", "sub/s.txt"]);
  });

  it("exits with 2 on a bad ref", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    for (const args of [
      ["--base", "nope"],
      ["--base", "main", "--prev", "nope"],
    ]) {
      const result = run(r, ...args);
      assert.equal(result.status, 2, args.join(" "));
      assert.match(result.stderr, /is not a commit/);
    }
  });

  it("exits with 2 outside a git work tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-snapshot-none-"));
    const result = run({ dir, tmp: dir }, "--base", "main");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not inside a git work tree/);
  });

  it("exits with 2 on a usage error", () => {
    const r = repo();
    for (const args of [
      [],
      ["--base", "main", "extra"],
      ["--base", "main", "--frobnicate"],
    ]) {
      const result = run(r, ...args);
      assert.equal(result.status, 2, args.join(" "));
      assert.match(result.stderr, /usage|Unknown option/);
    }
  });

  it("runs when started through a symbolic link", () => {
    const r = repo();
    writeFileSync(join(r.dir, "a.txt"), "two\n");
    const link = join(r.tmp, "link.mjs");
    symlinkSync(SCRIPT, link);
    const result = spawnSync(
      process.execPath,
      [link, "--dir", r.dir, "--base", "main"],
      {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: r.tmp },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^worktree /);
  });
});
