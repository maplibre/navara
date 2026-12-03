#!/usr/bin/env node
// Prints the "Ran at (commit, tree)" cell of a verification report
// (navara-verify SKILL.md, stage 6) for a checkout:
//
//   node scripts/ran-at.mjs [--dir <worktree>]
//
// `<HEAD short> clean` when the working tree, untracked files included and
// ignored files left out, holds what HEAD holds; else `<HEAD short> diff
// <id>`, with `<id>` the first 8 hex digits of the git tree object of that
// working tree. Two cells are equal exactly when the rows ran on the same
// code. A tree object, unlike the text of `git diff`, does not depend on the
// user's diff configuration (context lines, algorithm, order file, prefixes).
//
// The tree is built in a copy of the index (GIT_INDEX_FILE) and its objects
// written to a temporary object directory that reads the repository's own as
// an alternate, so neither the real index, which other agents on a shared
// checkout use, nor the object store is written.
//
// Exit 0 with the cell on stdout; exit 2 outside a git work tree, without
// a commit at HEAD, on a git failure or on a usage error.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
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

/** The "Ran at" cell of the work tree that holds `dir`. */
export function ranAt(dir) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir,
    encoding: "utf8",
  });
  if (top.status !== 0)
    throw new UsageError(`not inside a git work tree: ${dir}`);
  const root = top.stdout.trim();
  const head = spawnSync(
    "git",
    ["rev-parse", "--short", "--verify", "--quiet", "HEAD"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (head.status !== 0) throw new UsageError(`no commit at HEAD in ${root}`);
  const commit = head.stdout.trim();
  const headTree = git(root, ["rev-parse", "HEAD^{tree}"]);
  const [realIndex, objects] = git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
    "--git-path",
    "objects",
  ]).split("\n");

  const tmp = mkdtempSync(join(tmpdir(), "ran-at-"));
  try {
    const index = join(tmp, "index");
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, index);
      // Git trusts an entry's cached stat only when the file is older than
      // the index; a copy dated now would hide an edit made in the second
      // the real index was written. Dating it a second earlier keeps those
      // entries racy, so git compares their content.
      const mtime = (statSync(realIndex).mtimeMs - 1000) / 1000;
      utimesSync(index, mtime, mtime);
    }
    mkdirSync(join(tmp, "objects"));
    const env = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: join(tmp, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      GIT_OPTIONAL_LOCKS: "0",
    };
    git(root, ["add", "--all", "--", "."], env);
    const tree = git(root, ["write-tree"], env);
    return tree === headTree
      ? `${commit} clean`
      : `${commit} diff ${tree.slice(0, 8)}`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const USAGE = "usage: ran-at.mjs [--dir <worktree>]";

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: { dir: { type: "string", default: "." } },
    });
    if (positionals.length) throw new UsageError(USAGE);
    console.log(ranAt(values.dir));
  } catch (error) {
    console.error(
      error instanceof UsageError || error.code?.startsWith?.("ERR_PARSE_ARGS")
        ? error.message
        : error,
    );
    process.exit(2);
  }
}
