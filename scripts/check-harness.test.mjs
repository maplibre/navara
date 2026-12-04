// node --test scripts/check-harness.test.mjs
//
// Faults planted by hand in check-harness.mjs (it is outside `pnpm mutants`),
// grouped by check, each with the test that caught it:
//
// oracle-independent
//   an engine import or `use super::super` allowed
//                                              oracle-independent rejects ...
//   an @navaramap/three-testing import, or `use super::` in an expectation
//     model, flagged                           passes a repository that ...
//   side-effect, dynamic (across lines) or `require` imports not read, a
//     package whose name starts with three-testing exempted, a
//     commented-out import flagged             oracle-independent reads every
//                                              import form of an oracle ...
//   the model not masked (a comment or string flagged), a hyphen kept in a
//     crate name, `crate::`, `super::super`, a workspace crate or
//     `extern crate` not read, a path segment named like a crate flagged
//                                              oracle-independent reads every
//                                              path into the implementation ...
//   the opt-out ignored in an oracle or a model, read across lines, or
//     accepted without a reason                oracle-independent takes an
//                                              opt-out per path root ...
//   no crate name accepted                     exits 2 when there is no crate
//                                              name to check
// oracle-has-reference
//   index.ts or a test helper taken as an oracle module, the reference test
//     ignored, the opt-out ignored, oracle modules not counted
//                                              passes a repository that ...
//   the opt-out accepted without a reason      oracle-has-reference needs ...
//   no oracle module or expectation model accepted, the guard never exiting
//                                              exits 2 when there is no ...
// regressions-tracked
//   an untracked regression allowed            regressions-tracked rejects ...
// spec-header (with the list below: 64 faults, each caught by a run of this
// file)
//   a property test without a doc comment passing, `standard:` without
//     `ref:` accepted, a file naming its standard not exempted, mod.rs not
//     read                                     spec-header needs a doc
//                                              comment, or a ref ...
//   a property outside a test file read, a marker in a comment or a string
//     taken as a test, a Rust test's own doc or attribute lines not read
//                                              passes a repository that ...
//   `it.concurrent.fails(`, `#[ignore="bug: ..."]` without spaces or `fc`
//     and `.assert(` on separate lines not read, a known-bug attribute
//     resolved to the function around it      spec-header reads the other
//                                              forms of a known-bug ...
//   a first sentence that opens with a tag or holds under three words
//     accepted, the whole doc taken as its first sentence, a TS test's own
//     doc, a describe's, an inline mod's, a test file's header or a fuzz
//     target's not read, a source file's header taken for its test module,
//     `prop_compose!` taken as a test, only the first function of a
//     `proptest!` read, a plain Rust comment ending the doc walk or taken as
//     a doc, a Rust `/**` block not taken, a code line ending in a block
//     comment walked past, a test with two markers counted twice, the call
//     after `it.each(table)` not followed      spec-header reads the doc
//                                              comment nearest each test ...
//   markers on lines the change did not add read
//                                              spec-header reads only the
//                                              tests the change adds
// the list of existing tests the change alters
//   removed lines not recorded, added lines recorded, a `.qnt` change or a
//     trace not listed, a `.jsonl` without a model taken as a trace, code
//     outside tests, an import or check-harness's own test listed, an
//     attribute above a test or a line that starts a function not named by
//     it, every unnamed line listed, comment lines listed (in tests or in a
//     Quint model), every function listed (helpers too), a test attribute,
//     an assertion or a returned `Err` not read as an expectation, an
//     expectation model's functions or its lines outside them not listed,
//     a TS assertion outside a test not listed, a suite's own lines
//     listed, describe titles left out, a renamed file
//     listed under its old path, a deleted file not listed, a Quint
//     definition not named, old line numbers off by one, `-M`, `--text` or
//     the plain-diff options dropped, the list printed on stdout or failing
//     the run                                  lists the existing tests and
//                                              models the change alters ...
//   the list computed under --all, an added-only change listed
//                                              lists nothing under --all ...
//   an unreadable header of the list's diff accepted, `-z` dropped from the
//     changed-file pairs                       the list exits 2 on a diff
//                                              header it cannot read
// skip-has-reason
//   a bare #[ignore] accepted                  skip-has-reason rejects a bare ...
//   skip arguments not read (any .skip flagged), strings or escapes not
//     skipped, commas split inside brackets    skip-has-reason passes a
//                                              conditional skip ...
//   `describe.skip` not matched, an unclosed call, a skip without
//     arguments, a declared skip, a non-string or empty reason accepted, the
//     trailing empty argument kept, the call offset off by one
//                                              skip-has-reason rejects a skip
//                                              without a reason ...
//   `//` or `/* */` comments inside a `.skip(` call not skipped, comment
//     text kept in an argument, the text before a comment dropped, a `//`
//     inside a string taken as a comment       skip-has-reason reads past
//                                              comments ...
//   `cfg_attr` not read or its condition read as an attribute, an empty
//     reason accepted, a raw-string reason not read, the attribute text not
//     masked (a comment or a string flagged)   skip-has-reason reads every
//                                              form of an ignore attribute ...
//   a chain before `.skip`, the `["skip"]` form or `fixme` not read, a
//     table after `.skip` read as a conditional skip, a commented-out line
//     flagged                                  skip-has-reason reads every
//                                              form of a TS skip ...
//   lines the change did not add checked (Rust or TS)
//                                              skip-has-reason reads only the
//                                              skips and attributes ...
// test-floor
//   `<` as `<=` or the comparison dropped, assertions or cases not counted,
//     `.each` / `.skipIf` cases or Rust `tests/` paths not counted, renames
//     not paired                               test-floor rejects fewer cases ...
//   every Rust line taken as test code, no `#[cfg(test)]` found, strings,
//     chars or `//` comments not blanked before braces count, comment lines
//     counted, `test.describe(` or a `.test(` method counted as a case,
//     untracked files left out of the pairs, a deleted file flagged although
//     the change makes its cases up            test-floor passes a rewrite ...
//   `cfg(any(test, ...))`, an inner `#![cfg(test)]` or `#[ test ]` not read
//                                              test-floor reads the other
//                                              forms of Rust test code
//   the opt-out ignored or taken from another file, a deleted file's opt-out
//     not required to name it, a deletion never flagged
//                                              test-floor needs the opt-out in ...
//   mutant suppressions not matched, the opt-out on the line above ignored,
//     any earlier line accepted                test-floor rejects a suppression ...
//   the guard on changed TS tests that hold nothing countable dropped
//                                              test-floor exits 2 when the
//                                              changed ...
//   its own test counted (a change to it alone exits 2), the note dropped
//                                              test-floor does not count its
//                                              own test ...
//   run under --all (no base to compare with)  test-floor is skipped under --all
// user-label (17 faults, each caught by a run of this file)
//   no finding made, any `user:` taken as a label, `ref:` and `standard:`
//     or any word tag taken as a label, the `and` / `or`
//     alternative or the list-dash alternative dropped, `and` / `or` read
//     inside a word, a hyphen or a space taken as a mark, a name without a
//     hyphen taken, the `u` flag dropped, every line of a changed file read,
//     its own new test file read, the lines not counted, one finding per
//     label instead of per line, the fix left out of the message, the mark
//     reported with the label                  user-label rejects a `user:`
//                                              label on a line the change
//                                              adds ...
//   no finding made, any `user:` taken as a label, the mark reported with
//     the label                                user-label reads every line
//                                              under --all
// The base, the diff and the exit codes
//   git's stderr not piped (a `fatal:` line)   finds the base without printing ...
//   --base not validated, no exception handler, exit 1 on a tool error
//                                              exits 2 on an unknown --base ...
//   --base used as given (its tip, not the merge base)
//                                              --base takes the merge base ...
//   a --base with no common history not reported
//                                              --base exits 2 on a ref that ...
//   untracked files skipped on --base, diff line numbers off by one
//                                              --base checks new untracked ...
//   core.quotePath, --dst-prefix, --no-color, --no-ext-diff, --no-textconv
//     or --text dropped from the diff, the header read by its `+++ ` prefix
//     instead of counting hunk lengths         reads the diff whatever the
//                                              git config ...
//   an unreadable (quoted) diff header accepted, `-z` dropped from the list
//     of changed files                         exits 2 on a diff header ...
//   no base under CI passing, `CI=0` / `CI=false` / unset taken as CI
//                                              without a base it skips ...
//   no source file accepted                    exits 2 when there is no
//                                              source file to check
// Equivalent, so not caught: `-c diff.noprefix=false`,
// `diff.mnemonicPrefix=false` and `diff.relative=false` dropped (the prefixes
// are given explicitly and git runs at the top level).
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-harness.mjs",
);
const ORACLES = "web/experimental/navara_three_testing/src/node";

// Every repository holds one oracle module and one expectation model, so a
// fixture is not rejected for having nothing to check; `null` drops one.
const DEFAULTS = {
  [`${ORACLES}/base.ts`]: "// reference: none, a fixture.\n",
  "crates/m/src/expectation.rs": "pub struct Model;\n",
  "crates/m/Cargo.toml": '[package]\nname = "navara_m"\n',
};

/** A git repository holding `files`, committed, with the script inside. */
function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "check-harness-"));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries({ ...DEFAULTS, ...files }))
    if (text !== null) write(path, text);
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(root, "scripts/check-harness.mjs"));
  const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git(
    ...["-c", "user.name=t", "-c", "user.email=t@t"],
    ...["-c", "commit.gpgsign=false", "commit", "-qm", "init"],
  );
  return { root, write, git };
}

/** Runs the script with `args` (`--all` unless `scoped`), then removes `root`. */
function run(root, ...args) {
  return runScoped(root, "--all", ...args);
}
function runScoped(root, ...args) {
  return runWith(root, {}, ...args);
}
/** Runs the script with `env` over the environment, `CI` unset unless given. */
function runWith(root, env, ...args) {
  const base = { ...process.env };
  delete base.CI;
  const r = spawnSync("node", ["scripts/check-harness.mjs", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...base, ...env },
  });
  rmSync(root, { recursive: true, force: true });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("passes a repository that follows the conventions, near misses included", () => {
  const { root } = repo({
    "a.rs": "proptest! {\n    /// Every tile decodes to what was encoded.\n    #[test]\n    fn round_trip(t in tiles()) {}\n}\n",
    // Prose that names a marker is not a test.
    "b.test.ts": "// Wrap `fc.assert(` in an `it`; see it.fails(.\nconst s = 'fc.assert(x)';\n",
    // A property outside a test file needs no doc comment.
    "src/gen.ts": "fc.assert(fc.property(a, f));\n",
    [`${ORACLES}/decoder.ts`]:
      'import { probe } from "@navaramap/three-testing";\n',
    [`${ORACLES}/decoder.reference.test.ts`]:
      "// standard: S\n// ref: https://x\n",
    [`${ORACLES}/driver.ts`]: "// reference: none, drives the page.\n",
    [`${ORACLES}/index.ts`]: 'export * from "./decoder";\n',
    [`${ORACLES}/decoder.test-helper.ts`]: "export {};\n",
    "crates/m/src/expectation.rs": "use super::Model;\npub struct M;\n",
    // The script's own tests hold the patterns as data.
    "scripts/check-harness.test.mjs": readFileSync(
      join(dirname(SCRIPT), "check-harness.test.mjs"),
      "utf8",
    ),
  });
  const { status, out } = run(root);
  assert.equal(status, 0, out);
  // Counts guard against a pass that checked nothing.
  assert.match(
    out,
    /10 source files, 3 oracle modules, 1 expectation models, 10 files under the change checks, 1 tests under spec-header/,
  );
});

test("oracle-has-reference needs a reference test or a stated reason", () => {
  const { root } = repo({
    [`${ORACLES}/decoder.ts`]: "export const x = 1;\n",
    [`${ORACLES}/bare.ts`]: "// reference: none,\n",
  });
  const { status, out } = run(root);
  assert.equal(status, 1);
  assert.match(out, /^oracle-has-reference .*decoder\.ts/m);
  assert.match(out, /^oracle-has-reference .*bare\.ts/m);
});

test("oracle-independent rejects an engine import", () => {
  const { root } = repo({
    [`${ORACLES}/decoder.ts`]:
      '// reference: none, test.\nimport { a } from "@navaramap/three";\n',
    "crates/x/src/expectation.rs": "use crate::system::run;\n",
    "crates/y/src/expectation.rs": "  use super::super::Coords;\n",
  });
  const { out } = run(root);
  assert.match(out, /^oracle-independent .*decoder\.ts:2/m);
  assert.match(out, /^oracle-independent crates\/x\/src\/expectation\.rs:1/m);
  assert.match(out, /^oracle-independent crates\/y\/src\/expectation\.rs:1/m);
});

test("spec-header needs a doc comment, or a ref for a standard", () => {
  const { root } = repo({
    "none.test.ts": "fc.assert(fc.property(a, f));\n",
    "noref.test.ts": "// standard: S\nfc.assert(fc.property(a, f));\n",
    // A test module may state the behaviour once, in its mod.rs.
    "crates/x/src/t_tests/run.rs": "fn explore() { TestRunner::new(c); }\n",
    "crates/x/src/t_tests/mod.rs": "//! Every tile the traversal selects is drawn once.\n",
  });
  const { out } = run(root);
  assert.match(out, /^spec-header none\.test\.ts:1 this test has no doc comment/m);
  assert.match(out, /^spec-header noref\.test\.ts `standard:` without/m);
  assert.doesNotMatch(out, /run\.rs/);
});

test("skip-has-reason rejects a bare ignore and a TS skip, not prose", () => {
  const { root } = repo({
    "a.rs":
      '#[ignore]\nfn t() {}\n#[ignore = "bug: x"]\nfn u() {}\n//! remove its `#[ignore]`\n',
    "b.test.ts": "it.skip('x', () => {});\n",
  });
  const { out } = run(root);
  assert.match(out, /^skip-has-reason a\.rs:1 /m);
  assert.doesNotMatch(out, /a\.rs:[35] /);
  assert.match(out, /^skip-has-reason b\.test\.ts:1 /m);
});

test("regressions-tracked rejects an untracked proptest regression", () => {
  const { root, write } = repo({});
  write("crates/x/proptest-regressions/t.txt", "cc 1\n");
  const { status, out } = run(root);
  assert.equal(status, 1);
  assert.match(out, /^regressions-tracked crates\/x\/proptest-regressions/m);
});

test("skip-has-reason passes a conditional skip that states why", () => {
  const { root } = repo({
    "pw.spec.ts": [
      "test(id, async () => {",
      "  test.skip(",
      "    reasons.length > 0 && !INCLUDE,",
      '    `unsupported: ${reasons.join(", ")}`,',
      "  );",
      '  test.skip(({ browserName }) => browserName === "webkit", "no WebGL 2");',
      "  test.skip(isMobile, 'needs a mouse')",
      '  test.skip(isOn(a, b), "flaky on step 1) of the setup, see #12");',
      "  test.skip(isCI, 'can\\'t run (headless)');",
      "  test.skip(",
      "    isCI,",
      '    "trailing comma",',
      "  );",
      "});",
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 0, out);
});

test("skip-has-reason rejects a skip without a reason or a declared skip", () => {
  const { root } = repo({
    "pw.spec.ts": [
      "test.skip(isMobile);", // 1: condition only
      "test.skip();", // 2: no condition
      "test.skip(isMobile, reason);", // 3: reason not a string
      'describe.skip("suite", () => {});', // 4: declared skip
      'test.skip(isMobile, "");', // 5: empty reason
      "test.skip(isMobile, `x`", // 6: never closes
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  assert.match(out, /^skip-has-reason pw\.spec\.ts:1 a conditional skip/m);
  assert.match(out, /^skip-has-reason pw\.spec\.ts:2 a known bug/m);
  assert.match(out, /^skip-has-reason pw\.spec\.ts:3 a conditional skip/m);
  assert.match(out, /^skip-has-reason pw\.spec\.ts:4 a known bug/m);
  assert.match(out, /^skip-has-reason pw\.spec\.ts:5 a conditional skip/m);
  assert.match(out, /^skip-has-reason pw\.spec\.ts:6 cannot read/m);
});

test("--base checks new untracked files and changed tracked ones", () => {
  const { root, write } = repo({
    "old.test.ts": "// ok\n\n\ntest.skip(a, 'b');\n",
  });
  write("new.test.ts", "fc.assert(fc.property(a, f));\n");
  // The added skip is on line 2; its call ends on line 3.
  write(
    "old.test.ts",
    "// ok\ntest.skip(\n  a);\ntest.skip(a, 'b');\nfc.assert(fc.property(a, f));\n",
  );
  const r = runScoped(root, "--base", "HEAD");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^spec-header new\.test\.ts:1 this test has no doc comment/m);
  // The file's header "ok" is its nearest doc comment.
  assert.match(r.out, /^spec-header old\.test\.ts:5 the doc comment nearest this test holds no sentence/m);
  assert.match(r.out, /^skip-has-reason old\.test\.ts:2 a conditional skip/m);
  assert.doesNotMatch(r.out, /old\.test\.ts:4/);
});

test("finds the base without printing git errors for missing remotes", () => {
  const { root } = repo({});
  const r = runScoped(root);
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /change since [0-9a-f]{9}/);
  assert.equal(r.err, "");
});

test("exits 2 on an unknown --base or a tool error", () => {
  const { root } = repo({});
  const r = runScoped(root, "--base", "no-such-ref");
  assert.equal(r.status, 2);
  assert.match(r.err, /--base no-such-ref is not a commit/);
  assert.doesNotMatch(r.err, /fatal:/);

  const bare = mkdtempSync(join(tmpdir(), "check-harness-"));
  mkdirSync(join(bare, "scripts"));
  copyFileSync(SCRIPT, join(bare, "scripts/check-harness.mjs"));
  const outside = runScoped(bare);
  assert.equal(outside.status, 2, "not a git repository");
  assert.match(outside.err, /^check-harness: /);
});

for (const [what, files] of [
  ["source file", { [`${ORACLES}/base.ts`]: null, "crates/m/src/expectation.rs": null }],
  ["oracle module", { [`${ORACLES}/base.ts`]: null }],
  ["expectation.rs", { "crates/m/src/expectation.rs": null }],
  ["crate name", { "crates/m/Cargo.toml": null }],
]) {
  test(`exits 2 when there is no ${what} to check`, () => {
    const { status, err } = run(repo(files).root);
    assert.equal(status, 2);
    assert.match(err, new RegExp(`found no ${what}`));
  });
}

test("exits 2 on an unknown option", () => {
  const { root } = repo({});
  const { status } = run(root, "--bogus");
  assert.equal(status, 2);
});

/** Commits `before`, writes `after` (null deletes), runs on the change. */
function floor(before, after, stage) {
  const { root, write, git } = repo(before);
  for (const [path, text] of Object.entries(after))
    if (text === null) rmSync(join(root, path));
    else write(path, text);
  if (stage) stage(git, write);
  return runScoped(root, "--base", "HEAD");
}

const TS3 = [
  'it("a", () => {',
  "  expect(a).toBe(1);",
  "  expect(b).toBe(2);",
  "});",
  'it.each([1, 2])("b %i", (n) => expect(n).toBeTruthy());',
  'it.skipIf(isCI)("c", () => assert.ok(c));',
].join("\n");
const RS = [
  "pub fn f() { debug_assert!(true); }",
  "#[cfg(test)]",
  "mod tests {",
  // Unblanked, the string ends the module early and the comment or the
  // char keeps it open past `g`.
  '    const CLOSE: &str = "}";',
  "    // a { in a comment",
  "    const OPEN: char = '{';",
  "    #[test]",
  "    fn a() { assert_eq!(1, 1); }",
  "    #[test]",
  "    fn b() { assert!(true); }",
  "}",
  "pub fn g() { assert!(true); }",
].join("\n");

test("test-floor rejects fewer cases or assertions in a kept file", () => {
  const r = floor(
    {
      "a.test.ts": TS3,
      "b.test.ts": TS3,
      "c.test.ts": TS3,
      // Long enough for git to pair the rename below.
      "d.test.ts": `${"// a line git compares\n".repeat(20)}${TS3}`,
      "f.test.ts": TS3,
      "crates/x/src/lib.rs": RS,
      "crates/x/tests/spec.rs": "#[test]\nfn a() { assert!(x); }\n",
    },
    {
      // An assertion removed.
      "a.test.ts": TS3.replace("  expect(b).toBe(2);\n", ""),
      // The `.each` table removed.
      "b.test.ts": TS3.replace(/it\.each.*\n/, ""),
      // The `.skipIf` case removed.
      "c.test.ts": TS3.replace(/\nit\.skipIf.*/, ""),
      "crates/x/src/lib.rs": RS.replace(
        "    #[test]\n    fn b() { assert!(true); }\n",
        "",
      ),
      "crates/x/tests/spec.rs": "fn a() {}\n",
    },
    // A staged rename that also drops a case.
    (git, write) => {
      git("mv", "d.test.ts", "e.test.ts");
      write(
        "e.test.ts",
        `${"// a line git compares\n".repeat(20)}${TS3.replace(/\nit\.skipIf.*/, "")}`,
      );
    },
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^test-floor e\.test\.ts 3 → 2 test cases/m);
  assert.match(r.out, /^test-floor a\.test\.ts 4 → 3 test assertions: /m);
  assert.match(r.out, /^test-floor b\.test\.ts 3 → 2 test cases, 4 → 3/m);
  assert.match(r.out, /^test-floor c\.test\.ts 3 → 2 test cases/m);
  assert.match(
    r.out,
    /^test-floor crates\/x\/src\/lib\.rs 2 → 1 test cases, 2 → 1/m,
  );
  assert.match(r.out, /^test-floor crates\/x\/tests\/spec\.rs 1 → 0/m);
  assert.doesNotMatch(r.out, /[df]\.test\.ts/);
});

test("test-floor passes a rewrite, a move and code outside tests", () => {
  const r = floor(
    {
      "a.test.ts": TS3,
      "old.test.ts": TS3,
      "staged.test.ts": TS3,
      "crates/x/src/lib.rs": RS,
      "src/code.ts": "expect(a);\nassert(b);\n",
      "c.test.ts":
        "it('x', () => {\n  // expect(old).toBe(1);\n  expect(a).toBe(1);\n});\n",
      "pw.spec.ts": [
        'test.describe("g", () => {',
        "  const ok = /x/.test(s);",
        '  test("a", () => expect(ok).toBe(true));',
        "});",
      ].join("\n"),
    },
    {
      // An assertion moved to another case.
      "a.test.ts": TS3.replace("  expect(b).toBe(2);\n", "").replace(
        "assert.ok(c)",
        "assert.ok(c) && expect(b).toBe(2)",
      ),
      // Moved to a new, untracked file.
      "old.test.ts": null,
      "new.test.ts": TS3,
      // Assertions outside the test module removed.
      "crates/x/src/lib.rs": RS.replace(" debug_assert!(true); ", " ").replace(
        "fn g() { assert!(true); }",
        "fn g() {}",
      ),
      // Assertions outside a test file removed.
      "src/code.ts": "",
      // A commented-out assertion removed.
      "c.test.ts": "it('x', () => {\n  expect(a).toBe(1);\n});\n",
      // A `describe` and a `.test(` call removed.
      "pw.spec.ts": 'test("a", () => expect(ok).toBe(true));\n',
    },
    // A staged rename that also edits the file.
    (git) => git("mv", "staged.test.ts", "renamed.test.ts"),
  );
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /, 7 test files under test-floor/);
});

test("test-floor needs the opt-out in the file, or naming a deleted file", () => {
  const before = {
    "a.test.ts": TS3,
    "b.test.ts": TS3,
    "gone.test.ts": TS3,
    "left.test.ts": TS3,
  };
  const fewer = TS3.replace("  expect(b).toBe(2);\n", "");
  const r = floor(before, {
    // The opt-out in the file excuses it.
    "a.test.ts": `// test-floor: b is checked by the type now\n${fewer}`,
    // An opt-out in another file does not.
    "b.test.ts": fewer,
    "other.ts": "// test-floor: b moved\n",
    "gone.test.ts": null,
    "left.test.ts": null,
    "notes.test.ts": "// test-floor: gone.test.ts covered by the oracle\n",
  });
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.out, /^test-floor a\.test\.ts/m);
  assert.match(r.out, /^test-floor b\.test\.ts 4 → 3/m);
  assert.doesNotMatch(r.out, /^test-floor gone\.test\.ts/m);
  assert.match(r.out, /^test-floor left\.test\.ts deleted with 3 test cases/m);
});

test("test-floor rejects a suppression that hides a mutant", () => {
  const r = floor(
    { "a.ts": "export const a = 1;\n", "b.rs": "pub fn b() {}\n" },
    {
      "a.ts": [
        "// Stryker disable next-line all",
        "export const a = 1;",
        "// test-floor: equivalent mutant, the bound is never reached",
        "// Stryker disable next-line all",
        "export const c = 1;",
        "// a comment",
        "// Stryker disable next-line all: test-floor: no output reads it",
        "export const d = 1;",
        "// Stryker disable next-line all",
        "export const e = 1;",
      ].join("\n"),
      "b.rs": "#[mutants::skip]\npub fn b() {}\n",
      "notes.md": "Stryker disable and mutants::skip are prose here.\n",
    },
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^test-floor a\.ts:1 hides a mutant/m);
  assert.match(r.out, /^test-floor b\.rs:1 hides a mutant/m);
  // The line above line 9 has no opt-out; line 3's does not reach it.
  assert.match(r.out, /^test-floor a\.ts:9 hides a mutant/m);
  assert.doesNotMatch(r.out, /a\.ts:[47]/);
  assert.doesNotMatch(r.out, /notes\.md/);
  assert.equal(r.out.match(/^test-floor /gm).length, 3, r.out);
});

test("test-floor is skipped under --all", () => {
  const { root } = repo({ "a.test.ts": TS3 });
  const r = run(root);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^test-floor compares with a base: skipped under --all/m);
});

test("test-floor exits 2 when the changed TS tests hold nothing it counts", () => {
  const r = floor(
    { "a.test.ts": "// a format it cannot read\n" },
    { "a.test.ts": "// another format it cannot read\n" },
  );
  assert.equal(r.status, 2, r.out);
  assert.match(
    r.err,
    /found no test case or assertion in the changed TS tests/,
  );
});

const COMMIT = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];

test("--base takes the merge base, not the tip of a main that moved on", () => {
  const { root, write, git } = repo({});
  git("checkout", "-q", "-b", "work");
  git("checkout", "-q", "main");
  write("foo.test.ts", TS3);
  git("add", "-A");
  git(...COMMIT, "commit", "-qm", "main moves on");
  const fork = execFileSync("git", ["merge-base", "main", "work"], { cwd: root, encoding: "utf8" }).trim();
  git("checkout", "-q", "work");
  const r = runScoped(root, "--base", "main");
  assert.equal(r.status, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /foo\.test\.ts/);
  assert.match(r.out, new RegExp(`change since main \\(merge base ${fork.slice(0, 9)}\\)`));
});

test("--base exits 2 on a ref that shares no history with HEAD", () => {
  const { root, git } = repo({});
  git("checkout", "-q", "--orphan", "other");
  git(...COMMIT, "commit", "-qm", "unrelated");
  const r = runScoped(root, "--base", "main");
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.err, /--base main shares no history with HEAD/);
});

const PROPERTY = "fc.assert(fc.property(a, f));";

test("reads the diff whatever the git config, and an added `++ ` line is not a header", () => {
  const r = floor(
    {
      "a.test.ts": "// a\n",
      "é.test.ts": "// e\n",
      "c.test.ts": "// c\n",
      "bin.test.ts": "// b\n",
      "conv.test.ts": "// t\n",
      // A diff git would hide as binary or show through a converter.
      ".gitattributes": "bin.test.ts -diff\nconv.test.ts diff=upper\n",
    },
    {
      "a.test.ts": `// a\n${PROPERTY}\n`,
      "é.test.ts": `// e\n${PROPERTY}\n`,
      // `+++ i;` in the diff: an added line, not a file header.
      "c.test.ts": `// c\n++ i;\n${PROPERTY}\n`,
      "bin.test.ts": `// b\n${PROPERTY}\n`,
      "conv.test.ts": `// t\n${PROPERTY}\n`,
    },
    (git) => {
      for (const [k, v] of [
        ["diff.noprefix", "true"],
        ["color.diff", "always"],
        ["color.ui", "always"],
        ["core.quotePath", "true"],
        ["diff.srcPrefix", "x/"],
        ["diff.dstPrefix", "y/"],
        ["diff.external", "true"],
        ["diff.upper.textconv", "tr a-z A-Z <"],
      ])
        git("config", k, v);
    },
  );
  assert.equal(r.status, 1, r.out + r.err);
  for (const [f, line] of [["a", 2], ["é", 2], ["c", 3], ["bin", 2], ["conv", 2]])
    assert.match(r.out, new RegExp(`^spec-header ${f}\\.test\\.ts:${line} `, "m"));
});

test("exits 2 on a diff header it cannot read", () => {
  const r = floor({ 'q"a.test.ts': "// q\n" }, { 'q"a.test.ts': `// q\n${PROPERTY}\n` });
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.err, /cannot read the diff header/);
});

test("without a base it skips the change checks locally and exits 2 under CI", () => {
  for (const [CI, status] of [
    [undefined, 0],
    ["", 0],
    ["0", 0],
    ["false", 0],
    ["true", 2],
    ["1", 2],
  ]) {
    const { root, git } = repo({});
    git("branch", "-q", "-m", "main", "trunk");
    const r = runWith(root, CI === undefined ? {} : { CI });
    assert.equal(r.status, status, `CI=${CI}: ${r.out}${r.err}`);
    if (status === 0)
      assert.match(r.out, /no base found: skipping the checks on the change/);
    else assert.match(r.err, /no base found under CI/);
  }
});

test("skip-has-reason reads past comments inside the call", () => {
  const { root } = repo({
    "pw.spec.ts": [
      "test(id, async () => {",
      "  test.skip(",
      "    isCI, // don't run on CI",
      '    "needs a GPU",',
      "  );",
      "  test.skip(isCI /* it's headless */, 'no WebGL 2');",
      "  test.skip(isCI, /* a (comment */ 'reason');",
      '  test.skip(isCI, "see https://example.com/issue/1");',
      "  test.skip(isCI, // a comment, with a comma\n    'why');",
      '  test.skip(isCI, "kept before a comment" /* note */);',
      "});",
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 0, out);
});

test("test-floor does not count its own test, so a change to it alone passes", () => {
  const r = floor(
    { "scripts/check-harness.test.mjs": TS3 },
    { "scripts/check-harness.test.mjs": `${TS3}\n// another line\n` },
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /^test-floor: the change touches no TS test but check-harness's own/m);
});

test("oracle-independent reads every import form of an oracle, not a commented-out one", () => {
  const { root } = repo({
    [`${ORACLES}/decoder.ts`]: [
      "// reference: none, test.",
      'import "@navaramap/core";', // 2: side effect
      "const m = await import(", // 3: dynamic, across lines
      '  "@navaramap/three"',
      ");",
      'const r = require("@navaramap/engine");', // 6
      'export { x } from "@navaramap/three/sub";', // 7
      "import {", // 8: across lines
      "  a,",
      '} from "@navaramap/engine-api";', // 10
      '// import { b } from "@navaramap/three";', // 11: commented out
      ' * import("@navaramap/three") in a JSDoc example', // 12
      'import { probe } from "@navaramap/three-testing";', // 13: its own package
      'import { t } from "@navaramap/three-testing/node";', // 14
      'import { u } from "@navaramap/three-testingx";', // 15: another package
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  for (const line of [2, 3, 6, 7, 10, 15])
    assert.match(out, new RegExp(`^oracle-independent \\S+decoder\\.ts:${line} `, "m"), String(line));
  assert.equal(out.match(/^oracle-independent /gm).length, 6, out);
});

test("oracle-independent reads every path into the implementation from an expectation model", () => {
  const { root } = repo({
    "crates/o/Cargo.toml": '[package] # the other crate\nversion = "0.1.0"\nname = "navara-other"\n',
    "crates/m/src/expectation.rs": [
      "pub use crate::system::run;", // 1
      "fn f() { crate::a::b(); }", // 2: inline
      "use super :: super::Coords;", // 3
      "use navara_m::Tile;", // 4: the crate's own name
      "fn g() -> navara_other::X { todo!() }", // 5: another crate, inline
      "extern crate navara_other;", // 6
      "use ::navara_m::Abs;", // 7
      "// use crate::commented::Out;", // 8
      'const S: &str = "crate::in_a_string";', // 9
      "use super::navara_m::Local;", // 10: a module named like a crate
      "use std::collections::BTreeSet;", // 11
      "use super::scene::Spec;", // 12
      "/* crate::in_a_block_comment */", // 13
      "pub(crate) fn h() {}", // 14
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  for (const line of [1, 2, 3, 4, 5, 6, 7])
    assert.match(out, new RegExp(`^oracle-independent crates/m/src/expectation\\.rs:${line} `, "m"), String(line));
  assert.equal(out.match(/^oracle-independent /gm).length, 7, out);
});

test("oracle-independent takes an opt-out per path root, only with its reason", () => {
  const { root } = repo({
    "crates/m/src/expectation.rs": [
      "// oracle-independent: navara_m, crate: the camera is the system's input",
      "use navara_m::Camera;",
      "use crate::Frustum;",
      "/// oracle-independent: super:",
      "use super::super::Coords;",
    ].join("\n"),
    [`${ORACLES}/decoder.ts`]:
      '// reference: none, test.\n// oracle-independent: @navaramap/core: compares with its constant\nimport { R } from "@navaramap/core";\nimport { a } from "@navaramap/three";\n',
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  assert.match(out, /^oracle-independent crates\/m\/src\/expectation\.rs:5 /m);
  assert.match(out, /^oracle-independent \S+decoder\.ts:4 /m);
  assert.equal(out.match(/^oracle-independent /gm).length, 2, out);
});

test("skip-has-reason reads every form of an ignore attribute, not one in a comment or a string", () => {
  const { root } = repo({
    "a.rs": [
      '#[ignore = ""]', // 1: empty reason
      '#[ignore="  "]', // 2
      "#[ cfg_attr(miri, ignore) ]", // 3
      '#[cfg_attr(miri, ignore = "")]', // 4
      "#[test] #[ignore] fn t() {}", // 5: after another attribute
      "#[ignore =", // 6: across lines
      '    ""]',
      "#[ignore(slow)]", // 8: no reason it can read
      '#[cfg_attr(not(target_arch = "wasm32,"), ignore)]', // 9: commas nested and in a string
      "#[cfg_attr(all(a, b), test, ignore)]", // 10: among several
      '#[ignore="bug: x (#1)"]', // 11: reasons
      '#[cfg_attr(miri, ignore = "slow under miri")]',
      '#[ignore = r#"bug: "raw" (#2)"#]',
      "#[ignore = \"bug: y\"] // and a comment",
      "// #[ignore]", // 15: commented out
      'const S: &str = "#[ignore]";',
      "/* #[ignore] */",
      "#[ignored_helper]",
      "#[should_panic] #[test] fn u() {}",
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  for (const line of [1, 2, 3, 4, 5, 6, 8, 9, 10])
    assert.match(out, new RegExp(`^skip-has-reason a\\.rs:${line} `, "m"), String(line));
  assert.equal(out.match(/^skip-has-reason /gm).length, 9, out);
});

test("skip-has-reason reads every form of a TS skip, not a commented-out one", () => {
  const { root } = repo({
    "pw.spec.ts": [
      'it.concurrent.skip("x", () => {});', // 1
      'it.skip.each([1])("x %i", () => {});', // 2: declared, a table after it
      'test.describe.skip("g", () => {});', // 3
      "it", // 4: across lines
      '  .skip("x", () => {});',
      'it["skip"]("x", () => {});', // 6
      'test.fixme("x", () => {});', // 7: Playwright's skip
      "test.skip.each``;", // 8: a tagged template is not a call it reads
      'test.fixme(isCI, "flaky on CI");', // 9: conditional with a reason
      '// it.skip("x", () => {});', // 10: commented out
      ' * it.skip("x") in a JSDoc example',
      'it.skipIf(isCI)("x", () => {});', // 12: a case, not a skip
      'const s = "it.skip(\'x\')";', // 13: in a string, read as a skip
    ].join("\n"),
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  for (const line of [1, 2, 3, 4, 6, 7, 13])
    assert.match(out, new RegExp(`^skip-has-reason pw\\.spec\\.ts:${line} `, "m"), String(line));
  assert.match(out, /^skip-has-reason pw\.spec\.ts:2 a known bug/m);
  assert.equal(out.match(/^skip-has-reason /gm).length, 7, out);
});

test("skip-has-reason reads only the skips and attributes the change adds", () => {
  const r = floor(
    {
      "a.rs": "#[ignore]\nfn t() {}\n",
      "b.test.ts": 'it.skip("old", () => {});\nit("a", () => expect(1).toBe(1));\n',
    },
    {
      "a.rs": '#[ignore]\nfn t() {}\n#[ignore = ""]\nfn u() {}\n',
      "b.test.ts": 'it.skip("old", () => {});\nit\n  .skip("new", () => {});\nit("a", () => expect(1).toBe(1));\n',
    },
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^skip-has-reason a\.rs:3 /m);
  assert.match(r.out, /^skip-has-reason b\.test\.ts:2 /m);
  assert.equal(r.out.match(/^skip-has-reason /gm).length, 2, r.out);
});

test("spec-header reads the other forms of a known-bug or property test", () => {
  const { root } = repo({
    "a.test.ts": 'test.fails("bug: x", () => {});\n',
    "b.test.ts": 'it.concurrent.fails("bug: x", () => {});\n',
    "c.test.ts": "fc\n  .assert(prop);\n",
    "crates/x/src/t.rs": '#[test]\n#[ignore="bug: x"]\nfn t() {}\n',
    "crates/x/src/r.rs": '#[test]\n#[ignore = r"bug: x"]\nfn t() {}\n',
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  for (const [f, name] of [
    ["a\\.test\\.ts:1", "this test"],
    ["b\\.test\\.ts:1", "this test"],
    ["c\\.test\\.ts:1", "this test"],
    ["crates/x/src/t\\.rs:3", "`t`"],
    ["crates/x/src/r\\.rs:3", "`t`"],
  ])
    assert.match(out, new RegExp(`^spec-header ${f} ${name} has no doc comment`, "m"), f);
});

test("test-floor reads the other forms of Rust test code", () => {
  const any = RS.replace("#[cfg(test)]", '#[cfg(any(test, feature = "x"))]');
  const inner = `#![cfg(test)]\n${RS.replace("#[cfg(test)]\nmod tests {", "mod tests {").replace("pub fn g() { assert!(true); }", "")}`;
  const spaced = RS.replaceAll("#[test]", "#[ test ]");
  const r = floor(
    { "crates/x/src/any.rs": any, "crates/x/src/inner.rs": inner, "crates/x/src/spaced.rs": spaced },
    {
      "crates/x/src/any.rs": any.replace("    #[test]\n    fn b() { assert!(true); }\n", ""),
      "crates/x/src/inner.rs": inner.replace("pub fn f() { debug_assert!(true); }", "pub fn f() {}"),
      "crates/x/src/spaced.rs": spaced.replace("    #[ test ]\n    fn b() { assert!(true); }\n", ""),
    },
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^test-floor crates\/x\/src\/any\.rs 2 → 1 test cases/m);
  // The whole file is test code: an assertion outside the module counts.
  assert.match(r.out, /^test-floor crates\/x\/src\/inner\.rs 3 → 2 test assertions/m);
  assert.match(r.out, /^test-floor crates\/x\/src\/spaced\.rs 2 → 1 test cases/m);
});

test("spec-header reads the doc comment nearest each test, and its first sentence", () => {
  const { root } = repo({
    "crates/x/src/lib.rs": [
      "//! Decodes tiles: the file's header describes the code, not its tests.",
      "pub fn f() {}",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "    proptest! {",
      "        /// Every decoded tile encodes back to its input.",
      "        #[test]",
      "        fn round_trip(x in 0..1u8) {}",
      "",
      "        #[test]",
      "        fn no_doc(x in 0..1u8) {}", // 12
      "",
      "        /// user: bad-data-never-crashes.",
      "        #[test]",
      "        fn tag_only(x in 0..1u8) {}", // 16
      "",
      "        /// TODO. Fill in what it checks.",
      "        // a plain comment between",
      "        #[test]",
      "        fn placeholder(x in 0..1u8) {}", // 21
      "",
      "        /// Corrupted bytes never panic the parser.",
      "        // user: bad-data-never-crashes",
      "        #[test]",
      "        fn plain_comment_read_past(x in 0..1u8) {}",
      "    }",
      "    mod documented {",
      "        //! A module that states once what its tests check.",
      "        #[test]",
      "        fn uses_the_module_doc() { TestRunner::new(c); }",
      "    }",
      "    /** Any selection settles on the SSE rule's tiles. */",
      "    fn explore() { let r = TestRunner::new(c); }",
      "}",
    ].join("\n"),
    "crates/x/src/x_tests/known.rs": [
      "//! The bugs the exploration masks, each reproduced by a test.",
      "#[test]",
      '#[ignore = "bug: a tile is drawn twice"]',
      "fn it_should_draw_each_tile_once() {}",
    ].join("\n"),
    "crates/x/src/gen_tests.rs": "prop_compose! { fn arb()(x in 0..1u8) -> u8 { x } }\n",
    "fuzz/fuzz_targets/bare.rs": "#![no_main]\nfuzz_target!(|data: &[u8]| {});\n",
    "fuzz/fuzz_targets/doc.rs": "//! Any input parses or fails, never panics.\n#![no_main]\nfuzz_target!(|data: &[u8]| {});\n",
    "suite.test.ts": [
      'import { it } from "vitest";',
      "/** Every expression evaluates like the reference. */",
      'describe("engine", () => {',
      '  it("matches", () => {',
      "    fc.assert(fc.property(a, f));",
      "  });",
      "  // Passing only the required properties keeps the result.",
      '  it("keeps", () => fc.assert(fc.property(a, f)));',
      "  // user: optimization-preserves-result",
      '  it("tagged", () => fc.assert(fc.property(a, f)));', // 10
      "});",
      'it.fails("bug: x", () => {});', // 12
      'it.each([1, 2])("%i", (n) => {', // 13
      "  fc.assert(fc.property(a, f));",
      "});",
      "const g = 1; /* a note about g, not a doc */",
      'it("after code", () => fc.assert(fc.property(a, f)));', // 17
    ].join("\n"),
    "header.test.ts": [
      "// Every tile decodes to what was encoded.",
      'import fc from "fast-check";',
      'it("round-trips", () => fc.assert(fc.property(a, f)));',
    ].join("\n"),
    "std.test.ts": "// standard: S §1\n// ref: https://x\nit('a', () => fc.assert(fc.property(a, f)));\n",
  });
  const { status, out } = run(root);
  assert.equal(status, 1, out);
  for (const [where, why] of [
    ["crates/x/src/lib\\.rs:12", "`no_doc` has no doc comment"],
    ["crates/x/src/lib\\.rs:16", "the doc comment nearest `tag_only` opens with the tag `user:`"],
    ["crates/x/src/lib\\.rs:21", 'the doc comment nearest `placeholder` holds no sentence \\("TODO\\."\\)'],
    ["fuzz/fuzz_targets/bare\\.rs:2", "the fuzz target has no doc comment"],
    ["suite\\.test\\.ts:10", "the doc comment nearest this test opens with the tag `user:`"],
    ["suite\\.test\\.ts:12", "this test has no doc comment"],
    ["suite\\.test\\.ts:13", "this test has no doc comment"],
    ["suite\\.test\\.ts:17", "this test has no doc comment"],
  ])
    assert.match(out, new RegExp(`^spec-header ${where} ${why}`, "m"), where);
  assert.equal(out.match(/^spec-header /gm).length, 8, out);
  // Every test is read once, `fc.assert(fc.property(...))` included.
  assert.match(out, / 18 tests under spec-header/);
});

test("spec-header reads only the tests the change adds", () => {
  const r = floor(
    {
      "a.test.ts": 'it("old", () => fc.assert(fc.property(a, f)));\n',
      "kept.test.ts": 'it("kept", () => fc.assert(fc.property(a, f)));\n',
    },
    {
      "kept.test.ts": 'it("kept", () => fc.assert(fc.property(a, f)));\nit("x", () => expect(1).toBe(1));\n',
      "a.test.ts": [
        'it("old", () => fc.assert(fc.property(a, f, 1)));',
        "// Every input round-trips.",
        'it("documented", () => fc.assert(fc.property(a, f)));',
        'it("bare", () => {',
        "  fc.assert(fc.property(a, f));",
        "});",
      ].join("\n"),
    },
  );
  assert.equal(r.status, 1, r.out + r.err);
  // The old test's marker line is changed, so it is read too.
  assert.match(r.out, /^spec-header a\.test\.ts:1 this test has no doc comment/m);
  assert.match(r.out, /^spec-header a\.test\.ts:4 this test has no doc comment/m);
  assert.equal(r.out.match(/^spec-header /gm).length, 2, r.out);
});

const LISTED = /^check-harness: existing tests changed since the base \(each a spec change for the user to decide, or say why it is not\): (.*)$/m;

test("lists the existing tests and models the change alters, on stderr, without changing the exit code", () => {
  const RS_TESTS = [
    "pub fn f() -> u8 { 1 }",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "    #[test]",
    "    fn one() { assert_eq!(f(), 1); }",
    "    /// Two is two.",
    "    #[test]",
    "    fn two() { assert_eq!(2, 2); }",
    "    #[test]",
    '    #[ignore = "bug: four is not ready"]',
    "    fn four() { assert_eq!(4, 4); }",
    "    #[test]",
    "    fn five() { let _ = f(); }",
    "}",
  ].join("\n");
  const TS = [
    "function expectSmall(n) {",
    "  expect(n).toBeLessThan(3);",
    "}",
    'describe("suite", () => {',
    "  const LIMIT = 1;",
    '  it("keeps", () => {',
    "    expect(1).toBe(1);",
    "  });",
    "});",
    "",
  ].join("\n");
  const SPEC = [
    "const SEED: u64 = 1;",
    "const RUNS: u32 = 8;",
    "pub fn helper() -> u64 { 1 }",
    "fn check(x: u64) -> Result<(), String> {",
    '    if x > 3 { return Err(format!("big {x}")); }',
    "    Ok(())",
    "}",
    "pub fn assert_small(x: u64) { assert!(x < 5); }",
    "#[test]",
    "fn a() { assert!(SEED + helper() > 0); }",
    "#[test]",
    "fn c() {",
    "    // note one",
    "    assert!(check(1).is_ok());",
    "}",
  ].join("\n");
  const MODEL = "pub(super) const LIMIT: u32 = 3;\npub(super) const FLOOR: u32 = 1;\npub(super) fn select(n: u32) -> u32 { n.min(LIMIT).max(FLOOR) }\n";
  const QNT = "module m {\n  // the state\n  var x: int\n  action init = x' = 0\n  invariant small = x < 3\n}\n";
  const r = floor(
    {
      "crates/x/src/lib.rs": RS_TESTS,
      "crates/x/tests/spec.rs": SPEC,
      "crates/x/src/walk_tests/expectation.rs": MODEL,
      "a.test.ts": TS,
      "gone.test.ts": 'it("removed", () => expect(1).toBe(1));\n',
      // Long enough for git to pair the rename below.
      "old_name.test.ts": `${"// a line git compares\n".repeat(20)}it("moved", () => expect(1).toBe(1));\nconst K = 1;\n`,
      "m/model.qnt": QNT,
      "m/model.one.jsonl": '{"seed":1}\n{"step":1}\n',
      "m/other.one.jsonl": '{"step":1}\n',
      "src/code.ts": "export const x = 1;\n",
      "scripts/check-harness.test.mjs": "// its own test\n",
      // A trace git would show as binary is read as text.
      ".gitattributes": "m/model.one.jsonl -diff\n",
    },
    {
      "crates/x/src/lib.rs": RS_TESTS.replace("-> u8 { 1 }", "-> u8 { 2 }")
        .replace("use super::*;", "use super::f;")
        .replace("assert_eq!(f(), 1)", "assert_eq!(f(), 2)")
        .replace("/// Two is two.", "/// Two equals two.")
        .replace('    #[ignore = "bug: four is not ready"]\n', "")
        .replace("let _ = f();", "let _ = f() + 1;")
        .replace("\n}", "\n    #[test]\n    fn three() { assert_eq!(3, 3); }\n}"),
      "crates/x/tests/spec.rs": SPEC.replace("= 1;", "= 2;")
        .replace("= 8;", "= 9;")
        .replace("{ 1 }", "{ 2 }")
        .replace("x > 3", "x > 4")
        .replace("x < 5", "x < 6")
        .replace("note one", "note two"),
      "crates/x/src/walk_tests/expectation.rs": MODEL.replace("= 3;", "= 4;").replace("= 1;", "= 0;").replace("n.min", "n.max"),
      "a.test.ts": TS.replace("toBe(1)", "toBe(2)").replace("LessThan(3)", "LessThan(4)").replace("LIMIT = 1", "LIMIT = 2"),
      "gone.test.ts": null,
      "fresh.test.ts": 'it("added", () => expect(1).toBe(1));\n',
      "m/model.qnt": QNT.replace("x < 3", "x < 4").replace("the state", "the counter"),
      "m/model.one.jsonl": '{"seed":1}\n{"step":2}\n',
      "m/other.one.jsonl": '{"step":2}\n',
      "src/code.ts": "export const x = 2;\n",
      "scripts/check-harness.test.mjs": "// its own test, changed\n",
    },
    (git, write) => {
      for (const [k, v] of [
        ["color.diff", "always"],
        ["diff.noprefix", "true"],
        ["diff.srcPrefix", "x/"],
        ["diff.external", "true"],
      ])
        git("config", k, v);
      git("mv", "old_name.test.ts", "new_name.test.ts");
      write(
        "new_name.test.ts",
        `${"// a line git compares\n".repeat(20)}it("moved", () => expect(1).toBe(2));\nconst K = 1;\n`,
      );
    },
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /existing tests changed since/);
  const listed = LISTED.exec(r.err)?.[1].split(", ");
  // Left out: a comment (two, c, the model's first line), code outside test
  // code (f), an import, a constant and a helper without an expectation
  // (SEED, helper), a line of a suite outside its tests (LIMIT).
  assert.deepEqual(listed?.sort(), [
    "a.test.ts:2",
    "a.test.ts::suite > keeps",
    "crates/x/src/lib.rs::five",
    "crates/x/src/lib.rs::four",
    "crates/x/src/lib.rs::one",
    "crates/x/src/walk_tests/expectation.rs:1",
    "crates/x/src/walk_tests/expectation.rs::select",
    "crates/x/tests/spec.rs::assert_small",
    "crates/x/tests/spec.rs::check",
    "gone.test.ts::removed",
    "m/model.one.jsonl",
    "m/model.qnt::small",
    "new_name.test.ts::moved",
  ]);
  assert.match(r.out, /, 13 existing tests changed\)/);
});

test("lists nothing under --all, without a base, or for a change that only adds", () => {
  const altered = (root, write) =>
    write("a.test.ts", 'it("a", () => expect(1).toBe(2));\n');
  const all = repo({ "a.test.ts": 'it("a", () => expect(1).toBe(1));\n' });
  altered(all.root, all.write);
  const underAll = run(all.root);
  assert.equal(underAll.status, 0, underAll.out + underAll.err);
  assert.doesNotMatch(underAll.err + underAll.out, /existing tests changed/);

  const none = repo({ "a.test.ts": 'it("a", () => expect(1).toBe(1));\n' });
  none.git("branch", "-q", "-m", "main", "trunk");
  altered(none.root, none.write);
  const noBase = runScoped(none.root);
  assert.equal(noBase.status, 0, noBase.out + noBase.err);
  assert.doesNotMatch(noBase.err + noBase.out, /existing tests changed/);

  const adds = floor(
    { "a.test.ts": 'it("a", () => expect(1).toBe(1));\n' },
    { "a.test.ts": 'it("a", () => expect(1).toBe(1));\nit("b", () => expect(2).toBe(2));\n' },
  );
  assert.equal(adds.status, 0, adds.out + adds.err);
  assert.equal(adds.err, "");
  assert.match(adds.out, /, 0 existing tests changed\)/);
});

test("user-label rejects a `user:` label on a line the change adds, not prose, a parameter or another tag", () => {
  const r = floor(
    {
      "a.rs": "//! user: old-rule-name\nfn a() {}\n",
      "b.test.ts": 'it("x", () => expect(1).toBe(1));\n',
    },
    {
      "a.rs": [
        "//! user: old-rule-name", // 1: unchanged
        "fn a() {}",
        "/// user: bad-data-never-crashes.", // 3
        "//! - user: a-b: and user: c-d", // 4: one finding for the line
        "// The rule holds (user: drape-line-caps-whole).", // 5
        "// It checks this and user: settled-drape-sources-stable", // 6
        '        "user: settled-no-hole-no-double: {c:?} is drawn twice"', // 7
        "fn f(user: u32, other: user_id) {}",
      ].join("\n"),
      "b.test.ts": [
        'it("x", () => expect(1).toBe(1));',
        "  // user: optimization-preserves-result", // 2
        'const s = "check with the user: tile-404 https://t.test/{z}.pbf";',
        "// Ask the user: tile-404 may be a typo.",
        "// standard: maplibre-style-spec layers",
        "// ref: some-kebab-name",
        "// a superuser: root-only, an end-user: power-user",
        "function greet(user: string, { user: name }: Opts) {}",
        "// a `user:` tag, `user: <rule>`",
        "  // the old one, or user: within-budget-or-nothing-evictable", // 10
        "// the brand user: a-b and the color user: c-d",
      ].join("\n"),
      "c.qnt": "  // user: drawn-area-kept-until-replaced, handover-needs-constructed",
      "notes.md": "user: prose-in-docs is not a source file\n",
      // Its own tests hold labels as fixtures.
      "scripts/check-harness.test.mjs": readFileSync(
        join(dirname(SCRIPT), "check-harness.test.mjs"),
        "utf8",
      ),
    },
  );
  assert.equal(r.status, 1, r.out + r.err);
  for (const where of ["a\\.rs:3", "a\\.rs:4", "a\\.rs:5", "a\\.rs:6", "a\\.rs:7", "b\\.test\\.ts:2", "b\\.test\\.ts:10", "c\\.qnt:1"])
    assert.match(r.out, new RegExp(`^user-label ${where} \`user: [a-z-]+\` names a rule of user-spec\\.md, which was removed, so it points to no file: state the behaviour in the test's name or the first sentence of its doc comment`, "m"), where);
  assert.match(r.out, /^user-label a\.rs:4 `user: a-b` /m);
  assert.equal(r.out.match(/^user-label /gm).length, 8, r.out);
  // Every added line is read: 6 in a.rs, 10 in b.test.ts, 1 in c.qnt.
  assert.match(r.out, /, 17 lines under user-label,/);
});

test("user-label reads every line under --all", () => {
  const { root } = repo({ "a.rs": "fn a() {}\n// user: old-rule-name\n" });
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^user-label a\.rs:2 `user: old-rule-name` /m);
  assert.equal(r.out.match(/^user-label /gm).length, 1, r.out);
});

test("the list exits 2 on a diff header it cannot read", () => {
  // Only the list reads a deleted file's diff.
  const r = floor({ 'q"gone.test.ts': 'it("a", () => expect(1).toBe(1));\n', "b.test.ts": TS3 }, {
    'q"gone.test.ts': null,
    "b.test.ts": `${TS3}\nit("c", () => expect(3).toBe(3));\n`,
  });
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.err, /cannot read the diff header "--- "a\/q/);
});
