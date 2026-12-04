---
name: navara-issue
description: >
  Writing a GitHub issue for Navara (maplibre/navara): a bug report or a
  feature request in the repository's issue template, short enough for a
  maintainer to act on. Use whenever filing, drafting or rewriting an issue
  on maplibre/navara, even a small one, and before running `gh issue create`
  there.
---

# Writing an issue for Navara

An issue gives a maintainer what they need to act, and nothing else, in as
few words as that takes, so that a person and an LLM both read it at a
glance. A guessed cause steers the fix the wrong way, so it states what you
saw or what you need, not why.

## Flow

1. Search first, by keywords and by the exact error text in quotes:
   `gh issue list -R maplibre/navara --state all --search "<keywords>"`, and
   `--search '"<exact error text>"'`. If an open one covers it, draft a
   comment with what is new instead of a new issue, and post it only after
   the user approves. A closed one that matches may be a regression: open a
   new issue and link it.
2. Pick the template: something broken or not working as documented is
   `bug_report.md`; anything missing or that should work differently is
   `feature_request.md`. A project for the showcases page goes through the
   web form (`showcase.yml`), not `gh`.
3. Fetch the template:
   `gh api repos/maplibre/navara/contents/.github/ISSUE_TEMPLATE/<template>.md -H "Accept: application/vnd.github.raw"`,
   `<template>` being `bug_report` or `feature_request`.
   Drop its front matter. Keep every heading exactly
   (text and level) and replace the guidance text under each with yours.
4. Write each section by the rules below.
5. Show the user the title and body, and file only after they approve:
   `gh issue create -R maplibre/navara --title "<title>" --body-file issue.md`.
   Leave labels to the maintainers. Attach a screenshot or video with
   `--attach ./shot.png` and reference it in the body as
   `![what it shows](./shot.png)`. When an attachment fails, `gh` still
   creates the issue and prints its URL but exits non-zero: check for the
   URL before running it again. A `gh` without `--attach` (see
   `gh issue create --help`) cannot upload: remove the reference and ask the
   user to add the image in the web editor after filing.

## Rules

- **Every heading stays.** A section with nothing to say gets "None". Add no
  sections of your own (Summary, Root cause, Impact, Implementation plan,
  Update).
- **Observed facts only.** Write what you ran and what happened. Leave out
  root-cause analysis, patches and fixes you have not tested. A cause backed
  by evidence (a line of code you read, a test you ran) is one line starting
  `Guess:` in the section it belongs to.
- **Found by reading code, not by running it:** Describe the bug names the
  `file:line` and what it does wrong; To reproduce gives the inputs that
  reach it, or says it was found by reading the code and not run. That
  reading is the observation, so it needs no `Guess:`.
- **One problem per issue.** Two bugs are two issues.
- **Necessary and sufficient.** Each sentence carries a fact needed to
  reproduce the bug or decide on the request; cut the ones that do not, and
  add what is missing for that (a version, the snippet, the exact error).
  Say each fact once, in plain sentences or a short list. The title names
  the symptom, not a cause, in under 80 characters. The text outside code
  blocks and logs fits on one screen. No greetings, restating the title,
  closing summary, or bold and emoji decoration.
- **Rewriting a draft:** when the user hands you a long draft, cut it to these
  rules; do not keep content because it was there. When later tests change
  the report, edit the body to the corrected facts instead of appending an
  update section.
- **English**, with code, API names and error text as they are.
- **Attribution stays.** End the body with the line your tool adds to what
  it writes, for Claude Code
  `🤖 Generated with [Claude Code](https://claude.com/claude-code)`. Never
  remove it; if your tool adds none, add one that names it. Maintainers use
  it to know an agent drafted the text.

## Sections

Bug report:

| Section           | Holds                                                                                                                                                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Describe the bug  | One or two sentences: what is wrong and where (API, layer type, source).                                                                                                                                                                                                          |
| To reproduce      | A minimal snippet that runs as is: a `ThreeView` with only what the bug needs (the setup order in [navara-usage](../navara-usage/SKILL.md)), public data URLs, then numbered steps. Or a link to a reproduction. If you could not reduce it, or have not run the snippet, say so. |
| Expected behavior | One sentence; link the docs page when the behavior is documented.                                                                                                                                                                                                                 |
| Actual behavior   | The exact error and console output in a code block, trimmed to the relevant lines; a screenshot when it is visual; how often it happens ("every time", "3 of 10 loads").                                                                                                          |
| Environment       | All three items: the version from `npm ls @navaramap/three`, the browser and OS, the `three` version. Write `unknown` for one you cannot get; do not drop it.                                                                                                                     |

Feature request:

| Section                 | Holds                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------ |
| Motivation              | What you are building and where the current API stops you, from the user's side.     |
| Proposed solution       | The call you would like to write, as a short API sketch. Not an implementation plan. |
| Alternatives considered | Workarounds you tried and why they fall short, or "None".                            |
| Additional context      | Links and related issues, or "None".                                                 |

## Before you file

- Every heading of the template is in the body, at its level, and nothing
  else is.
- The snippet ran as written (or the issue says it was not run), and the
  error text is copied, not paraphrased.
- The attribution line is the last line.
