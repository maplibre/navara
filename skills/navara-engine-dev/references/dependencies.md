# Adding a dependency

Every package, crate and GitHub Action is code from outside that runs on the
developers' machines, in CI and in the users' apps. A compromised or
abandoned one reaches all three. So the default is to **write it here**, and
a dependency comes in only when writing it would cost more than the risk it
brings and it meets every criterion below.

`scripts/check-deps.mjs` (`pnpm check:deps`, part of `cargo make lint`)
checks what a script can decide: npm versions are exact, crates come from
crates.io, actions are pinned to a commit SHA with its tag in a comment, a
Cargo tool's version is written only in `tools.json` ("Where a tool is
recorded"), `minimumReleaseAge` is set and `dangerouslyAllowAllBuilds` is
not. It lists the dependencies a change adds ("Deciding a new
dependency"). Its readers are its own and fail closed: a line it cannot
read in a section it checks is a finding (write it in the plain form the
finding names), and a manifest it cannot read at all stops it with exit 2.

## Where a tool is recorded

A command-line tool is a dependency like a library. Those no package
manifest holds are recorded in one file, the root `tools.json`, which CI,
`scripts/tools.mjs` and `check-deps` read:

- **A crate's tool** (cargo-make, git-cliff, cargo-mutants): an exact
  version under `tools.json` `cargo`, with what it is for.
  `node scripts/tools.mjs install` installs them, `check` reports each one
  that is missing or of another version, and a workflow feeds
  `taiki-e/install-action` from `node scripts/tools.mjs list <crate>`.
  wasm-bindgen-cli is not in the file: it takes the version `Cargo.lock`
  gives the wasm-bindgen crate.
  The workflows install only versions the pinned `taiki-e/install-action`'s
  manifest lists (`fallback: none`): a bump past it bumps install-action in
  the same PR.
- **An npm package's tool**: a devDependency in `package.json`.
- **The Rust toolchain**, its targets and components: `rust-toolchain.toml`,
  which CI installs from (`.github/actions/rust-toolchain`).
- **A binary a workflow downloads** (binaryen's wasm-opt in `release.yml`):
  its version and the sha256 of the download in the workflow's `env`,
  checked before the binary is used.
- **Any other tool** (ffmpeg, Chrome, brotli, gh): under `tools.json`
  `system` with how to install it and what it is for, and declared where it
  is used, with `requireTool` from `scripts/tools.mjs` in a Node script or
  `require_tool` from `scripts/require-tool.sh` in a shell script, which
  take the hint from there. A required one stops the script with exit 2 and
  that hint; an optional one keeps its skip.

## Write it here, or depend on it

Write it here when it is small or close to what the repository already
does: a utility of up to a few hundred lines (deep merge, debounce, a
colour or URL parser, argument parsing: `node:util` `parseArgs`), a format
the repository already decodes, a test helper, a script. A dependency is
justified by what cannot reasonably be written and kept correct here:

- a large standard or format (Draco, KTX2, protobuf, a projection library);
- the reference implementation used as an independent oracle in a test
  (navara-verify test-management.md, "Validating an oracle"): writing it
  here would defeat its purpose;
- the platform and its toolchain: the bundler, the test runner, the
  browser driver, the Wasm toolchain;
- security-sensitive or performance-critical code with an established
  implementation (compression, cryptography, image codecs).

## Criteria

A dependency that is justified still meets all of these; one it does not
meet is a reason to write it here, or to ask the user with the gap named.

Commands are given for npm; for a crate, read the same facts from
`cargo info <name>` and its crates.io page (versions and dates, owners,
repository, license), with `build.rs` and proc macros standing for install
scripts, since they run at `cargo build`; for an action, from its repository
(releases, maintainers, the code at the pinned SHA, and what it downloads at
run time).

| # | Criterion | How to check |
| --- | --- | --- |
| 1 | Maintained: a release in the last 12 months, not deprecated or archived | `pnpm view <name> time --json` (the dates of the pinned and the newest version; `time.modified` is the metadata's date, not a release), `pnpm view <name> deprecated`; the repository page |
| 2 | Accountable: an organization or several maintainers; a single maintainer only for a de-facto standard with no alternative, said so when it is proposed | `pnpm view <name> maintainers repository.url` |
| 3 | Published from its public source repository; provenance or trusted publishing where the registry shows it | `pnpm view <name> repository.url`; the registry page's provenance badge; crates.io `repository` |
| 4 | No install scripts, or ones the proposal explains and `allowBuilds` lists by name (pnpm runs no others); a crate's `build.rs` or proc macro is read like one | `pnpm view <name> scripts`; `pnpm-workspace.yaml` `allowBuilds`; the crate's source on crates.io |
| 5 | Small footprint: few direct dependencies, none of them unmaintained; a dev tool that brings many transitive packages says why | `pnpm view <name> dependencies`; the lockfile diff |
| 6 | The version is at least a day old when added (pnpm enforces `minimumReleaseAge` and Dependabot waits 5 days; for a crate or an action nothing enforces it, so check the date) | `pnpm-workspace.yaml`, `.github/dependabot.yml`; `cargo info <name>`; the action's release page |
| 7 | License: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, Zlib, 0BSD or Unicode; anything else is the user's decision | `pnpm view <name> license`; `Cargo.toml` `license` |
| 8 | No open advisory | `pnpm audit`, `cargo audit` (`.github/workflows/audit.yml`); for an action, the GitHub Advisory Database (`gh api -X GET /advisories -f ecosystem=actions -f affects=<owner/repo>`, an empty list when there is none) and its repository's Security tab |
| 9 | Pinned: an exact npm version, a crates.io crate (Cargo.lock pins it), an action at a full commit SHA with its tag in a comment, a Docker image by sha256 digest | `check-deps` |

## Deciding a new dependency

`check-deps` lists, in one line, each dependency the change adds since the
merge base: a package, crate, action, Docker image or tool the base did not
use (a `tools.json` entry added, or a cargo tool there at a new version),
a package newly allowed to run
install scripts, and a new `minimumReleaseAgeExclude` entry. Each is a
decision the user makes (navara-code-review, "Ask the user"), even when
every check passes. Present it with the criteria above filled in, beside
the alternative of writing it here and what that costs: in the plan's open
decisions (navara-verify stage 1), or as an Ask row of the review when it
first shows up there (navara-code-review). Once the user approves, the PR
description says why it is not written here. Where the manifest takes
comments (Cargo.toml, pnpm-workspace.yaml, workflows), a one-line comment
beside the entry may say so too; package.json takes none, so its reason
lives in the PR.

A tool installed by hand only to compute reference values once
(GeographicLib for geodesy vectors) is not a dependency. Once a committed
test or script runs it, it is one, decided like any other before that test
is committed and recorded as "Where a tool is recorded" says.

## When a dependency falls short

A bug, a missing feature or an incompatibility in a dependency is often
already known upstream, with the maintainers' plan, a fix in review or the
workaround they recommend. Before writing a workaround, removing the
dependency or giving up what needs it, search its tracker: open and closed
issues and pull requests, and the releases since the pinned version
(`gh issue list -R <owner/repo> --state all --search "<symptom>"`, the same
with `gh pr list`, `gh release list -R <owner/repo>`; for a crate, its
repository from `cargo info`).

- **Work in progress upstream:** keep the capability. Take the workaround
  the thread recommends, and name the issue or pull request beside it (a
  comment in the code or manifest, or the doc that explains the
  workaround), so it is removed once the fix is released.
- **Nothing tracked:** say so where the workaround is decided (the plan or
  the PR). Opening an issue upstream publishes, so the user decides it.
- **Abandoned or refused upstream:** that is a criterion above failing;
  weigh writing it here.

