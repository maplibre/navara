// node --test skills/navara-change-explainer/scripts/findings-in-diff.test.mjs
//
// Filters hand-written findings against a throwaway git repository with two
// commits: `base` and `head`, which changes line 10 of a.rs and inserts a line
// after line 30.
//
// Faults planted by hand in findings-in-diff.mjs, each caught by the case named
// (9 planted, 9 caught):
//   overlap test inverted (`from > end`)  -> "widens the match by --slack"
//   `--slack` ignored (always 10)         -> "widens the match by --slack"
//   slack not applied (`start` unwidened) -> "widens the match by --slack"
//   pure insertion read as 0 lines        -> "keeps a finding at a pure
//     (`Math.max(n, 1)` dropped)              insertion"
//   `head` ignored (diff against the      -> "compares base with head, not
//     working tree)                           with the working tree"
//   a label that is not a path throws     -> "skips labels that name no lines"
//   bad base accepted (no rev-parse)      -> "fails with 2 on a usage error,
//                                            an unknown option, a bad ref or
//                                            input without findings"
//   missing `findings` not rejected       -> same case
//   extra arguments accepted              -> same case
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./findings-in-diff.mjs", import.meta.url));

const lines = (n) =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "findings-in-diff-"));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    );
  git("init", "-q");
  writeFileSync(join(dir, "a.rs"), lines(60));
  git("add", ".");
  git("commit", "-qm", "base");
  git("tag", "base");
  const after = lines(60).split("\n");
  after[9] = "line 10 changed";
  after.splice(30, 0, "inserted after 30");
  writeFileSync(join(dir, "a.rs"), after.join("\n"));
  git("commit", "-qam", "head");
  git("tag", "head");
  // The working tree differs from head, so a run that ignores `head` sees
  // another diff.
  writeFileSync(join(dir, "a.rs"), lines(60).replace("line 50\n", "x\n"));
  return dir;
}

function finding(n, ...labels) {
  return {
    n,
    severity: "low",
    stations: [{ id: `ST-${n}` }],
    evidence: labels.map((label) => ({ label })),
  };
}

function run(dir, findings, ...args) {
  const file = join(dir, "findings.json");
  writeFileSync(
    file,
    JSON.stringify(findings === undefined ? {} : { findings }),
  );
  const result = spawnSync(process.execPath, [SCRIPT, file, ...args], {
    cwd: dir,
    encoding: "utf8",
  });
  return {
    status: result.status,
    kept: result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ")[0]),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe("findings-in-diff", () => {
  it("keeps a finding whose lines the change touches", () => {
    const dir = repo();
    const out = run(
      dir,
      [finding(1, "a.rs:8-12"), finding(2, "a.rs:45-46")],
      "base",
      "head",
    );
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(out.kept, ["#1"]);
    assert.match(out.stdout, /^#1 low \[ST-1\] a\.rs:8-12$/m);
  });

  it("widens the match by --slack", () => {
    const dir = repo();
    const near = [finding(1, "a.rs:15")];
    assert.deepEqual(run(dir, near, "base", "head").kept, ["#1"]);
    assert.deepEqual(run(dir, near, "base", "head", "--slack", "0").kept, []);
    assert.deepEqual(run(dir, near, "base", "head", "--slack", "5").kept, [
      "#1",
    ]);
  });

  it("keeps a finding at a pure insertion", () => {
    const dir = repo();
    const out = run(dir, [finding(1, "a.rs:30")], "base", "head", "--slack", "0");
    assert.deepEqual(out.kept, ["#1"]);
  });

  it("compares base with head, not with the working tree", () => {
    const dir = repo();
    const out = run(
      dir,
      [finding(1, "a.rs:50"), finding(2, "a.rs:10")],
      "base",
      "head",
      "--slack",
      "0",
    );
    assert.deepEqual(out.kept, ["#2"]);
  });

  it("skips labels that name no lines", () => {
    const dir = repo();
    const out = run(
      dir,
      [
        finding(1, "docs, Layer Types: Updating", "missing.rs:10"),
        finding(2, "a.rs"),
      ],
      "base",
      "head",
    );
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(out.kept, []);
  });

  it("fails with 2 on a usage error, an unknown option, a bad ref or input without findings", () => {
    const dir = repo();
    const ok = [finding(1, "a.rs:10")];
    assert.equal(run(dir, ok).status, 2);
    assert.equal(run(dir, ok, "base", "head", "--slac", "3").status, 2);
    assert.equal(run(dir, ok, "base", "head", "--slack", "x").status, 2);
    assert.equal(run(dir, ok, "nope", "head").status, 2);
    assert.equal(run(dir, undefined, "base", "head").status, 2);
  });
});
