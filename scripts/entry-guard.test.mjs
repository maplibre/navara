// node --test scripts/entry-guard.test.mjs
//
// Starts every script that has a main-module guard (it runs its main only
// when node started it) through a symbolic link to its directory, with an
// unknown option, and checks that it does not exit 0 silently. node runs a
// module at its real path while argv[1] keeps the path as typed, so a guard
// that compares the two without resolving the link skips main: the command
// then exits 0 having checked nothing. Every tracked script with a guard in
// its code is found; those under scripts/, skills/*/scripts/, .claude/hooks/
// and web/navara_three/scripts/ are started (TypeScript ones with the tsx of
// the package that holds them). A guarded script elsewhere may write into the checkout
// or open a browser when started (render/report.ts does both), so it is
// checked by its text instead: its guard passes argv[1] to realpathSync.
//
// Faults planted by hand (in a copy of the scanned directories), each caught
// by the test named after the script:
//   ran-at.mjs, skill-eval.mjs, statechart.mjs, check-screenshots.ts,
//     generate-screenshots.ts: the guard compares argv[1] with the module's
//     URL or path without realpathSync
// and in this test, caught by "finds the scripts with a main-module guard":
//   a scanned directory dropped (web/navara_three/scripts/), `argv[1]` left
//   out of the guard pattern;
// caught by "guarded scripts that are not started resolve argv[1]":
//   render/report.ts comparing argv[1] without realpathSync (its state
//   before this test covered it). Equivalent on the current scripts, so not
//   caught: comment lines read as code (every guarded script also has the
//   guard in code).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The tsx of the package that holds the script: pnpm links a package's bin
// only into its own node_modules, so the root has none in a fresh install.
function tsxFor(file) {
  for (let dir = dirname(file); dir.startsWith(ROOT); dir = dirname(dir)) {
    const bin = join(dir, "node_modules/.bin/tsx");
    if (existsSync(bin)) return bin;
  }
  throw new Error(`no node_modules/.bin/tsx above ${relative(ROOT, file)}: add tsx to its package's devDependencies`);
}
const UNKNOWN = "--entry-guard-unknown-option";
// A guard reads the path node was started with, or asks node directly.
const GUARD = /process\.argv\[1\]|import\.meta\.main\b|require\.main\s*===/;
const SCRIPT = /\.(mjs|cjs|js|mts|ts)$/;

// Tracked script files, tests and type declarations left out.
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
  .split("\0")
  .filter((f) => SCRIPT.test(f) && !/\.(test|spec)\.[cm]?[jt]s$/.test(f) && !f.endsWith(".d.ts"))
  .map((f) => join(ROOT, f))
  .filter((f) => existsSync(f) && statSync(f).isFile());

// Directories whose scripts are started: they parse their options, so an
// unknown one is a usage error, not a run.
const DIRS = [
  join(ROOT, "scripts"),
  ...readdirSync(join(ROOT, "skills")).map((s) => join(ROOT, "skills", s, "scripts")),
  join(ROOT, ".claude/hooks"),
  join(ROOT, "web/navara_three/scripts"),
].map((d) => d + "/");
const guarded = tracked.filter((f) =>
  readFileSync(f, "utf8")
    .split("\n")
    .some((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && GUARD.test(l)),
);
const started = guarded.filter((f) => DIRS.some((d) => f.startsWith(d)));
const notStarted = guarded.filter((f) => !started.includes(f));

test("finds the scripts with a main-module guard", () => {
  assert.ok(started.length > 0, "no script with a main-module guard found: the scan or the pattern is broken");
  // The TypeScript scripts are scanned too.
  assert.ok(started.some((f) => f.endsWith(".ts")), started.join("\n"));
});

test("guarded scripts that are not started resolve argv[1]", () => {
  const unresolved = notStarted.filter(
    (f) => /process\.argv\[1\]/.test(readFileSync(f, "utf8")) && !/realpathSync\(\s*process\.argv\[1\]/.test(readFileSync(f, "utf8")),
  );
  assert.deepEqual(
    unresolved.map((f) => relative(ROOT, f)),
    [],
    "these compare argv[1] without resolving a link: use realpathSync(process.argv[1])",
  );
});

for (const file of started) {
  const name = relative(ROOT, file);
  test(`${name} started through a symbolic link does not exit 0 silently`, () => {
    const dir = mkdtempSync(join(tmpdir(), "entry-guard-"));
    try {
      symlinkSync(dirname(file), join(dir, "link"));
      const linked = join(dir, "link", basename(file));
      const [command, args] = file.endsWith("ts") ? [tsxFor(file), [linked]] : [process.execPath, [linked]];
      const r = spawnSync(command, [...args, UNKNOWN], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        // A script that took the option as an argument must not reach a
        // dev server or start a run.
        env: { ...process.env, SERVER_URL: "http://127.0.0.1:9/examples", CI: "" },
      });
      assert.equal(r.error, undefined, `${name}: ${r.error?.message}`);
      assert.ok(
        !(r.status === 0 && r.stdout === "" && r.stderr === ""),
        `${name} exited 0 without output when started through a link with ${UNKNOWN}: its main-module guard compares argv[1] without resolving the link (use realpathSync(process.argv[1]))`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
