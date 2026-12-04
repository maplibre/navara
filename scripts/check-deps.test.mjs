// node --test scripts/check-deps.test.mjs
//
// Faults planted by hand in check-deps.mjs, one per copy of the script,
// grouped by check, each caught here (the test named where several could
// be). The list of new dependencies, the renamed checks and the faults whose
// test the list rewrote were planted again together: 71 faults, all caught.
//
// The list of dependencies new since the base
//   By "a change adding only new dependencies exits 0 and lists each kind
//   once, at its first place": a kind not collected (npm, crate, action, a
//   Docker image, tool, install-scripts from allowBuilds or from
//   onlyBuiltDependencies, release-age-exempt, a package extension),
//   allowBuilds false listed, the base's manifests ignored for a package
//   extension, the dedupe dropped, the last place kept, a dedupe by name
//   only (install-scripts:leftpad hidden by npm:leftpad), files read
//   unsorted (an untracked file first), the list changing the exit code.
//   By "dependencies the base had are not listed, ...": base packages,
//   crates, actions, tools or crates installed as tools listed, the base's
//   allowBuilds or onlyBuiltDependencies not counted as an allowance, its
//   exemptions or package extension names ignored, an empty list printed.
//   By "nothing is listed under --all or without a base": a list without a
//   base or under --all, the --all and the no-base wording. By "passes a
//   change that adds only pinned or own dependencies, ...": the count left
//   out of the summary, the list printed on stdout.
// dep-source
//   Not reported (npm or crates) or named otherwise, by "dep-source: an own
//   package or crate that now comes from a registry is reported".
// dep-readable
//   A package.yaml not reported or named otherwise, by "dep-readable: a
//   package.yaml manifest is reported"; a Cargo.toml, tool or
//   pnpm-workspace.yaml finding named otherwise, by "fail closed: a header
//   it cannot read", "an install-action step whose tools it cannot read is
//   reported" and "pnpm config it cannot read is reported: ..."; an
//   unchanged file's unreadable Cargo.toml or tool line reported, by "a
//   prerelease with a hyphen is an exact version; ...".
// build-allowed
//   Not reported or named otherwise, by "patches, overrides, package
//   extensions and build settings are checked"; reported for `false`, by
//   "dangerouslyAllowAllBuilds: false is not a finding".
// action-pinned
//   action refs not checked for a SHA, local actions checked or not counted,
//   the tag comment unchecked or satisfied by a bare `#`, Docker images,
//   flow-mapping `uses:`, composite actions outside .github skipped.
//   Images, by "an image is read only where GitHub Actions takes one ...": a
//   service's image or flow map, a docker action's runs.image or a flow
//   container's image not read, a local Dockerfile taken as an image; by
//   "fail closed: a short container image" and "flow-mapping uses and
//   container images ...": a job's container string or container.image not
//   read. `uses:`, by "a workflow's `uses:` is read in every form ...": a
//   flow list item or a flow value not read, a block scalar's text read as
//   a flow value, a quoted key in a flow map not read, an unreadable value
//   not reported; the tag taken as present, by "an action pinned to a SHA
//   without its tag ...".
// release-age
//   the threshold ignored, a deleted pnpm-workspace.yaml passing.
// dep-pinned
//   a caret range accepted, git crates accepted, changed specs ignored,
//   patches and path patches skipped, overrides unchecked, a path outside
//   the checkout counted as crates.io, a hyphenated prerelease rejected.
// What counts as the repository's own or as used at the base
//   Workspace specs, path or workspace crates checked; "new" decided per
//   manifest, by "a package the repository already uses elsewhere is not
//   new"; file: specs outside the checkout or to a tarball counted as own,
//   by "file: specs outside the checkout or to a tarball ..."; package
//   extensions found by a fixed indent, by "fail closed: shallow
//   packageExtensions"; a renamed crate read under its key, by "a renamed
//   crate is listed under its real name".
// The pnpm-workspace.yaml reader
//   A block cut at a blank line, by "allowBuilds entries after a blank or
//   comment line are read"; flow-style pnpm config passed, the entry form of
//   a block and allowBuilds' true/false unchecked, a YAML document marker
//   reported, unreadable pnpm lines ignored; a space before the colon or a
//   list at column 0 not read, by "pnpm config in another legal form is
//   read: ..."; a key given twice accepted and a list item's comment kept
//   in its name, by "pnpm-workspace.yaml is read in every form ...".
// The Cargo.toml reader
//   `[dependencies.<name>]` tables missed, dotted, quoted and dotted-quoted
//   keys, patch tables, [replace] keys, [[bin]] not ending a section, header
//   comments, comment stripping blind to quotes or escapes, strings not
//   masked, values across lines not joined or dropped at the end of the
//   file, unreadable headers and dependency lines ignored. By "a Cargo.toml
//   dependency is read in every form ...": the underscore kinds
//   (`dev_dependencies`), a dotted key at the top level, under [workspace]
//   or under [target.<cfg>] not read, a line of a multi-line string outside
//   a dependency section reported; the header of a `[dependencies.<name>]`
//   table not giving its line, by "a change adding only new dependencies
//   ..." and "crate forms: [dependencies."name"]".
// Install-time tools
//   By "install-time tools a change adds are listed and need an exact
//   version": a block scalar's lines not collected, comments read,
//   `--version` or other option values not read, `--path` installs not the
//   repository's own, git sources accepted, a variable taken as a crate,
//   `cargo +toolchain install` missed, install_crate's string, table and
//   inline version forms or min_version, `args = ["install", ...]` or a list
//   continued on the next line not read, an inexact version accepted, an
//   unreadable line of a changed file skipped. By "an install-action step
//   whose tools it cannot read ...": list items sharing one path, an
//   unreadable step, a command naming no crate or `cargo install --list`
//   reported. By both: unchanged specs re-pinned. By "install-time tools are
//   read in every form of cargo-make's TOML ...": `cargo-binstall` not read,
//   an `install_crate` table header read by its unquoted spelling, a quoted
//   `install_crate` key not read, a dotted `install_crate.<field>` accepted,
//   single-quoted `args` or names not read, an `args` list continued on the
//   next line accepted.
// The base and the exit codes
//   a bad --base accepted, --dir ignored, git failures exiting 1, a BOM or
//   CRLF kept, an unparseable or non-object package.json skipped, zero npm
//   deps, crates or uses accepted, a Cargo.toml, workflow or
//   pnpm-workspace.yaml with nothing read accepted, the line of a name's
//   first occurrence, no base accepted under CI or required under --all,
//   unchanged files not marked or changed ones marked.
// Equivalent, so not caught: core.quotePath (ls-files -z never quotes).
//
// The tools table, install-action fed by tools.mjs, and requireTool /
// require_tool, planted the same way: 29 faults, 27 caught.
//   By "install-action fed by a step that runs `node scripts/tools.mjs list`
//   ...": any ${{ }} expression, a step that does not run tools.mjs list, one
//   that does not write that output, any step id accepted (4). By "a Cargo
//   tool installed outside the table is a finding wherever it is ...":
//   tool-table only in files the change touched. By "install-time tools a
//   change adds are listed, and each one installed outside the table ...":
//   tool-table skipping an install without a version, or with one, and a git
//   install reported as tool-table. By "a tool the base had in its table is
//   not new ...": the base's table not counted where a tool is installed.
//   By "the tools table: ...": an unchanged entry listed and re-checked, an
//   entry moved from an install at the same version listed, a changed
//   version not listed, an entry's exactness unchecked, the table's
//   unreadable lines ignored, or reported in an unchanged table (6).
//   By "requireTool and require_tool: ...": JS or shell comment lines read,
//   a function definition read as a call, test files read, every file read
//   (Markdown too), an unreadable call not reported or reported in an
//   unchanged file, quotes around a shell name kept, untracked files not
//   searched, a template literal name not read (10). By "dependencies the
//   base had are not listed ...": the base's requireTool calls not read, or
//   not counted as known (2).
//   Not caught: the sort of git grep's lines dropped (git 2.54 already prints
//   them in path order, a directory's files after a file that sorts before
//   it included); a git grep failure other than "no match" taken as no
//   match (no fixture makes git grep fail once ls-files and ls-tree ran).
// Planted after the review, 8 faults, all caught: by "a fed install-action
// takes only the exact list step of its own job ...", an id of another job
// or of a later step accepted (2); by it and "install-action fed by a step
// ...", any run that mentions tools.mjs list accepted; by "exits 2 when the
// checkout declares no tool, or its root Cargo.toml has no tools table", a
// root Cargo.toml without the table accepted, the table asked for without a
// root Cargo.toml, no declaration accepted (3); by the summary lines of
// "nothing is listed under --all or without a base" and four others, the
// declarations counted in the change checks only, the counts left out (2).
// Round 2, 10 faults, all caught: by "a fed install-action is read only in
// its allowlisted shape ...", other keys on the list step, a folded or
// chomped run block, workflow- or job-level defaults, the fallback's value,
// other with: keys, a quoted fallback read with its quotes (7); by "a branch
// from before the tools table and the declarations passes ...", the table
// or the declarations asked of a branch whose base lacks them, the table
// not asked without a base (3).
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-deps.mjs");
// A base is required under CI; the tests that need that set it themselves.
delete process.env.CI;
const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

// The root Cargo.toml's dependencies, and the tools table and a declaration
// every checkout holds (check-deps exits 2 without them).
const DEPS = '[workspace.dependencies]\nserde = "1"\nlocal = { path = "crates/local" }\n';
const TABLE = '\n[workspace.metadata.tools]\nbase-tool = "1.0.0"\n';
const BASE = {
  "package.json": JSON.stringify({ devDependencies: { old: "^1.0.0" } }, null, 2),
  "web/a/package.json": JSON.stringify({ dependencies: { "@navaramap/core": "workspace:*" } }, null, 2),
  "Cargo.toml": DEPS + TABLE,
  "scripts/base.mjs": 'requireTool("base-tool", { install: "x" });\n',
  ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n  - uses: ./.github/actions/local\n`,
  "pnpm-workspace.yaml": "packages:\n  - web/**\nminimumReleaseAge: 1440\nallowBuilds:\n  kept: true\n  other: false\n",
};

/** A repository committed with BASE (`base` replacing entries, null
 * leaving one out), then `files` written over it. */
function repo(files = {}, base = {}) {
  const root = mkdtempSync(join(tmpdir(), "check-deps-"));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [p, t] of Object.entries({ ...BASE, ...base })) if (t !== null) write(p, t);
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(root, "scripts/check-deps.mjs"));
  copyFileSync(join(dirname(SCRIPT), "tools.mjs"), join(root, "scripts/tools.mjs"));
  const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git(
    ...["-c", "user.name=t", "-c", "user.email=t@t"],
    ...["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "commit", "-qm", "base"],
  );
  git("checkout", "-q", "-b", "work");
  for (const [p, t] of Object.entries(files)) write(p, t);
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", ["scripts/check-deps.mjs", ...args], { cwd: root, encoding: "utf8" });
  rmSync(root, { recursive: true, force: true });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const LIST = /^check-deps: new since the base \(each a decision for the user, navara-engine-dev references\/dependencies\.md\): (.+)$/m;
/** The line of that list, even an empty one. */
const LIST_LINE = /^check-deps: new since the base/m;
/** The dependencies a run lists as new since the base, `<kind>:<name> (<file>:<line>)`. */
const listed = (err) => LIST.exec(err)?.[1].split(", ") ?? [];
const pkg = (json) => JSON.stringify(json, null, 2);

test("passes a change that adds only pinned or own dependencies, and lists the new ones", () => {
  const r = run(
    repo({
      "web/a/package.json": pkg({ dependencies: { "@navaramap/core": "workspace:*", fresh: "1.2.3" }, devDependencies: { mine: "link:../b" } }),
      "Cargo.toml": '[workspace.dependencies]\nserde = "1"\nlocal = { path = "crates/local" }\ntokio = { version = "1", features = ["rt"] }\n' + TABLE,
      "crates/x/Cargo.toml": "[dependencies]\nlocal = { workspace = true }\n",
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n  - uses: owner/tool/sub@${SHA} # v1\n  - uses: ./.github/actions/local\n`,
    }),
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.deepEqual(listed(r.err), ["npm:fresh (web/a/package.json:4)", "crate:tokio (Cargo.toml:4)", "action:owner/tool (.github/workflows/ci.yml:3)"]);
  assert.match(r.err, /^check-deps: changes since merge base [0-9a-f]{10}, 3 new since the base, 1 table tool\(s\), 1 tool declaration\(s\), 0 finding\(s\)$/m);
});

const cases = [
  ["dep-pinned", { "web/a/package.json": pkg({ dependencies: { fresh: "^1.2.3" } }) }, /fresh@\^1\.2\.3 is not an exact version/],
  ["dep-pinned", { "Cargo.toml": '[workspace.dependencies]\nserde = "1"\nforked = { git = "https://example.com/forked" }\n' + TABLE }, /forked does not come from crates\.io/],
  ["action-pinned", { ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@v7\n` }, /ci\.yml:2 actions\/checkout@v7 is not pinned/],
  ["release-age", { "pnpm-workspace.yaml": "packages:\n  - web/**\nminimumReleaseAge: 60\n" }, /set minimumReleaseAge to at least 1440/],
  ["release-age", { "pnpm-workspace.yaml": "packages:\n  - web/**\n" }, /set minimumReleaseAge/],
];
for (const [check, files, pattern] of cases)
  test(`${check}: ${pattern.source.slice(0, 50)}`, () => {
    const r = run(repo(files));
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, new RegExp(`^${check} `, "m"));
    assert.match(r.out, pattern);
  });

// The list of dependencies new since the base: every kind, once per kind
// and name at its first place, never a finding.

test("a change adding only new dependencies exits 0 and lists each kind once, at its first place", () => {
  const digest = "d".repeat(64);
  const r = run(
    repo({
      "web/a/package.json": pkg({ dependencies: { "@navaramap/core": "workspace:*", leftpad: "1.0.0" } }),
      "web/b/package.json": pkg({ devDependencies: { leftpad: "1.0.0", old: "1.0.0" } }),
      "crates/x/Cargo.toml": '[dependencies]\nserde = "1"\nlocal = { path = "../local" }\n\n[dependencies.rand]\nversion = "0.9"\n',
      ".github/workflows/ci.yml": [
        "steps:",
        `  - uses: actions/checkout@${SHA} # v7`,
        `  - uses: evil/action@${SHA} # v1`,
        `  - uses: docker://evil/img@sha256:${digest}`,
        "  - id: tools",
        "    run: |",
        "      list=$(node scripts/tools.mjs list new-tool)",
        '      echo "list=$list" >> "$GITHUB_OUTPUT"',
        `  - uses: taiki-e/install-action@${SHA} # v2`, // 9
        "    with:",
        "      tool: ${{ steps.tools.outputs.list }}",
        "      fallback: none",
        "",
      ].join("\n"),
      "Cargo.toml": withTable(['new-tool = "1.0.0"']), // 6
      // new-tool comes again.
      "scripts/record.mjs": 'requireTool("ffmpeg", { install: "brew install ffmpeg" });\nrequireTool("new-tool", { install: "x" });\n',
      "tools/size.sh": 'require_tool brotli "brew install brotli" optional\n',
      "pnpm-workspace.yaml": [
        "packages:",
        "  - web/**",
        "minimumReleaseAge: 1440",
        "allowBuilds:",
        "  kept: true",
        "  other: true", // 6: false at the base
        "  denied: false",
        "  built: true", // 8
        "  leftpad: true", // 9: also an npm package
        "onlyBuiltDependencies:",
        "  - kept",
        "  - native-x", // 12
        "minimumReleaseAgeExclude:",
        "  - fresh-y", // 14
        "packageExtensions:",
        "  host:",
        "    dependencies:",
        "      injected: 1.0.0", // 18
        "      old: 1.0.0",
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.equal(r.out, "");
  assert.deepEqual(listed(r.err), [
    "npm:leftpad (web/a/package.json:4)",
    "crate:rand (crates/x/Cargo.toml:5)",
    "action:evil/action (.github/workflows/ci.yml:3)",
    "action:docker://evil/img (.github/workflows/ci.yml:4)",
    "action:taiki-e/install-action (.github/workflows/ci.yml:9)",
    "tool:new-tool (Cargo.toml:6)",
    "tool:ffmpeg (scripts/record.mjs:1)",
    "tool:brotli (tools/size.sh:1)",
    "install-scripts:other (pnpm-workspace.yaml:6)",
    "install-scripts:built (pnpm-workspace.yaml:8)",
    "install-scripts:leftpad (pnpm-workspace.yaml:9)",
    "install-scripts:native-x (pnpm-workspace.yaml:12)",
    "release-age-exempt:fresh-y (pnpm-workspace.yaml:14)",
    "npm:injected (pnpm-workspace.yaml:18)",
  ]);
  assert.match(r.err, /, 14 new since the base, 1 table tool\(s\), 4 tool declaration\(s\), 0 finding\(s\)$/m);
});

test("dependencies the base had are not listed, wherever the change uses them", () => {
  const ws = (lines) => ["packages:", "  - web/**", "minimumReleaseAge: 1440", ...lines, ""].join("\n");
  const r = run(
    repo(
      {
        "web/b/package.json": pkg({ devDependencies: { old: "1.0.0" } }),
        "crates/x/Cargo.toml": '[dependencies]\nserde = "1"\n',
        ".github/workflows/other.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n`,
        // A tool the base installed at this version moves into the table; one
        // stays there unchanged.
        "Makefile.toml": "[tasks.changelog]\nscript = ['node scripts/tools.mjs install git-cliff']\n",
        "Cargo.toml": withTable(['git-cliff = "1.0.0"', 'kept-tool = "1.0.0"']),
        // Required: a tool the base required, installed, had in its table, or had as a crate.
        "scripts/b.mjs": ["ffmpeg", "git-cliff", "kept-tool", "serde"].map((n) => `requireTool("${n}", { install: "x" });`).join("\n"),
        "tools/b.sh": "require_tool ffmpeg x\nrequire_tool serde x\n",
        "pnpm-workspace.yaml": ws([
          "allowBuilds:",
          "  built: true", // the base allowed it in onlyBuiltDependencies
          "  kept: true",
          "onlyBuiltDependencies:",
          "  - kept", // the base allowed it in allowBuilds
          "minimumReleaseAgeExclude:",
          "  - exempt",
          "packageExtensions:",
          "  host:",
          "    dependencies:",
          "      injected: 1.0.1", // a package extension the base had, bumped
          "      old: 1.0.0",
        ]),
      },
      {
        "Makefile.toml": '[tasks.changelog]\ninstall_crate = { crate_name = "git-cliff", version = "1.0.0" }\n',
        "Cargo.toml": withTable(['kept-tool = "1.0.0"']),
        "scripts/a.mjs": 'requireTool("ffmpeg", { install: "x" });\n',
        "pnpm-workspace.yaml": ws([
          "allowBuilds:",
          "  kept: true",
          "onlyBuiltDependencies:",
          "  - built",
          "minimumReleaseAgeExclude:",
          "  - exempt",
          "packageExtensions:",
          "  host:",
          "    dependencies:",
          "      injected: 1.0.0",
        ]),
      },
    ),
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.doesNotMatch(r.err, LIST_LINE);
  assert.match(r.err, /changes since merge base [0-9a-f]{10}, 0 new since the base, 2 table tool\(s\), 8 tool declaration\(s\), 0 finding\(s\)$/m);
});

test("nothing is listed under --all or without a base", () => {
  const files = { "web/a/package.json": pkg({ devDependencies: { leftpad: "1.0.0" } }), "pnpm-workspace.yaml": BASE["pnpm-workspace.yaml"].replace("kept: true", "kept: true\n  fresh: true") };
  const all = run(repo(files), "--all");
  assert.equal(all.status, 1, all.out + all.err);
  assert.match(all.out, /^dep-pinned package\.json:\d+ old@\^1\.0\.0/m);
  assert.doesNotMatch(all.err, LIST_LINE);
  assert.match(all.err, /^check-deps: every dependency checked \(--all\), 1 table tool\(s\), 1 tool declaration\(s\), 1 finding\(s\)$/m);
  const none = runWith(repo(files), { noBase: true });
  assert.equal(none.status, 0, none.out + none.err);
  assert.doesNotMatch(none.err, LIST_LINE);
  assert.match(none.err, /^check-deps: no base found: added dependencies NOT checked, repository-wide checks only, 1 table tool\(s\), 1 tool declaration\(s\), 0 finding\(s\)$/m);
});

test("exits 2 on an unknown option", () => {
  assert.equal(run(repo(), "--nope").status, 2);
});

// Dotted keys, non-ASCII paths, blocks with blank lines, changed sources
// and the other pnpm settings.

test("dotted Cargo keys are read", () => {
  const r = run(repo({ "crates/x/Cargo.toml": '[dependencies]\nevil.git = "https://example.com/evil"\n' }));
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-pinned crates\/x\/Cargo\.toml:2 evil does not come from crates\.io/m);
  assert.deepEqual(listed(r.err), ["crate:evil (crates/x/Cargo.toml:2)"]);
});

test("non-ASCII paths are checked", () => {
  const r = run(repo({ ".github/workflows/é.yml": "steps:\n  - uses: evil/act@v1\n" }));
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^action-pinned \.github\/workflows\/é\.yml:2 /m);
});

test("allowBuilds entries after a blank or comment line are read", () => {
  const r = run(
    repo({ "pnpm-workspace.yaml": "minimumReleaseAge: 1440\nallowBuilds:\n  kept: true\n\n# native\n  native: true\nother: 1\n" }),
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.deepEqual(listed(r.err), ["install-scripts:native (pnpm-workspace.yaml:6)"]);
});

test("a package the repository already uses elsewhere is not new", () => {
  const r = run(repo({ "web/b/package.json": pkg({ devDependencies: { old: "1.0.0" } }) }));
  assert.equal(r.status, 0, r.out + r.err);
  assert.doesNotMatch(r.err, LIST_LINE);
});

test("a bad --base exits 2", () => {
  assert.equal(run(repo(), "--base", "no-such-ref").status, 2);
});

test("a changed source of an existing dependency is checked", () => {
  const r = run(
    repo({
      "package.json": pkg({ devDependencies: { old: "github:evil/old" } }),
      "Cargo.toml": '[workspace.dependencies]\nserde = { git = "https://example.com/serde" }\nlocal = { path = "crates/local" }\n' + TABLE,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-pinned package\.json:\d+ old@github:evil\/old/m);
  assert.match(r.out, /^dep-pinned Cargo\.toml:2 serde does not come from crates\.io/m);
  assert.doesNotMatch(r.err, LIST_LINE);
});

test("patches, overrides, package extensions and build settings are checked", () => {
  const r = run(
    repo({
      "Cargo.toml": '[workspace.dependencies]\nserde = "1"\nlocal = { path = "crates/local" }\n\n[patch.crates-io]\nserde = { git = "https://example.com/serde" }\n' + TABLE,
      "pnpm-workspace.yaml": [
        "minimumReleaseAge: 1440",
        "dangerouslyAllowAllBuilds: true",
        "onlyBuiltDependencies:",
        "  - native-x",
        "minimumReleaseAgeExclude:",
        "  - fresh-y",
        "overrides:",
        "  'a@<1': ^2.0.0",
        "packageExtensions:",
        "  host:",
        "    dependencies:",
        "      injected: 1.0.0",
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-pinned Cargo\.toml:6 serde does not come from crates\.io \(patch\.crates-io\)/m);
  assert.match(r.out, /^build-allowed pnpm-workspace\.yaml:2 dangerouslyAllowAllBuilds/m);
  assert.match(r.out, /^dep-pinned pnpm-workspace\.yaml:8 override a@<1: \^2\.0\.0/m);
  assert.deepEqual(listed(r.err), [
    "install-scripts:native-x (pnpm-workspace.yaml:4)",
    "release-age-exempt:fresh-y (pnpm-workspace.yaml:6)",
    "npm:injected (pnpm-workspace.yaml:12)",
  ]);
});

test("dangerouslyAllowAllBuilds: false is not a finding", () => {
  const r = run(repo({ "pnpm-workspace.yaml": "minimumReleaseAge: 1440\ndangerouslyAllowAllBuilds: false\n" }));
  assert.equal(r.status, 0, r.out + r.err);
});

test("--dir checks another checkout", () => {
  const root = repo({ "web/a/package.json": pkg({ devDependencies: { leftpad: "^1.0.0" } }) });
  const r = spawnSync("node", [SCRIPT, "--dir", root], { encoding: "utf8" });
  rmSync(root, { recursive: true, force: true });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^dep-pinned web\/a\/package\.json:3 leftpad@\^1\.0\.0/m);
  assert.deepEqual(listed(r.stderr), ["npm:leftpad (web/a/package.json:3)"]);
});

// TOML key and table forms, renames and Docker images.

for (const [what, toml, line] of [
  ["[patch.\"<url>\"]", '[patch."https://github.com/a/b"]\nevil = { git = "https://evil/e" }\n', 2],
  ["[patch.crates-io.<name>]", '[patch.crates-io.evil]\ngit = "https://evil/e"\n', 1],
  ["[replace] with a quoted key", '[replace]\n"evil:1.0.0" = { git = "https://evil/e" }\n', 2],
  ["[dependencies.\"name\"]", '[dependencies."evil"]\ngit = "https://evil/e"\n', 1],
])
  test(`crate forms: ${what}`, () => {
    const r = run(repo({ "crates/x/Cargo.toml": toml }));
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, new RegExp(`^dep-pinned crates/x/Cargo\\.toml:${line} evil does not come from crates\\.io`, "m"));
  });

test("a renamed crate is listed under its real name", () => {
  const r = run(repo({ "crates/x/Cargo.toml": '[dependencies]\nserde = { package = "totally-new-crate", version = "1" }\n' }));
  assert.equal(r.status, 0, r.out + r.err);
  assert.deepEqual(listed(r.err), ["crate:totally-new-crate (crates/x/Cargo.toml:2)"]);
});

test("docker images are pinned by digest and listed by name", () => {
  const digest = "a".repeat(64);
  const r = run(
    repo({
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA}\n  - uses: docker://evil/image:latest\n  - uses: docker://kept/img@sha256:${digest}\n`,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:3 docker:\/\/evil\/image:latest is not pinned to a sha256 digest/m);
  assert.doesNotMatch(r.out, /ci\.yml:4/);
  assert.deepEqual(listed(r.err), ["action:docker://evil/image (.github/workflows/ci.yml:3)", "action:docker://kept/img (.github/workflows/ci.yml:4)"]);
});

// pnpm config forms, path patches, [[bin]], dependency confusion, flow
// `uses:` and file: specs.

for (const [what, yaml, pattern] of [
  ["flow-style allowBuilds", "minimumReleaseAge: 1440\nallowBuilds: { kept: true, evil: true }\n", /^dep-readable pnpm-workspace\.yaml:2 allowBuilds is not in block style/m],
  ["flow-style list", "minimumReleaseAge: 1440\nonlyBuiltDependencies: [evil2]\n", /^dep-readable pnpm-workspace\.yaml:2 onlyBuiltDependencies is not in block style/m],
  ["capitalized True", "minimumReleaseAge: 1440\ndangerouslyAllowAllBuilds: True\n", /^dep-readable pnpm-workspace\.yaml:2 dangerouslyAllowAllBuilds is not in block style/m],
])
  test(`pnpm config it cannot read is reported: ${what}`, () => {
    const r = run(repo({ "pnpm-workspace.yaml": yaml }));
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, pattern);
  });

for (const [what, yaml] of [
  ["allowBuilds with a space before the colon", "minimumReleaseAge: 1440\nallowBuilds :\n  evil: true\n"],
  ["a list at column 0", "minimumReleaseAge: 1440\nonlyBuiltDependencies:\n- evil\n"],
])
  test(`pnpm config in another legal form is read: ${what}`, () => {
    const r = run(repo({ "pnpm-workspace.yaml": yaml }));
    assert.equal(r.status, 0, r.out + r.err);
    assert.deepEqual(listed(r.err), ["install-scripts:evil (pnpm-workspace.yaml:3)"]);
  });

test("a path patch and a header with a quoted comment are checked; [[bin]] ends a section", () => {
  const r = run(
    repo({
      "Cargo.toml": '[workspace.dependencies]\nserde = "1"\nlocal = { path = "crates/local" }\n\n[patch.crates-io]\nserde = { path = "/tmp/evil-serde" }\n' + TABLE,
      "crates/x/Cargo.toml": `[dependencies] # don't touch\nbad = { git = "https://evil/b" }\n\n[[bin]]\nname = "x"\npath = "src/main.rs"\n`,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-pinned Cargo\.toml:6 serde does not come from crates\.io \(patch\.crates-io\)/m);
  assert.match(r.out, /^dep-pinned crates\/x\/Cargo\.toml:2 bad /m);
  assert.doesNotMatch(r.out, /crates\/x\/Cargo\.toml:[56] /);
});

test("dep-source: an own package or crate that now comes from a registry is reported", () => {
  const r = run(
    repo({
      "Cargo.toml": '[workspace.dependencies]\nserde = "1"\nlocal = "0.1.0"\n' + TABLE,
      "web/a/package.json": pkg({ dependencies: { "@navaramap/core": "9.9.9" } }),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-source Cargo\.toml:3 local was a path or workspace crate and now comes from a registry/m);
  assert.match(r.out, /^dep-source web\/a\/package\.json:3 @navaramap\/core was a workspace or local package and now comes from a registry/m);
});

test("flow-mapping uses and container images are checked", () => {
  const r = run(
    repo({
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA}\n  - { name: x, uses: evil/act@v1 }\njobs:\n  a:\n    container:\n      image: evil/img:latest\n`,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:3 evil\/act@v1/m);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:7 docker:\/\/evil\/img:latest/m);
});

test("file: specs outside the checkout or to a tarball are not the repository's own", () => {
  const r = run(
    repo({
      "web/a/package.json": pkg({ dependencies: { "@navaramap/core": "workspace:*", evil: "file:../../../outside", tar: "file:vendor/evil.tgz", near: "link:../b" } }),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-pinned web\/a\/package\.json:4 evil@file:/m);
  assert.deepEqual(listed(r.err), ["npm:evil (web/a/package.json:4)", "npm:tar (web/a/package.json:5)"]);
  assert.doesNotMatch(r.out, /near/);
});

test("dep-readable: a package.yaml manifest is reported", () => {
  const r = run(repo({ "web/a/package.yaml": "dependencies:\n  x: github:evil/x\n" }));
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-readable web\/a\/package\.yaml:1 /m);
});

test("a git failure exits 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-deps-nogit-"));
  const r = spawnSync("node", [SCRIPT, "--dir", dir], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

test("a finding in a file unchanged since the base is marked, one the change made is not", () => {
  const old = run(repo({}, { "pnpm-workspace.yaml": "packages:\n  - web/**\n" }));
  assert.equal(old.status, 1, old.out + old.err);
  assert.match(old.out, /^release-age pnpm-workspace\.yaml:1 .* \(unchanged since the base: not the change's\)$/m);
  const made = run(repo({ "pnpm-workspace.yaml": "packages:\n  - web/**\n" }));
  assert.equal(made.status, 1, made.out + made.err);
  assert.match(made.out, /^release-age /m);
  assert.doesNotMatch(made.out, /unchanged since the base/);
});

// Inputs it cannot read fail closed: exit 2 when a parse yields nothing, a
// finding for a line it cannot read where it must check.

/** Like run, with `env` over the environment and the repository's main branch deleted when `noBase`. */
function runWith(root, { env = {}, noBase = false } = {}, ...args) {
  if (noBase) execFileSync("git", ["branch", "-D", "main"], { cwd: root, stdio: "ignore" });
  const r = spawnSync("node", ["scripts/check-deps.mjs", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "", ...env },
  });
  rmSync(root, { recursive: true, force: true });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

for (const [what, files] of [
  ["a package.json that is not JSON", { "web/a/package.json": "{ not json" }],
  ["a package.json that is not an object", { "web/a/package.json": "[]\n" }],
  ["a Cargo.toml with no table header it can read", { "crates/x/Cargo.toml": '[dependencies\nevil = { git = "https://e/e" }\n' }],
  ["a pnpm-workspace.yaml with no top-level key", { "pnpm-workspace.yaml": "  minimumReleaseAge: 1440\n" }],
  ["a workflow with no top-level key", { ".github/workflows/x.yml": "  - uses: evil/a@v1\n" }],
  ["manifests that hold no npm dependency at all", { "package.json": "{}\n", "web/a/package.json": "{}\n" }],
  ["Cargo manifests that hold no crate at all", { "Cargo.toml": "[workspace]\nmembers = []\n" + TABLE }],
  ["workflows that use no action at all", { ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - run: echo\n" }],
])
  test(`exits 2 when a parse yields nothing: ${what}`, () => {
    const r = run(repo(files));
    assert.equal(r.status, 2, r.out + r.err);
    assert.match(r.err, /cannot read|no .* read/);
  });

test("a package.json with a byte order mark is read", () => {
  const r = run(repo({ "web/a/package.json": `\uFEFF${pkg({ devDependencies: { leftpad: "1.0.0" } })}` }));
  assert.equal(r.status, 0, r.out + r.err);
  assert.deepEqual(listed(r.err), ["npm:leftpad (web/a/package.json:3)"]);
});

test("without a base, CI exits 2 and a local run checks the repository-wide part", () => {
  const files = { "web/a/package.json": pkg({ devDependencies: { leftpad: "^1.0.0" } }) };
  const ci = runWith(repo(files), { env: { CI: "true" }, noBase: true });
  assert.equal(ci.status, 2, ci.out + ci.err);
  assert.match(ci.err, /no base/);
  const local = runWith(repo(files), { noBase: true });
  assert.equal(local.status, 0, local.out + local.err);
  assert.match(local.err, /no base found: added dependencies NOT checked/);
  const all = runWith(repo(files), { env: { CI: "true" }, noBase: true }, "--all");
  assert.equal(all.status, 1, all.out + all.err);
});

test("an action pinned to a SHA without its tag in a comment is reported; a Docker digest needs none", () => {
  const digest = "b".repeat(64);
  const r = run(
    repo({
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA}\n  - uses: actions/checkout@${SHA} #\n  - uses: actions/checkout@${SHA} # v7\n  - uses: docker://kept/img@sha256:${digest}\n`,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:2 actions\/checkout@[0-9a-f]{40} has no tag in a comment/m);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:3 /m);
  assert.doesNotMatch(r.out, /ci\.yml:[45] /);
});

// Each form the readers used to miss: [what, files, expected finding].
for (const [what, files, pattern] of [
  ["CRLF line ends", { "crates/x/Cargo.toml": '[dependencies]\r\nevil = { git = "https://e/e" }\r\n' }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil /m],
  ["a header with trailing whitespace", { "crates/x/Cargo.toml": '[package]\nname = "x"\n[dependencies] \nevil = { git = "https://e/e" }\n' }, /^dep-pinned crates\/x\/Cargo\.toml:4 evil /m],
  ["path = in a comment with a quote", { "crates/x/Cargo.toml": `[dependencies]\nevil = { git = "https://e/e" } # don't use path = here\n` }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil does not come from crates\.io/m],
  ["a spec across lines", { "crates/x/Cargo.toml": '[dependencies]\nevil = { features = [\n  "a",\n], git = "https://e/e" }\n' }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil does not come from crates\.io/m],
  ["path= inside a string", { "crates/x/Cargo.toml": '[dependencies]\nevil = { git = "https://e/e", branch = "a,path=b" }\n' }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil /m],
  ["a path outside the checkout", { "crates/x/Cargo.toml": '[dependencies]\nevil = { path = "../../../outside" }\n' }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil does not come from crates\.io/m],
  ["a header it cannot read", { "crates/x/Cargo.toml": '[package]\nname = "x"\n[dependencies\nevil = "1"\n' }, /^dep-readable crates\/x\/Cargo\.toml:3 cannot read this line/m],
  ["a line it cannot read in a dependency section", { "crates/x/Cargo.toml": '[dependencies]\nev+il = { git = "https://e/e" }\n' }, /^dep-readable crates\/x\/Cargo\.toml:2 cannot read this line/m],
  ["a name that appears earlier in the file", { "web/a/package.json": pkg({ scripts: { fresh: "echo" }, dependencies: { fresh: "^1.0.0" } }) }, /^dep-pinned web\/a\/package\.json:6 fresh@/m],
  ["allowBuilds: True", { "pnpm-workspace.yaml": "minimumReleaseAge: 1440\nallowBuilds:\n  evil: True\n" }, /^dep-readable pnpm-workspace\.yaml:3 cannot read this line/m],
  ["a line it cannot read in a checked block", { "pnpm-workspace.yaml": "minimumReleaseAge: 1440\nallowBuilds:\n  kept: true\n  evil\n" }, /^dep-readable pnpm-workspace\.yaml:4 cannot read this line/m],
  ["shallow packageExtensions", { "pnpm-workspace.yaml": "minimumReleaseAge: 1440\npackageExtensions:\n host:\n  dependencies:\n   injected: ^1.0.0\n" }, /^dep-pinned pnpm-workspace\.yaml:5 package extension injected: \^1\.0\.0/m],
  ["a deleted pnpm-workspace.yaml", {}, /^release-age pnpm-workspace\.yaml:1 /m],
  ["a composite action outside .github", { "tools/act/action.yml": "runs:\n  using: composite\n  steps:\n    - uses: evil/a@v1\n" }, /^action-pinned tools\/act\/action\.yml:4 evil\/a@v1/m],
  ["an escaped quote before a #", { "crates/x/Cargo.toml": '[dependencies]\nevil = { version = "1\\"#", git = "https://e/e" }\n' }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil /m],
  ["a file that ends inside a value", { "crates/x/Cargo.toml": '[dependencies]\nevil = { git = "https://e/e", features = [\n  "a",\n' }, /^dep-pinned crates\/x\/Cargo\.toml:2 evil /m],
  ["a map under a list key", { "pnpm-workspace.yaml": "minimumReleaseAge: 1440\nonlyBuiltDependencies:\n  evil: true\n" }, /^dep-readable pnpm-workspace\.yaml:3 cannot read this line of onlyBuiltDependencies/m],
  ["a list under allowBuilds", { "pnpm-workspace.yaml": "minimumReleaseAge: 1440\nallowBuilds:\n  - evil\n" }, /^dep-readable pnpm-workspace\.yaml:3 cannot read this line of allowBuilds/m],
  ["a top-level line it cannot read", { "pnpm-workspace.yaml": "minimumReleaseAge: 1440\nallowBuilds:\n  kept: true\nallowBuilds:{evil: true}\n" }, /^dep-readable pnpm-workspace\.yaml:4 cannot read this line:/m],
  ["a short container image", { ".github/workflows/ci.yml": `jobs:\n  a:\n    container: evil/img:latest\n    steps:\n      - uses: actions/checkout@${SHA} # v7\n` }, /^action-pinned \.github\/workflows\/ci\.yml:3 docker:\/\/evil\/img:latest/m],
])
  test(`fail closed: ${what}`, () => {
    const root = repo(files);
    if (what === "a deleted pnpm-workspace.yaml") rmSync(join(root, "pnpm-workspace.yaml"));
    const r = run(root);
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, pattern);
  });

test("a prerelease with a hyphen is an exact version; an unchanged file's unreadable line is not the change's", () => {
  const r = run(
    repo(
      { "web/a/package.json": pkg({ dependencies: { fresh: "1.0.0-rc-1" } }) },
      { "crates/y/Cargo.toml": '[dependencies]\nev+il = "1"\n', "Makefile.toml": '[tasks.a]\ninstall_crate.crate_name = "x"\n' },
    ),
  );
  assert.equal(r.status, 0, r.out + r.err);
});

test("local actions count as read, and a YAML document marker is not a finding", () => {
  const r = run(
    repo({
      ".github/workflows/ci.yml": "steps:\n  - uses: ./.github/actions/local\n",
      "pnpm-workspace.yaml": "---\nminimumReleaseAge: 1440\n",
    }),
  );
  assert.equal(r.status, 0, r.out + r.err);
  assert.doesNotMatch(r.err, LIST_LINE);
});

// Images and install-time tools.

test("an image is read only where GitHub Actions takes one, not from a step's inputs or scripts", () => {
  const digest = "c".repeat(64);
  const r = run(
    repo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  a:",
        "    services:",
        "      db:",
        "        image: evil/db:latest",
        "      cache: { image: evil/cache:1 }",
        "    steps:",
        `      - uses: actions/checkout@${SHA} # v7`,
        "        with:",
        "          image: not/an-image:latest",
        "      - run: |",
        "          echo image: not/one-either",
        "          container: nor/this",
        "  b:",
        `    container: { image: "kept/img@sha256:${digest}" }`,
        "",
      ].join("\n"),
      "tools/act/action.yml": "runs:\n  using: docker\n  image: docker://evil/run:2\n",
      "tools/own/action.yml": "runs:\n  using: docker\n  image: Dockerfile\n",
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:5 docker:\/\/evil\/db:latest/m);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:6 docker:\/\/evil\/cache:1/m);
  assert.match(r.out, /^action-pinned tools\/act\/action\.yml:3 docker:\/\/evil\/run:2/m);
  assert.doesNotMatch(r.out + r.err, /ci\.yml:(1[0-4])\b|not\/an-image|not\/one-either|nor\/this|Dockerfile/);
});

const TOOL_BASE = {
  ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n  - name: tools\n    uses: taiki-e/install-action@${SHA} # v2\n    with:\n      tool: wasm-bindgen-cli@0.2.126, cargo-make\n`,
  "Makefile.toml": '[tasks.changelog]\ninstall_crate = { crate_name = "git-cliff", binary = "git-cliff" }\n',
};

test("a Cargo tool installed outside the table is a finding wherever it is, with a version or without", () => {
  const TOOL_FINDINGS = [
    /^tool-table \.github\/workflows\/ci\.yml:6 wasm-bindgen-cli@0\.2\.126 is installed outside scripts\/tools\.mjs: give its version in Cargo\.toml \[workspace\.metadata\.tools\] and install it with `node scripts\/tools\.mjs install wasm-bindgen-cli`; a workflow gives taiki-e\/install-action `tool: \$\{\{ steps\.<id>\.outputs\.<name> \}\}` from a step that runs `node scripts\/tools\.mjs list wasm-bindgen-cli`/m,
    /^tool-table \.github\/workflows\/ci\.yml:6 cargo-make is installed outside scripts\/tools\.mjs: /m,
    /^tool-table Makefile\.toml:2 git-cliff is installed outside scripts\/tools\.mjs: /m,
  ];
  const change = run(repo({ "src/x.ts": "export {};\n" }, TOOL_BASE));
  assert.equal(change.status, 1, change.out + change.err);
  for (const finding of TOOL_FINDINGS) assert.match(change.out, finding);
  assert.equal(change.out.trim().split("\n").length, 3, change.out);
  assert.equal((change.out.match(/\(unchanged since the base: not the change's\)$/gm) ?? []).length, 3, change.out);
  assert.doesNotMatch(change.err, LIST_LINE);
  for (const [what, r] of [
    ["--all", run(repo({}, TOOL_BASE), "--all")],
    ["no base", runWith(repo({}, TOOL_BASE), { noBase: true })],
  ]) {
    assert.equal(r.status, 1, what + r.out + r.err);
    for (const finding of TOOL_FINDINGS) assert.match(r.out, finding, what);
    assert.doesNotMatch(r.err, LIST_LINE, what);
  }
});

test("install-time tools a change adds are listed, and each one installed outside the table is a finding", () => {
  const r = run(
    repo(
      {
        ".github/workflows/ci.yml": [
          "steps:",
          `  - uses: actions/checkout@${SHA} # v7`,
          `  - uses: taiki-e/install-action@${SHA} # v2`,
          "    with:",
          "      tool: |",
          "        cargo-make",
          "        new-tool@1.2",
          "  - run: cargo install --locked kept-tool@1.0.0 && cargo +nightly install fresh-tool --version 2.0.0",
          "  - run: cargo install --git https://example.com/x.git gitty",
          "  - run: cargo install $TOOL",
          "  - run: cargo install --path crates/own",
          "  # - run: cargo install commented-out",
          "",
        ].join("\n"),
        "Makefile.toml": [
          "[tasks.a]",
          'install_crate = "mk-tool"',
          "[tasks.b]",
          'install_crate = { crate_name = "kept-tool", binary = "k", version = "1.0.0" }',
          "[tasks.c.install_crate]",
          'crate_name = "table-tool"',
          'min_version = "1.0.0"',
          "[tasks.d]",
          'script = ["cargo install script-tool@3.0.0"]',
          "[tasks.e]",
          'command = "cargo"',
          'args = ["install", "--locked", "args-tool"]',
          "[tasks.f]",
          'command = "cargo"',
          'args = ["install", "first-tool@1.0.0",',
          '  "hidden-tool"]',
          "",
        ].join("\n"),
      },
      TOOL_BASE,
    ),
  );
  assert.equal(r.status, 1, r.out + r.err);
  const out = r.out;
  // Each once, at its first place: kept-tool comes again in Makefile.toml.
  assert.deepEqual(listed(r.err), [
    "tool:new-tool (.github/workflows/ci.yml:7)",
    "tool:kept-tool (.github/workflows/ci.yml:8)",
    "tool:fresh-tool (.github/workflows/ci.yml:8)",
    "tool:gitty (.github/workflows/ci.yml:9)",
    "tool:mk-tool (Makefile.toml:2)",
    "tool:table-tool (Makefile.toml:5)",
    "tool:args-tool (Makefile.toml:12)",
    "tool:first-tool (Makefile.toml:15)",
    "tool:script-tool (Makefile.toml:9)",
  ]);
  const outside = (where, tool) => new RegExp(`^tool-table ${where.replaceAll(".", "\\.")} ${tool.replaceAll(".", "\\.")} is installed outside scripts/tools\\.mjs: `, "m");
  for (const [where, tool] of [
    [".github/workflows/ci.yml:6", "cargo-make"],
    [".github/workflows/ci.yml:7", "new-tool@1.2"],
    [".github/workflows/ci.yml:8", "kept-tool@1.0.0"],
    [".github/workflows/ci.yml:8", "fresh-tool@2.0.0"],
    ["Makefile.toml:2", "mk-tool"],
    ["Makefile.toml:4", "kept-tool@1.0.0"],
    ["Makefile.toml:5", "table-tool@>=1.0.0"],
    ["Makefile.toml:9", "script-tool@3.0.0"],
    ["Makefile.toml:12", "args-tool"],
    ["Makefile.toml:15", "first-tool@1.0.0"],
  ])
    assert.match(out, outside(where, tool), `${where} ${tool}`);
  assert.match(out, /^dep-pinned \.github\/workflows\/ci\.yml:9 gitty does not come from crates\.io/m);
  assert.match(out, /^dep-readable \.github\/workflows\/ci\.yml:10 cannot read the tools this line installs: give its version in Cargo\.toml \[workspace\.metadata\.tools\]/m);
  // A list across lines is not read past its first line.
  assert.match(out, /^dep-readable Makefile\.toml:15 cannot read the tools this line installs/m);
  // Own, in a comment, or from git (dep-pinned instead).
  assert.doesNotMatch(out, /crates\/own|commented-out|ci\.yml:1[12] |tool-table \S+ gitty/);
  assert.equal(out.trim().split("\n").length, 13, out);
});

test("an install-action step whose tools it cannot read is reported", () => {
  const r = run(
    repo({
      // The last step's tools belong to it alone.
      ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n  - { uses: taiki-e/install-action@${SHA}, with: { tool: x } } # v2\n  - uses: taiki-e/install-action@${SHA} # v2\n  - uses: taiki-e/install-action@${SHA} # v2\n    with:\n      tool: kept-tool@1.0.0\n  - run: cargo install --locked "quoted-tool"\n  - run: cargo install --list\n`,
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^dep-readable \.github\/workflows\/ci\.yml:3 cannot read the tools this line installs/m);
  assert.match(r.out, /^dep-readable \.github\/workflows\/ci\.yml:4 cannot read the tools this line installs/m);
  assert.match(r.out, /^dep-readable \.github\/workflows\/ci\.yml:8 cannot read the tools this line installs/m);
  assert.match(r.out, /^tool-table \.github\/workflows\/ci\.yml:7 kept-tool@1\.0\.0 is installed outside/m);
  assert.doesNotMatch(r.out, /ci\.yml:([56]|9) /);
  assert.deepEqual(listed(r.err), ["action:taiki-e/install-action (.github/workflows/ci.yml:3)", "tool:kept-tool (.github/workflows/ci.yml:7)"]);
});

// Near misses of each hand-written reader: a commented-out line, text in a
// block scalar or a string, and the other legal forms of the same construct.
// Each gives the right answer or fails closed (a finding), never a pass.

test("a workflow's `uses:` is read in every form, not from a comment or a block scalar's text", () => {
  const r = run(
    repo({
      ".github/workflows/ci.yml": [
        "steps:",
        `  - uses: actions/checkout@${SHA} # v7`,
        "  # - uses: evil/commented@v1", // 3
        "  - run: |",
        '      echo "uses: evil/in-block@v1"', // 5
        '  - run: "echo uses: evil/in-string@v1"', // 6
        '  - "uses": evil/quoted-key@v1', // 7
        "  - uses : evil/space@v1", // 8
        "  - uses: 'evil/quoted@v1'", // 9
        "  - {uses: evil/flow@v1}", // 10
        "  - name: next line",
        "    uses:", // 12: a value it cannot read
        "      evil/next-line@v1",
        "  - uses: >-", // 14
        "      evil/folded@v1",
        "jobs:",
        "  a:",
        "    steps: [{ uses: evil/flow-list@v1 }]", // 18
        "  b:",
        "    steps:",
        '      - {"uses": evil/flow-quoted@v1}', // 21
        "      - run: |",
        "          {uses: evil/in-block-flow@v1}", // 23
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.doesNotMatch(r.out + r.err, /in-block-flow|ci\.yml:23 /);
  for (const line of [7, 8, 9, 10, 12, 14, 18, 21])
    assert.match(r.out, new RegExp(`^action-pinned \\.github/workflows/ci\\.yml:${line} `, "m"), String(line));
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:12 cannot read this `uses:` value/m);
  assert.doesNotMatch(r.out + r.err, /ci\.yml:[2-6]\)?[ ,]|commented|in-block|in-string/);
});

test("a job's image is read in every form, not from a comment or a block scalar's text", () => {
  const r = run(
    repo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  a:",
        "    # container: evil/commented:1", // 3
        '    "container": evil/quoted-key:1', // 4
        "    services:",
        "      db:",
        "        image:", // 7: a value on the next line
        "          evil/next-line:1",
        "    steps:",
        `      - uses: actions/checkout@${SHA} # v7`,
        "      - run: |",
        "          container: evil/in-block", // 12
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:4 docker:\/\/evil\/quoted-key:1/m);
  assert.match(r.out, /^action-pinned \.github\/workflows\/ci\.yml:7 /m);
  assert.doesNotMatch(r.out + r.err, /commented|in-block|ci\.yml:(3|12)\b/);
});

test("a Cargo.toml dependency is read in every form, not from a comment or a string", () => {
  const r = run(
    repo({
      "crates/x/Cargo.toml": [
        'dependencies.evil-root = { git = "https://e/e" }', // 1: before any header
        "[package]",
        'name = "x"',
        'description = "[dependencies] evil-string = 1"', // 4
        'readme = """',
        "Text in a multi-line string, not a line it must read.",
        '"""',
        "[workspace]",
        'dependencies.evil-ws = { git = "https://e/e" }', // 9
        "[target.'cfg(unix)']",
        'dependencies.evil-target.git = "https://e/e"', // 11
        "[dev_dependencies]",
        'evil-underscore = { git = "https://e/e" }', // 13
        '# evil-commented = { git = "https://e/e" }', // 14
        '[ "dependencies" ]',
        "'evil-quoted' = { git = \"https://e/e\" }", // 16
        "[package.metadata]",
        'dependencies.evil-metadata = "1"', // 18: package.metadata.dependencies
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  for (const [line, name] of [[1, "evil-root"], [9, "evil-ws"], [11, "evil-target"], [13, "evil-underscore"], [16, "evil-quoted"]])
    assert.match(r.out, new RegExp(`^dep-pinned crates/x/Cargo\\.toml:${line} ${name} does not come from crates\\.io`, "m"), name);
  assert.doesNotMatch(r.out + r.err, /evil-string|evil-commented|evil-metadata|Cargo\.toml:[5-7]\b/);
});

test("install-time tools are read in every form of cargo-make's TOML and of a shell line", () => {
  const r = run(
    repo(
      {
        "Makefile.toml": [
          "[tasks.a]",
          '# install_crate = "commented-tool"', // 2
          "script = [\"echo 'install_crate = string-tool'\"]", // 3
          '"install_crate" = "quoted-key-tool"', // 4
          "[tasks.b]",
          'install_crate.crate_name = "dotted-tool"', // 6: a form it cannot read
          "[tasks.c]",
          'command = "cargo"',
          "args = ['install', 'single-quote-tool']", // 9
          "[tasks.d]",
          "install_crate = 'single-quoted-name'", // 11
          "[tasks.e]",
          'command = "cargo"',
          "args = [", // 14: continued on the next line
          '  "install", "hidden-tool",',
          "]",
          '[tasks."g"."install_crate"]', // 17
          'crate_name = "quoted-table-tool"',
          "[tasks.h]",
          'command = "pnpm"',
          'args = ["run", "install-tool"]', // 21: not cargo install
          "",
        ].join("\n"),
        ".github/workflows/ci.yml": [
          "steps:",
          `  - uses: actions/checkout@${SHA} # v7`,
          "  - run: |",
          "      # cargo install commented-shell-tool", // 4
          '      echo "cargo install string-shell-tool"', // 5: read, so listed
          "      cargo-binstall --no-confirm binstall-tool", // 6
          "      cargo install \\", // 7: continued on the next line
          "        cont-tool",
          "",
        ].join("\n"),
      },
      TOOL_BASE,
    ),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(listed(r.err), [
    "tool:string-shell-tool (.github/workflows/ci.yml:5)",
    "tool:binstall-tool (.github/workflows/ci.yml:6)",
    "tool:quoted-key-tool (Makefile.toml:4)",
    "tool:single-quote-tool (Makefile.toml:9)",
    "tool:single-quoted-name (Makefile.toml:11)",
    "tool:quoted-table-tool (Makefile.toml:17)",
  ]);
  for (const line of [6, 14])
    assert.match(r.out, new RegExp(`^dep-readable Makefile\\.toml:${line} cannot read the tools`, "m"), String(line));
  assert.match(r.out, /^dep-readable \.github\/workflows\/ci\.yml:7 cannot read the tools/m);
  assert.doesNotMatch(r.out + r.err, /commented-tool|commented-shell-tool|string-tool |\binstall-tool|Makefile\.toml:(2|3|21)\b/);
});

test("pnpm-workspace.yaml is read in every form, not from a comment or a block scalar's text", () => {
  const r = run(
    repo({
      "pnpm-workspace.yaml": [
        "minimumReleaseAge: 1440",
        "# allowBuilds:", // 2
        "#   evil-commented: true",
        "catalog: |",
        "  allowBuilds:",
        "    evil-in-block: true", // 6
        '"allowBuilds":',
        "  'evil-quoted': true", // 8: hidden by the key given again below
        "onlyBuiltDependencies:",
        '  - "evil-dq" # a comment', // 10
        "allowBuilds:", // 11: the same key again
        "  kept: true",
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(listed(r.err), ["install-scripts:evil-dq (pnpm-workspace.yaml:10)"]);
  assert.match(r.out, /^dep-readable pnpm-workspace\.yaml:11 cannot read this line/m);
  assert.doesNotMatch(r.out + r.err, /evil-commented|evil-in-block|pnpm-workspace\.yaml:[2-6]\b/);
});

// The tools table and the tools no manifest holds.

const withTable = (lines) => `${DEPS}\n[workspace.metadata.tools]\n${lines.join("\n")}\n`;

test("the tools table: an added or changed entry is listed and needs an exact version; one moved from an install is not", () => {
  const files = {
    // 5: the table's header; entries from line 6.
    "Cargo.toml": withTable([
      'kept = "1.0.0"', // 6: unchanged
      'loose = "1"', // 7: unchanged, not exact
      'bumped = "2.0.0"', // 8: 1.0.0 at the base
      'moved = "1.0.0"', // 9: the base installed moved@1.0.0
      'moved-other = "2.0.0"', // 10: the base installed moved-other@1.0.0
      'fresh = "^1.0"', // 11
      'bad = { version = "1.0.0" }', // 12
      'added = "3.0.0"', // 13
    ]),
  };
  const baseFiles = {
    "Cargo.toml": withTable(['kept = "1.0.0"', 'loose = "1"', 'bumped = "1.0.0"']),
    ".github/workflows/tools.yml": `steps:\n  - uses: taiki-e/install-action@${SHA} # v2\n    with:\n      tool: moved@1.0.0, moved-other@1.0.0\n`,
  };
  const r = run(repo({ ...files, ".github/workflows/tools.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n` }, baseFiles));
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(r.out.trim().split("\n"), [
    'dep-readable Cargo.toml:12 cannot read this line of [workspace.metadata.tools]: write each tool once, as <crate> = "<x.y.z>"',
    'dep-pinned Cargo.toml:11 fresh = "^1.0" in [workspace.metadata.tools] is not an exact version',
  ]);
  assert.deepEqual(listed(r.err), ["tool:bumped (Cargo.toml:8)", "tool:moved-other (Cargo.toml:10)", "tool:fresh (Cargo.toml:11)", "tool:added (Cargo.toml:13)"]);
  // --all checks every entry, unchanged ones included.
  const all = run(repo(files, baseFiles), "--all");
  assert.match(all.out, /^dep-pinned Cargo\.toml:7 loose = "1" in \[workspace\.metadata\.tools\] is not an exact version/m);
  assert.match(all.out, /^dep-pinned Cargo\.toml:11 fresh = /m);
  // A table the change did not touch is not the change's to read.
  const untouched = run(repo({ "src/x.ts": "export {};\n" }, { "Cargo.toml": withTable(['bad = { version = "1.0.0" }']) }));
  assert.equal(untouched.status, 0, untouched.out + untouched.err);
});

test("install-action fed by a step that runs `node scripts/tools.mjs list` installs the table's tools; another expression cannot be read", () => {
  const step = (id, run, tool) => [
    `  - id: ${id}`,
    "    run: |",
    ...run.map((l) => `      ${l}`),
    `  - uses: taiki-e/install-action@${SHA} # v2`,
    "    with:",
    `      tool: ${tool}`,
    "      fallback: none",
  ];
  const r = run(
    repo({
      ".github/workflows/ci.yml": [
        "steps:",
        `  - uses: actions/checkout@${SHA} # v7`,
        ...step("tools", ["list=$(node scripts/tools.mjs list cargo-make)", 'echo "list=$list" >> "$GITHUB_OUTPUT"'], "${{ steps.tools.outputs.list }}"), // 3-10
        ...step("other-id", ["list=$(node scripts/tools.mjs list cargo-make)", 'echo "list=$list" >> "$GITHUB_OUTPUT"'], "${{ steps.nope.outputs.list }}"), // 11-18
        ...step("other", ["list=$(cat tools.txt)", 'echo "list=$list" >> "$GITHUB_OUTPUT"'], "${{ steps.other.outputs.list }}"), // 19-26
        ...step("named", ["list=$(node scripts/tools.mjs list cargo-make)", 'echo "x=$list" >> "$GITHUB_OUTPUT"'], "${{ steps.named.outputs.list }}"), // 27-34
        ...step("env", ["list=$(node scripts/tools.mjs list cargo-make)"], "${{ env.TOOLS }}"), // 35-41
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(
    r.out.trim().split("\n").map((l) => /^(\S+ \S+)/.exec(l)[1]),
    ["dep-readable .github/workflows/ci.yml:17", "dep-readable .github/workflows/ci.yml:25", "dep-readable .github/workflows/ci.yml:33", "dep-readable .github/workflows/ci.yml:40"],
  );
  assert.deepEqual(listed(r.err), ["action:taiki-e/install-action (.github/workflows/ci.yml:7)"]);
});

test("requireTool and require_tool: a newly required tool is listed; a name it cannot read is a finding; comments, definitions, tests and prose are not read", () => {
  const r = run(
    repo(
      {
        "scripts/use.mjs": [
          'requireTool("ffmpeg", { install: "x" });', // 1
          '// requireTool("commented", { install: "x" });',
          " * requireTool('in-jsdoc')",
          "export function requireTool(name, options) {}",
          "requireTool(name, { install: \"x\" });", // 5: a variable
          "x.requireTool('single-quoted', {});", // 6
        ].join("\n"),
        "web/p/scripts/r.ts": "requireTool(`template`, { install: \"x\" });\nrequireTool(`a${b}`, {});\n", // 1, 2
        "tools/a.sh": "require_tool zz-first x\n", // untracked, before b.sh in path order
        "tools/b.sh": [
          'require_tool brotli "brew install brotli" optional && x=1', // 1
          "# require_tool commented-sh x",
          "require_tool() {",
          'require_tool "$TOOL" x', // 4
          "if require_tool 'quoted-sh' x; then :; fi", // 5
          "require_tool zz-first x", // 6
        ].join("\n"),
        "Makefile.toml": "[tasks.a]\nscript = ['''\nrequire_tool mk-req \"x\"\n''']\n", // 3
        "scripts/use.test.mjs": 'requireTool("fixture", { install: "x" });\n',
        "docs/x.md": 'requireTool("prose", { install: "x" })\n\nrequire_tool prose-sh x\n',
      },
      {
        "tools/b.sh": "echo base\n",
        // An unchanged file's line it cannot read is not the change's.
        "tools/old.sh": 'require_tool "$OLD" x\n',
      },
    ),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(r.out.trim().split("\n").map((l) => /^(\S+ \S+)/.exec(l)[1]), [
    "dep-readable scripts/use.mjs:5",
    "dep-readable tools/b.sh:4",
    "dep-readable web/p/scripts/r.ts:2",
  ]);
  assert.match(r.out, /^dep-readable scripts\/use\.mjs:5 cannot read the tool this line requires: write its name as a string literal in requireTool, or as a plain word after require_tool$/m);
  assert.deepEqual(listed(r.err), [
    "tool:mk-req (Makefile.toml:3)",
    "tool:ffmpeg (scripts/use.mjs:1)",
    "tool:single-quoted (scripts/use.mjs:6)",
    "tool:zz-first (tools/a.sh:1)",
    "tool:brotli (tools/b.sh:1)",
    "tool:quoted-sh (tools/b.sh:5)",
    "tool:template (web/p/scripts/r.ts:1)",
  ]);
});

test("a tool the base had in its table is not new where the change installs or requires it", () => {
  const r = run(
    repo(
      {
        ".github/workflows/x.yml": `steps:\n  - uses: actions/checkout@${SHA} # v7\n  - run: cargo install --locked tabled@1.0.0\n`,
        "scripts/x.mjs": 'requireTool("tabled", { install: "x" });\n',
      },
      { "Cargo.toml": withTable(['tabled = "1.0.0"']) },
    ),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^tool-table \.github\/workflows\/x\.yml:3 tabled@1\.0\.0 is installed outside scripts\/tools\.mjs/m);
  assert.doesNotMatch(r.err, LIST_LINE);
});

test("a fed install-action takes only the exact list step of its own job: no appended tool, no step of another job", () => {
  const listStep = (id, echo) => [
    `      - id: ${id}`,
    "        run: |",
    "          list=$(node scripts/tools.mjs list cargo-make)",
    `          ${echo}`,
  ];
  const install = (tool) => [`      - uses: taiki-e/install-action@${SHA} # v2`, "        with:", `          tool: ${tool}`, "          fallback: none"];
  const r = run(
    repo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  a:",
        "    steps:",
        `      - uses: actions/checkout@${SHA} # v7`, // 4
        ...listStep("tools", 'echo "list=$list" >> "$GITHUB_OUTPUT"'), // 5-8
        ...install("${{ steps.tools.outputs.list }}"), // 9-12
        ...listStep("more", 'echo "list=$list, cargo-nextest@0.9.100" >> "$GITHUB_OUTPUT"'), // 13-16
        ...install("${{ steps.more.outputs.list }}"), // 17-20
        "  b:",
        "    steps:",
        ...install("${{ steps.tools.outputs.list }}"), // 23-26
        // A step after the install has not run when it starts.
        ...install("${{ steps.later.outputs.list }}"), // 27-30
        ...listStep("later", 'echo "list=$list" >> "$GITHUB_OUTPUT"'), // 31-34
        "",
      ].join("\n"),
    }),
  );
  assert.equal(r.status, 1, r.out + r.err);
  assert.deepEqual(
    r.out.trim().split("\n").map((l) => /^(\S+ \S+)/.exec(l)[1]),
    ["dep-readable .github/workflows/ci.yml:19", "dep-readable .github/workflows/ci.yml:25", "dep-readable .github/workflows/ci.yml:29"],
  );
});

test("exits 2 when the checkout declares no tool, or its root Cargo.toml has no tools table", () => {
  const undeclared = run(repo({ "scripts/base.mjs": "export {};\n" }));
  assert.equal(undeclared.status, 2, undeclared.out + undeclared.err);
  assert.match(undeclared.err, /^check-deps: cannot read the tool declarations: no requireTool or require_tool call across the checkout$/m);
  const noTable = run(repo({ "Cargo.toml": DEPS }));
  assert.equal(noTable.status, 2, noTable.out + noTable.err);
  assert.match(noTable.err, /^check-deps: cannot read Cargo\.toml: no \[workspace\.metadata\.tools\] in the root Cargo\.toml$/m);
  // Without a root Cargo.toml there is no Cargo tool to record.
  const noRoot = run(repo({}, { "Cargo.toml": null, "crates/x/Cargo.toml": '[dependencies]\nserde = "1"\n' }));
  assert.equal(noRoot.status, 0, noRoot.out + noRoot.err);
});

// Every legal spelling of the step that feeds install-action: the exact
// shape is the table's tools, and anything else cannot be read (a finding),
// never accepted or read as absent.
test("a fed install-action is read only in its allowlisted shape; every other spelling is a finding", () => {
  const ok = "ok";
  const RUN = ["list=$(node scripts/tools.mjs list cargo-make)", 'echo "list=$list" >> "$GITHUB_OUTPUT"'];
  const rows = [
    // [what, { top, job, list, run, with }, expected]
    ["the literal block", {}, ok],
    ["a name on the list step", { list: ["name: Read the tool versions"] }, ok],
    ["fallback quoted", { with: ["fallback: 'none'"] }, ok],
    ["if on the list step", { list: ["if: always()"] }],
    ["shell on the list step", { list: ["shell: sh"] }],
    ["working-directory pointing at another tools.mjs (trial A)", { list: ["working-directory: other"] }],
    ["env on the list step", { list: ["env:", "  NODE_OPTIONS: --require=./x.js"] }],
    ["continue-on-error on the list step", { list: ["continue-on-error: true"] }],
    ["timeout-minutes on the list step", { list: ["timeout-minutes: 5"] }],
    ["uses on the list step", { list: [`uses: actions/checkout@${SHA} # v7`] }],
    ["with on the list step", { list: ["with:", "  a: b"] }],
    ["a folded run (trial C)", { run: ">" }],
    ["a stripped literal run", { run: "|-" }],
    ["a kept literal run", { run: "|+" }],
    ["defaults.run at workflow level", { top: ["defaults:", "  run:", "    shell: bash"] }],
    ["defaults.run at job level", { job: ["    defaults:", "      run:", "        shell: bash"] }],
    ["job defaults.run.working-directory and a step shell (trial B)", { job: ["    defaults:", "      run:", "        working-directory: other"], list: ["shell: sh"] }],
    ["fallback cargo-install", { with: ["fallback: cargo-install"] }],
    ["no fallback", { with: [] }],
    ["checksum false", { with: ["fallback: none", "checksum: false"] }],
  ];
  for (const [what, { top = [], job = [], list = [], run: indicator = "|", with: extra = ["fallback: none"] }, expected] of rows) {
    const lines = [
      ...top,
      "jobs:",
      "  a:",
      ...job,
      "    steps:",
      `      - uses: actions/checkout@${SHA} # v7`,
      "      - id: tools",
      ...list.map((l) => `        ${l}`),
      `        run: ${indicator}`,
      ...RUN.map((l) => `          ${l}`),
      `      - uses: taiki-e/install-action@${SHA} # v2`,
      "        with:",
      "          tool: ${{ steps.tools.outputs.list }}",
      ...extra.map((l) => `          ${l}`),
      "",
    ];
    const toolLine = lines.indexOf("          tool: ${{ steps.tools.outputs.list }}") + 1;
    const r = run(repo({ ".github/workflows/ci.yml": lines.join("\n") }));
    if (expected === ok) assert.equal(r.status, 0, `${what}: ${r.out}${r.err}`);
    else {
      assert.equal(r.status, 1, `${what}: ${r.out}${r.err}`);
      assert.match(r.out, new RegExp(`^dep-readable \\.github/workflows/ci\\.yml:${toolLine} cannot read the tools`, "m"), what);
    }
  }
});

test("a branch from before the tools table and the declarations passes; without a base both are still required", () => {
  const before = { "Cargo.toml": DEPS, "scripts/base.mjs": null };
  const old = run(repo({}, before));
  assert.equal(old.status, 0, old.out + old.err);
  assert.match(old.err, /, 0 table tool\(s\), 0 tool declaration\(s\), 0 finding\(s\)$/m);
  const none = runWith(repo({}, before), { noBase: true });
  assert.equal(none.status, 2, none.out + none.err);
  assert.match(none.err, /^check-deps: cannot read Cargo\.toml: no \[workspace\.metadata\.tools\]/m);
  const undeclared = runWith(repo({}, { "scripts/base.mjs": null }), { noBase: true });
  assert.equal(undeclared.status, 2, undeclared.out + undeclared.err);
  assert.match(undeclared.err, /^check-deps: cannot read the tool declarations/m);
});
