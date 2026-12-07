#!/usr/bin/env node
// Freezes a change for its reviewer (navara-code-review, "When"): commits the
// working tree, untracked files included and ignored files left out, to a
// commit on no branch, adds a detached worktree on it, and prints the range
// the reviewer reads. Stage 4 and fixes can then edit the checkout while the
// reviewer reads code that does not move.
//
//   node scripts/review-snapshot.mjs [--dir <checkout>] --base <ref>
//     [--prev <snapshot>] [--exclude <path>]...
//
// --base     the branch the change will merge into, fetched first
//            (`upstream/main`); the change's base is its merge base with HEAD
// --prev     the previous round's snapshot: the range becomes the fixes made
//            since it, unless the base moved (a rebase, a merge of the
//            target branch), when the whole change is reviewed again
// --exclude  a changed path, relative to the top of the checkout, that is
//            not part of the change, as plain text (not git status's quoted
//            form) and matched literally; the snapshot keeps HEAD's
//            version of it (repeatable). A fix round keeps the previous
//            snapshot's excludes, recorded in its message.
//
// Prints, one per line:
//   worktree <path>     the frozen checkout, under the system temp directory
//   base <hash>         the merge base of --base and HEAD
//   head <hash>         the snapshot
//   scope fixes|whole   what the round reviews
//   target <a>..<b>     the range to name as the code-review target: a tree
//                       diff (`git diff <a> <b>`), not a commit range
//   change <a>..<b>     the whole change, for context
//   path <path>         each path the target range changes
//
// The snapshot is built in a copy of the index, so the real index, which
// other agents on a shared checkout use, is not written. It is dated as
// HEAD, so running the script again on the same tree gives the same
// snapshot and worktree.
//
// Exit 0; exit 2 on a usage error, a git failure, an --exclude that matches
// no changed path, a worktree path that holds anything but a clean checkout of the
// snapshot, or a target range that changes no path (nothing to review).
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

class UsageError extends Error {}

/** Runs git in `cwd` and returns its trimmed stdout; throws on a non-zero exit. */
function git(cwd, args, env = process.env) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new UsageError(
      `git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

function commit(root, ref, what) {
  const r = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { cwd: root, encoding: "utf8" },
  );
  if (r.status !== 0) throw new UsageError(`${what} is not a commit: ${ref}`);
  return r.stdout.trim();
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "review-snapshot",
  GIT_AUTHOR_EMAIL: "review-snapshot@invalid",
  GIT_COMMITTER_NAME: "review-snapshot",
  GIT_COMMITTER_EMAIL: "review-snapshot@invalid",
};

/** The paths a snapshot's message records as excluded. */
function excludedBy(root, snap) {
  const line = git(root, ["log", "-1", "--format=%B", snap])
    .split("\n")
    .find((l) => l.startsWith("excludes "));
  return line ? JSON.parse(line.slice("excludes ".length)) : [];
}

/** A pathspec that matches `path` alone, whatever characters it holds. */
const literal = (path) => `:(literal)${path}`;

/**
 * The snapshot commit of the work tree at `root`, parented on HEAD, with
 * `excludes` (checked to match a path) and `carried` (from the previous
 * snapshot, unchecked) at HEAD's version.
 */
function snapshot(root, excludes, carried) {
  const realIndex = git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]);
  const tmp = mkdtempSync(join(tmpdir(), "review-snapshot-"));
  try {
    const index = join(tmp, "index");
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, index);
      // A copy dated now would let git trust the stat of an entry edited in
      // the second the real index was written; a second earlier keeps it
      // racy, so git compares its content.
      const mtime = (statSync(realIndex).mtimeMs - 1000) / 1000;
      utimesSync(index, mtime, mtime);
    }
    // Dated as HEAD, so the same tree on the same HEAD is the same snapshot.
    const date = `@${git(root, ["log", "-1", "--format=%ct", "HEAD"])} +0000`;
    const env = {
      ...process.env,
      ...IDENTITY,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_INDEX_FILE: index,
      GIT_OPTIONAL_LOCKS: "0",
    };
    git(root, ["add", "--all", "--", "."], env);
    // `git reset` ignores a path that matches nothing, such as one copied
    // quoted from `git status`; a deleted file still differs from HEAD.
    for (const path of excludes) {
      const changed = git(
        root,
        ["diff", "--cached", "--name-only", "-z", "HEAD", "--", literal(path)],
        env,
      );
      if (!changed)
        throw new UsageError(
          `--exclude matches no changed path: ${path}${/^"|\\[0-7]{3}|\\["\\tn]| -> /.test(path) ? " (pass the plain path, not git status's quoted or renamed form)" : ""}`,
        );
    }
    const all = [...new Set([...excludes, ...carried])].sort();
    if (all.length)
      git(root, ["reset", "-q", "HEAD", "--", ...all.map(literal)], env);
    const tree = git(root, ["write-tree"], env);
    // The excludes go in the message, so the next round keeps them.
    // JSON on one line: a path may hold a newline.
    const message = [
      "review-snapshot",
      ...(all.length ? [`excludes ${JSON.stringify(all)}`] : []),
    ];
    return git(
      root,
      ["commit-tree", tree, "-p", "HEAD", "-m", message.join("\n\n")],
      env,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Creates the snapshot and its worktree; returns what the CLI prints. */
export function reviewSnapshot({ dir = ".", base, prev, excludes = [] }) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir,
    encoding: "utf8",
  });
  if (top.status !== 0)
    throw new UsageError(`not inside a git work tree: ${dir}`);
  const root = top.stdout.trim();
  commit(root, "HEAD", "HEAD");
  const baseRef = commit(root, base, "--base");
  const mergeBase = git(root, ["merge-base", baseRef, "HEAD"]);
  const prevHash =
    prev === undefined ? undefined : commit(root, prev, "--prev");

  const head = snapshot(
    root,
    excludes,
    prevHash ? excludedBy(root, prevHash) : [],
  );
  // The base moved when the previous snapshot's merge base differs: the
  // tree diff between the snapshots would then hold the target branch's
  // commits as if they were fixes.
  const scope =
    prevHash && git(root, ["merge-base", baseRef, prevHash]) === mergeBase
      ? "fixes"
      : "whole";
  const from = scope === "fixes" ? prevHash : mergeBase;
  const paths = git(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    from,
    head,
  ])
    .split("\0")
    .filter(Boolean);
  if (!paths.length)
    throw new UsageError(`nothing to review: ${from}..${head} changes no path`);

  const worktree = join(realpathSync(tmpdir()), `navara-review-${head}`);
  if (existsSync(worktree)) {
    // Reused only as the clean checkout of this snapshot: an earlier
    // reviewer may have written into it.
    const at = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
    });
    const status = spawnSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all", "--ignored"],
      { cwd: worktree, encoding: "utf8" },
    );
    if (at.stdout.trim() !== head || status.stdout !== "")
      throw new UsageError(
        `${worktree} is not a clean checkout of ${head}: remove it with "git worktree remove --force ${worktree}", or "rm -rf ${worktree}" when git does not list it, and run again`,
      );
  } else {
    // --force: the path may still be registered after its directory was
    // deleted.
    git(root, [
      "worktree",
      "add",
      "--quiet",
      "--force",
      "--detach",
      worktree,
      head,
    ]);
  }
  return { worktree, base: mergeBase, head, scope, from, paths };
}

const USAGE =
  "usage: review-snapshot.mjs [--dir <checkout>] --base <ref> [--prev <snapshot>] [--exclude <path>]...";

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        dir: { type: "string", default: "." },
        base: { type: "string" },
        prev: { type: "string" },
        exclude: { type: "string", multiple: true, default: [] },
      },
    });
    if (positionals.length || !values.base) throw new UsageError(USAGE);
    const r = reviewSnapshot({
      dir: values.dir,
      base: values.base,
      prev: values.prev,
      excludes: values.exclude,
    });
    console.log(
      [
        `worktree ${r.worktree}`,
        `base ${r.base}`,
        `head ${r.head}`,
        `scope ${r.scope}`,
        `target ${r.from}..${r.head}`,
        `change ${r.base}..${r.head}`,
        ...r.paths.map((p) => `path ${p}`),
      ].join("\n"),
    );
  } catch (error) {
    console.error(
      error instanceof UsageError || error.code?.startsWith?.("ERR_PARSE_ARGS")
        ? `review-snapshot: ${error.message}`
        : error,
    );
    process.exit(2);
  }
}
