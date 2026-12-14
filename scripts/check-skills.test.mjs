// node --test scripts/check-skills.test.mjs
//
// Faults planted by hand in check-skills.mjs, each caught by a case here:
// a section prefix that always matches, links read inside code (twice),
// the AGENTS.md listing, the description limit, the name comparison, the
// package `files` check and the `test: none` opt-out skipped, table rows not
// taken as sections, references broken over two lines not matched, a missing
// file not reported, links not counted, links of a published skill resolved
// through the symlink, a missing skills/ directory or a broken symlink or an
// invalid package.json crashing the script, indented / tilde / longer fences
// read as text, nested or non-JS scripts skipped, untracked section targets
// not found, a non-list `files` crashing the script, a plain mention taken
// as an AGENTS.md link, quoted YAML values, a broken script symlink crashing
// the script, `skills/<other>` taken as packing every skill.
//
// Faults planted by hand in the script-test walk and the nothing-checked
// exits, each with the test that caught it:
//   a tool error exiting 1, git's stderr not piped, the zero-count guard
//     never exiting, links or references not guarded, no `test:scripts` glob
//     accepted                                 exits 2 when an input yields
//   skill directories not walked               script-test ... has tool.test.mjs
//                                              beside it, but (no skills glob)
//   glob roots not walked                      script-test ... scripts/tool.mjs
//   a missing glob root not skipped            every case (exception, exit 2)
//   quotes kept on globs, `**` not recursive, subdirectories, node_modules or
//     test files walked as scripts, a test beside ignored, the opt-out
//     ignored, scripts not counted             passes skills that follow ...
//   `*` crossing `/`, any test beside accepted, the "does not run it"
//     message lost                             script-test ... scripts/sub/x.mjs
//   the "outside the directories" message lost script-test ... compose.sh
//   the executable bit ignored                 script-test finds an executable
//   the opt-out accepted without a reason      script-test ... tool.sh (# test:
//                                              none,)
// Not caught, and equivalent: `.` left unescaped in a glob (a test path
// always has its dots where the glob does).
//   the glob set replaced by the pattern       script-test: a test the globs
//                                              skip in a dot directory
//   files judged at the path reached, not the real one; the link hint
//     dropped                                  script-test: a published
//                                              skill's test ... / script ...
//   a missing test judged by the glob set      script-test fails: tool.sh:1
//                                              has no tool.test.mjs (and 6 more)
//
// Faults planted by hand in the fault-list rule, each with the test that
// caught it:
//   the rule removed                         script-test ... opens with no
//                                            fault list (both cases)
//   the whole file searched, not its opening comments
//                                            script-test ... lib/a.test.mjs
//   a shebang line ending the block, a comment-only file losing its last
//     line, a test pnpm test:scripts does not run held to the rule, the
//     tests not counted                      passes skills that follow ...
//
// Faults planted by hand in the link-fragment and trigger checks, each with
// the test that caught it:
//   fragments not checked                    skill-link fails: #old-name
//   same-file `#x` links skipped             skill-link fails: #nope
//   headings inside a code fence counted     skill-link fails: #install
//   repeats not suffixed / suffix from 0     accepts the anchors GitHub gives
//   no lower-casing, punctuation kept,       accepts the anchors GitHub gives
//     spaces not turned into `-`, closing
//     `#`s kept, link / image / HTML tag /
//     `_emphasis_` markup kept
//   anchors compared ignoring case           skill-link fails: #Base
//   fragment not percent-decoded             accepts the anchors GitHub gives
//   a malformed escape crashing the script   skill-link fails: #100%
//   a fragment on a missing target read      skill-link fails: gone.md#x
//   fragments on non-Markdown files checked  passes skills that follow ...
//   fragments not counted                    passes skills that follow ...
//   trigger always found                     skill-trigger fails: no "Use
//   trigger matched ignoring case            skill-trigger fails: do not use
//   "whenever", "after" or "before" dropped  skill-trigger accepts ...
//   the description's line fixed at 3        skill-trigger fails: SKILL.md:4
//
// The anchors in "accepts the anchors GitHub gives" are GitHub's: each
// heading rendered by `gh api -X POST /markdown -f mode=gfm`, its text
// slugged by github-slugger 2.0.0. The script's character class equals
// github-slugger's on every code point Unicode 13 (its table) assigns.
// ref: https://github.com/Flet/github-slugger
//
// Faults planted by hand in the size check, each with the test that caught
// it:
//   the limit off by one (`>`), the frontmatter counted, a last line
//     without a newline not counted, the finding's line not offset by the
//     frontmatter, every Markdown file held to the limit, the largest
//     body not reported                     skill-size counts the SKILL.md
//                                           body after the frontmatter
//   published skills skipped, a published skill also checked at its
//     package path                          skill-size checks a published
//                                           skill once
//   a SKILL.md without frontmatter skipped or read as all frontmatter, its
//     finding saying "after the frontmatter"
//                                           skill-size counts a SKILL.md
//                                           without frontmatter whole
//   a closing `---` with trailing spaces not ending the frontmatter (it
//     ran on to a later `---` rule)         skill-size ends the frontmatter
//                                           at a closing --- with trailing
//                                           spaces
//   trailing spaces or tabs refused on the opening or closing `---`, a
//     closing `---` that ends the file refused, an empty body counted as
//     one line                              frontmatter accepts trailing
//                                           spaces or tabs on its delimiters
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-skills.mjs");
const TEST_SCRIPTS =
  "node --test 'scripts/*.test.mjs' 'skills/*/scripts/**/*.test.mjs' '.claude/hooks/*.test.mjs'";

// A script test opens with the faults planted in what it tests.
const FAULTS = "// node --test x.test.mjs\n//\n// Faults planted by hand: none, a fixture.\nimport {} from \"node:fs\";\n";

const skill = (name, body = "# Title\n\n## A section\n\n- **A bold lead.** Text.\n") =>
  `---\nname: ${name}\ndescription: >\n  Does one thing. Use when asked.\n---\n\n${body}`;

/**
 * A git repository with two listed skills, one link and one section
 * reference (so a fixture is not rejected for having nothing to check), a
 * package.json naming the test:scripts globs, plus `files` (`null` drops a
 * default), and the script with a test beside it.
 */
function repo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "check-skills-"));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const defaults = {
    "AGENTS.md": "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md)\n",
    "package.json": JSON.stringify({ scripts: { "test:scripts": TEST_SCRIPTS } }),
    "skills/skill-a/SKILL.md": skill("skill-a"),
    "skills/skill-b/SKILL.md": skill("skill-b"),
    "skills/skill-a/references/base.md": '# Base\n\n[self](base.md) and base.md, "Base".\n',
  };
  for (const [path, text] of Object.entries({ ...defaults, ...files }))
    if (text !== null) write(path, text);
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(root, "scripts/check-skills.mjs"));
  writeFileSync(join(root, "scripts/check-skills.test.mjs"), FAULTS);
  const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  // No automatic maintenance: a commit would start it in the background, and
  // while it runs, removing .git can leave it in place without an error.
  git("config", "maintenance.auto", "false");
  git("config", "gc.auto", "0");
  git("add", "-A");
  git(
    ...["-c", "user.name=t", "-c", "user.email=t@t"],
    ...["-c", "commit.gpgsign=false", "commit", "-qm", "init"],
  );
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", ["scripts/check-skills.mjs", ...args], {
    cwd: root,
    encoding: "utf8",
  });
  rmSync(root, { recursive: true, force: true });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("passes skills that follow the rules, near misses included", () => {
  const r = run(
    repo({
      "skills/skill-a/references/more.md": "# More\n\n## Deep part\n",
      "skills/skill-b/SKILL.md": skill(
        "skill-b",
        [
          "# B",
          "",
          "| Verdict | When |",
          "| --- | --- |",
          "| Ask the user | needs a decision |",
          "",
          'See skill-a, "A section", skill-a ("A bold lead") and',
          '`references/more.md`, "Deep',
          'part" (a reference broken over two lines).',
          "Links: [more](../skill-a/references/more.md), [web](https://x.y/z#nope),",
          "an anchor [here](#b), and `![shot](./shots/a.png)` in code.",
          "Fragments: [deep](../skill-a/references/more.md#deep-part), a line",
          "[anchor](../skill-a/scripts/tool.mjs#L3), and `[x](#nope)` in code.",
          "```md",
          "![video](./video/out.mp4)",
          "```",
          "1. A step:",
          "   ```md",
          "   ![indented](./shots/b.png)",
          "   ```",
          "~~~md",
          "![tilde](./shots/c.png)",
          "~~~",
          "````md",
          "```",
          "![nested](./shots/d.png)",
          "```",
          "````",
          'A quote that is not a reference: "go ahead".',
          'A table row is a section too: skill-b, "Ask the user".',
        ].join("\n"),
      ),
      "skills/skill-a/scripts/tool.mjs": "export {};\n",
      "skills/skill-a/scripts/tool.test.mjs": FAULTS,
      "skills/skill-a/scripts/browser.mjs": "// test: none, needs Chromium\n",
      "skills/skill-a/compose.sh": "# test: none, drives ffmpeg\n",
      ".claude/hooks/hook.sh": "#!/bin/sh\n",
      // A file of comments only, its fault list on the last line.
      ".claude/hooks/hook.test.mjs": "#!/usr/bin/env node\n// Hook test.\n//\n// Faults: the pattern dropped, caught by \"asks\".",
      // A test pnpm test:scripts does not run is not held to the rule.
      "skills/skill-a/notes.test.mjs": "\n",
      "skills/skill-a/scripts/node_modules/dep/index.js": "\n",
    }),
  );
  assert.equal(r.status, 0, r.out + r.err);
  // Counts guard against a pass that checked nothing.
  assert.match(
    r.err,
    /2 skills, \d+ Markdown files, 4 links, 2 link fragments, 5 section references, 5 scripts, 3 script tests, 0 finding/,
  );
});

test("skill-link accepts the anchors GitHub gives headings", () => {
  const headings = [
    ["# Mesh / Effect (the other half) — `code` here", "mesh--effect-the-other-half--code-here"],
    ["## 1. Inspect the input", "1-inspect-the-input"],
    ["## Loading: [`url`](https://x.y) or _emphasis_ and snake_case", "loading-url-or-emphasis-and-snake_case"],
    ["## Source ↔ Layer & <b>bold</b> **strong** ~~gone~~", "source--layer--bold-strong-gone"],
    ["## Café 日本語 ②½ ① Ⅻ", "caf%C3%A9-%E6%97%A5%E6%9C%AC%E8%AA%9E---%E2%85%BB"],
    ["## Repeat", "repeat"],
    ["## Repeat", "repeat-1"],
    ["## Repeat-1", "repeat-1-1"],
    ["##   Spaced  out   ##", "spaced--out"],
    ["### Picture ![alt text](a.png) after", "picture--after"],
    ["### Deciding `applies` (on update vs. built)", "deciding-applies-on-update-vs-built"],
    ["#### A_b _c_ d_", "a_b-c-d_"],
  ];
  const r = run(
    repo({
      "skills/skill-a/references/headings.md": [
        ...headings.map(([h]) => h),
        "",
        ...headings.map(([, a]) => `[x](#${a})`),
        "[from another file](../SKILL.md#a-section)",
      ].join("\n"),
      "skills/skill-a/references/a.png": "",
    }),
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.err, / 13 link fragments,/);
});

test("skill-trigger accepts each trigger form, across a folded line", () => {
  for (const description of [
    "Use whenever asked.",
    "Does one thing. Use after a change.",
    ">\n  Does one thing; Use before\n  a release.",
    ">\n  Does one thing. Use\n  when asked.",
  ]) {
    const r = run(
      repo({
        "skills/skill-a/SKILL.md": `---\nname: skill-a\ndescription: ${description}\n---\n\n# A\n`,
      }),
    );
    assert.equal(r.status, 0, `${description}\n${r.out}${r.err}`);
  }
});

test("exits 2 without skills or on an argument", () => {
  const empty = mkdtempSync(join(tmpdir(), "check-skills-"));
  mkdirSync(join(empty, "skills"));
  mkdirSync(join(empty, "scripts"));
  copyFileSync(SCRIPT, join(empty, "scripts/check-skills.mjs"));
  execFileSync("git", ["init", "-q"], { cwd: empty });
  assert.equal(run(empty).status, 2);
  const none = mkdtempSync(join(tmpdir(), "check-skills-"));
  mkdirSync(join(none, "scripts"));
  copyFileSync(SCRIPT, join(none, "scripts/check-skills.mjs"));
  execFileSync("git", ["init", "-q"], { cwd: none });
  assert.equal(run(none).status, 2, "no skills/ directory");
  assert.equal(run(repo(), "--all").status, 2);
});

test("exits 2 when an input yields nothing to check, or on a tool error", () => {
  const noLinks = run(repo({ "skills/skill-a/references/base.md": 'base.md, "Base".\n' }));
  assert.equal(noLinks.status, 2, noLinks.err);
  assert.match(noLinks.err, /found no relative links/);
  const noRefs = run(repo({ "skills/skill-a/references/base.md": "# Base\n\n[self](base.md)\n" }));
  assert.equal(noRefs.status, 2, noRefs.err);
  assert.match(noRefs.err, /found no section references/);
  const noGlobs = run(repo({ "package.json": JSON.stringify({ scripts: { "test:scripts": "node --test" } }) }));
  assert.equal(noGlobs.status, 2, noGlobs.err);
  assert.match(noGlobs.err, /names no \*\.test\.mjs glob/);
  const noPackage = run(repo({ "package.json": null }));
  assert.equal(noPackage.status, 2, "no package.json");
  assert.match(noPackage.err, /^check-skills: .*package\.json/m);
  const notGit = repo();
  assert.ok(notGit.startsWith(join(tmpdir(), "check-skills-")), `${notGit} is not a fixture`);
  rmSync(join(notGit, ".git"), { recursive: true });
  assert.ok(!existsSync(join(notGit, ".git")), ".git survived rmSync: the fixture is still a repository");
  const outside = run(notGit);
  assert.equal(outside.status, 2, "not a git repository");
  assert.match(outside.err, /^check-skills: /);
});

const cases = [
  [
    "skill-frontmatter",
    { "skills/skill-a/SKILL.md": skill("other-name") },
    /name "other-name" differs/,
  ],
  [
    "skill-frontmatter",
    { "skills/skill-a/SKILL.md": "# No frontmatter\n" },
    /no `---` frontmatter/,
  ],
  [
    "skill-description",
    {
      "skills/skill-a/SKILL.md": `---\nname: skill-a\ndescription: ${"x".repeat(1025)}\n---\n`,
    },
    /1025 characters/,
  ],
  [
    "skill-listed",
    { "skills/skill-c/SKILL.md": skill("skill-c") },
    /does not link skills\/skill-c\/SKILL.md/,
  ],
  [
    "skill-listed",
    {
      "skills/skill-c/SKILL.md": skill("skill-c"),
      "AGENTS.md":
        "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) mentions `skills/skill-c/SKILL.md` only\n",
    },
    /does not link skills\/skill-c\/SKILL.md/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "[gone](references/gone.md)\n" },
    /link target references\/gone.md/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "[renamed](references/base.md#old-name)\n" },
    /notes.md:1 #old-name is not a heading anchor of references\/base.md/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "# Notes\n\n[own](#nope)\n" },
    /notes.md:3 #nope is not a heading anchor of notes.md/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "# Notes\n\n```sh\n# install\n```\n\n[x](#install)\n" },
    /#install is not a heading anchor/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "# Notes\n\n[case](references/base.md#Base)\n" },
    /#Base is not a heading anchor/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "# Notes\n\n[bad escape](#100%)\n" },
    /#100% is not a heading anchor/,
  ],
  [
    "skill-link",
    { "skills/skill-a/notes.md": "[gone](references/gone.md#x)\n" },
    /link target references\/gone.md does not exist/,
  ],
  [
    "skill-trigger",
    {
      "skills/skill-a/SKILL.md":
        "---\nname: skill-a\nlicense: MIT\ndescription: Does one thing well.\n---\n",
    },
    /SKILL.md:4 description has no "Use when"/,
  ],
  [
    "skill-trigger",
    {
      "skills/skill-a/SKILL.md":
        "---\nname: skill-a\ndescription: Does one thing; do not use when asked.\n---\n",
    },
    /SKILL.md:3 description has no "Use when"/,
  ],
  [
    "skill-section",
    { "skills/skill-a/notes.md": 'See skill-b, "Renamed heading".\n' },
    /"Renamed heading" is not a heading/,
  ],
  [
    "skill-section",
    { "skills/skill-a/notes.md": 'See missing.md, "Anything here".\n' },
    /cannot find the file missing.md/,
  ],
  [
    "script-test",
    { "skills/skill-a/scripts/tool.sh": "#!/bin/sh\n" },
    /tool.sh:1 has no tool.test.mjs/,
  ],
  [
    "script-test",
    { "skills/skill-a/scripts/tool.py": "print(1)\n" },
    /tool.py:1 has no tool.test.mjs/,
  ],
  [
    "script-test",
    { "skills/skill-a/scripts/lib/util.mjs": "export {};\n" },
    /scripts\/lib\/util.mjs:1 has no util.test.mjs/,
  ],
  [
    "script-test",
    { "skills/skill-a/compose.sh": "ffmpeg\n" },
    /skill-a\/compose.sh:1 is outside the directories pnpm test:scripts runs tests from/,
  ],
  [
    "script-test",
    { "skills/skill-a/compose.sh": "ffmpeg\n", "skills/skill-a/compose.test.mjs": FAULTS },
    /skill-a\/compose.sh:1 has compose.test.mjs beside it, but pnpm test:scripts/,
  ],
  [
    "script-test",
    { "scripts/tool.mjs": "export {};\n" },
    /^script-test scripts\/tool.mjs:1 has no tool.test.mjs/m,
  ],
  [
    "script-test",
    { "scripts/sub/x.mjs": "export {};\n", "scripts/sub/x.test.mjs": FAULTS },
    /scripts\/sub\/x.mjs:1 has x.test.mjs beside it, but/,
  ],
  [
    "script-test",
    { "skills/skill-a/scripts/tool.sh": "# test: none,\n" },
    /tool.sh:1 has no tool.test.mjs/,
  ],
  [
    "script-test",
    {
      "package.json": JSON.stringify({
        scripts: { "test:scripts": "node --test 'scripts/*.test.mjs'" },
      }),
      "skills/skill-a/scripts/tool.mjs": "export {};\n",
      "skills/skill-a/scripts/tool.test.mjs": FAULTS,
    },
    /skills\/skill-a\/scripts\/tool.mjs:1 has tool.test.mjs beside it, but/,
  ],
  [
    "script-test",
    { ".claude/hooks/hook.sh": "#!/bin/sh\n" },
    /\.claude\/hooks\/hook.sh:1 has no hook.test.mjs/,
  ],
  [
    "script-test",
    { "scripts/tool.mjs": "export {};\n", "scripts/tool.test.mjs": "// node --test scripts/tool.test.mjs\n" },
    /^script-test scripts\/tool.test.mjs:1 opens with no fault list/m,
  ],
  [
    "script-test",
    {
      "skills/skill-a/scripts/lib/a.test.mjs":
        '// A test.\nimport { test } from "node:test";\n// Faults planted by hand: one.\n',
    },
    /^script-test skills\/skill-a\/scripts\/lib\/a.test.mjs:1 opens with no fault list/m,
  ],
];
for (const [check, files, message] of cases) {
  test(`${check} fails: ${message.source}`, () => {
    const r = run(repo(files));
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, new RegExp(`^${check} `, "m"));
    assert.match(r.out, message);
  });
}

test("script-test finds an executable without an extension", () => {
  const root = repo({ "skills/skill-a/scripts/run": "#!/bin/sh\n", "skills/skill-a/notes.txt": "text\n" });
  chmodSync(join(root, "skills/skill-a/scripts/run"), 0o755);
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.equal(r.out, "script-test skills/skill-a/scripts/run:1 has no run.test.mjs beside it (run by pnpm test:scripts); add one, or state \"test: none, <why>\" in the script\n");
});

test("skill-published fails when the package does not pack skills", () => {
  const root = repo({
    "pkg/package.json": JSON.stringify({ files: ["dist"] }),
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^skill-published pkg\/package.json:1 "files" does not list "skills"/m);
});

test("skill-link resolves a published skill's links from the package", () => {
  const root = repo({
    "pkg/package.json": JSON.stringify({ files: ["skills"] }),
    "pkg/skills/skill-p/SKILL.md": skill(
      "skill-p",
      "# P\n\n[own](references/x.md) [other](../skill-a/SKILL.md)\n",
    ),
    "pkg/skills/skill-p/references/x.md": "# X\n",
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^skill-link skills\/skill-p\/SKILL.md:\d+ link target ..\/skill-a\/SKILL.md/m);
  assert.doesNotMatch(r.out, /references\/x.md/);
});

test("reports a broken symlink and an invalid package.json instead of crashing", () => {
  const root = repo({
    "pkg/package.json": "{ not json",
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  symlinkSync("../gone", join(root, "skills/skill-a/broken.md"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^skill-published pkg\/package.json:1 is not valid JSON/m);
  assert.match(r.out, /^skill-link skills\/skill-a\/broken.md:1 is a broken symlink/m);
});

test("skill-published reports a files field that is not a list", () => {
  const root = repo({
    "pkg/package.json": JSON.stringify({ files: "skills" }),
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^skill-published pkg\/package.json:1 "files" does not list "skills"/m);
});

test("reads quoted frontmatter values and skips broken script symlinks", () => {
  const root = repo({
    "skills/skill-a/SKILL.md":
      '---\nname: "skill-a"\ndescription: "Does one thing. Use when asked."\n---\n\n# A\n',
  });
  mkdirSync(join(root, "skills/skill-a/scripts"));
  symlinkSync("../../gone.mjs", join(root, "skills/skill-a/scripts/tool.mjs"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.equal(r.out, "skill-link skills/skill-a/scripts/tool.mjs:1 is a broken symlink\n");
});

test("skill-published fails a files entry that packs another skill only", () => {
  const root = repo({
    "pkg/package.json": JSON.stringify({ files: ["skills/other"] }),
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^skill-published pkg\/package.json:1/m);
});

test("skill-section finds a target that git does not track yet", () => {
  const root = repo({
    "skills/skill-b/notes.md": 'See newref.md, "Some heading".\n',
  });
  writeFileSync(join(root, "skills/skill-a/newref.md"), "# Some heading\n");
  const r = run(root);
  assert.equal(r.status, 0, r.out + r.err);
});

test("skill-published passes a packed skill and fails a misplaced one", () => {
  const packed = repo({
    "pkg/package.json": JSON.stringify({ files: ["dist", "skills"] }),
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(packed, "skills/skill-p"));
  assert.equal(run(packed).status, 0);

  const misplaced = repo({
    "pkg/docs/skill-p/SKILL.md": skill("skill-p"),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/docs/skill-p", join(misplaced, "skills/skill-p"));
  const r = run(misplaced);
  assert.equal(r.status, 1);
  assert.match(r.out, /a published skill lives in <package>\/skills\/skill-p/);
});

test("script-test: a published skill's test is not run through the symlink", () => {
  const files = {
    "pkg/package.json": JSON.stringify({ files: ["skills"] }),
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "pkg/skills/skill-p/scripts/tool.mjs": "export {};\n",
    "pkg/skills/skill-p/scripts/tool.test.mjs": FAULTS,
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  };
  const linked = repo(files);
  symlinkSync("../pkg/skills/skill-p", join(linked, "skills/skill-p"));
  const r = run(linked);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(
    r.out,
    /^script-test pkg\/skills\/skill-p\/scripts\/tool\.mjs:1 has tool\.test\.mjs beside it, but pnpm test:scripts .* does not run it \(reached as skills\/skill-p\/scripts\/tool\.mjs through a symbolic link, .*names pkg\/skills\/skill-p\/scripts\/tool\.test\.mjs\)/m,
  );
  // A glob that names the real path runs it.
  const named = repo({
    ...files,
    "package.json": JSON.stringify({ scripts: { "test:scripts": `${TEST_SCRIPTS} 'pkg/skills/*/scripts/*.test.mjs'` } }),
  });
  symlinkSync("../pkg/skills/skill-p", join(named, "skills/skill-p"));
  const ok = run(named);
  assert.equal(ok.status, 0, ok.out + ok.err);
});

test("script-test: a published skill's script without a test names the link", () => {
  const root = repo({
    "pkg/package.json": JSON.stringify({ files: ["skills"] }),
    "pkg/skills/skill-p/SKILL.md": skill("skill-p"),
    "pkg/skills/skill-p/scripts/tool.mjs": "export {};\n",
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^script-test pkg\/skills\/skill-p\/scripts\/tool\.mjs:1 is outside the directories .*\(reached as skills\/skill-p\/scripts\/tool\.mjs through a symbolic link/m);
});

/** A SKILL.md whose body after the frontmatter (5 lines) has `n` lines. */
const sized = (name, n, end = "\n") =>
  skill(name, `${"line\n".repeat(n - 2)}line${end}`);
const sizeFinding = (file, line, n) =>
  `skill-size ${file}:${line} body is ${n} lines after the frontmatter (keep it under 500); move detail read only in some cases into references/ files that SKILL.md links\n`;

test("skill-size counts the SKILL.md body after the frontmatter: 499 lines pass, 500 fail", () => {
  for (const end of ["\n", ""]) {
    const ok = run(
      repo({
        // 504 lines with the frontmatter.
        "skills/skill-b/SKILL.md": sized("skill-b", 499, end),
        // The budget is SKILL.md's alone.
        "skills/skill-a/references/long.md": "text\n".repeat(600),
      }),
    );
    assert.equal(ok.status, 0, JSON.stringify(end) + ok.out + ok.err);
    assert.match(
      ok.err,
      /; largest SKILL.md body 499 lines \(skills\/skill-b\/SKILL.md\)$/m,
      JSON.stringify(end),
    );
    const r = run(repo({ "skills/skill-a/SKILL.md": sized("skill-a", 500, end) }));
    assert.equal(r.status, 1, JSON.stringify(end) + r.out + r.err);
    // Line 505 is the body's 500th line.
    assert.equal(r.out, sizeFinding("skills/skill-a/SKILL.md", 505, 500), JSON.stringify(end));
  }
});

test("skill-size checks a published skill once, through its symlink", () => {
  const root = repo({
    "pkg/package.json": JSON.stringify({ files: ["skills"] }),
    "pkg/skills/skill-p/SKILL.md": sized("skill-p", 500),
    "AGENTS.md":
      "[a](skills/skill-a/SKILL.md) [b](skills/skill-b/SKILL.md) [p](skills/skill-p/SKILL.md)\n",
  });
  symlinkSync("../pkg/skills/skill-p", join(root, "skills/skill-p"));
  const r = run(root);
  assert.equal(r.status, 1, r.out + r.err);
  assert.equal(r.out, sizeFinding("skills/skill-p/SKILL.md", 505, 500));
});

test("skill-size counts a SKILL.md without frontmatter whole", () => {
  const missing = "skill-frontmatter skills/skill-a/SKILL.md:1 has no `---` frontmatter\n";
  const at = (n) => run(repo({ "skills/skill-a/SKILL.md": "line\n".repeat(n) }));
  const ok = at(499);
  assert.equal(ok.status, 1, ok.out + ok.err);
  assert.equal(ok.out, missing);
  const over = at(500);
  assert.equal(over.status, 1, over.out + over.err);
  assert.equal(
    over.out,
    "skill-size skills/skill-a/SKILL.md:500 has no frontmatter, so all 500 lines count as the body (keep it under 500); move detail read only in some cases into references/ files that SKILL.md links\n" +
      missing,
  );
});

test("skill-size ends the frontmatter at a closing --- with trailing spaces, not at a later rule", () => {
  const body = ["", "# A", "", "Intro.", "---", ...Array(495).fill("line"), ""].join("\n");
  const r = run(
    repo({
      "skills/skill-a/SKILL.md": `---\nname: skill-a\ndescription: >\n  Does one thing. Use when asked.\n--- \n${body}`,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.equal(r.out, sizeFinding("skills/skill-a/SKILL.md", 505, 500));
});

test("frontmatter accepts trailing spaces or tabs on its delimiters and a closing --- that ends the file", () => {
  const delimiters = run(
    repo({
      "skills/skill-a/SKILL.md":
        "--- \nname: skill-a\ndescription: Does one thing. Use when asked.\n---\t\n\n# A\n",
    }),
  );
  assert.equal(delimiters.status, 0, delimiters.out + delimiters.err);
  const endOfFile = (name) => `---\nname: ${name}\ndescription: Does one thing. Use when asked.\n---`;
  const empty = run(
    repo({
      "skills/skill-a/SKILL.md": endOfFile("skill-a"),
      "skills/skill-b/SKILL.md": endOfFile("skill-b"),
    }),
  );
  assert.equal(empty.status, 0, empty.out + empty.err);
  assert.match(empty.err, /; largest SKILL.md body 0 lines \(skills\/skill-a\/SKILL.md\)$/m);
});

test("script-test: a test the globs skip in a dot directory is not run", () => {
  const r = run(
    repo({
      "skills/skill-a/scripts/.gen/tool.mjs": "export {};\n",
      "skills/skill-a/scripts/.gen/tool.test.mjs": FAULTS,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^script-test skills\/skill-a\/scripts\/\.gen\/tool\.mjs:1 has tool\.test\.mjs beside it, but pnpm test:scripts .* does not run it;/m);
});
