# Shared brief for a batch

Copy this to the batch directory as `BRIEF.md` (SKILL.md §3), fill in the
`<placeholders>`, and delete what does not apply. Every agent of the batch
reads it before its own brief, which adds only the issue (SKILL.md §4).

## Scope

- The user approved your issue's scope (why, what, how) in the lead's
  plan. Start at navara-verify stage 2; do not stop to present a plan. A
  change of scope goes back to the lead.
- Work only in your worktree. Never edit the main checkout, and never run
  a bare `git stash` (the stash is shared by every worktree).
- A `spec-sources.md` row your change needs goes in the PR with it
  (navara-verify stage 1, step 2). A changed test expectation the approved
  plan does not name goes to the lead first (navara-verify stage 2, step 4).

## Skills and files outside the base

Read these copies, not the worktree's, where they differ:

- navara-verify: `<path>`
- navara-engine-dev: `<path>`
- navara-code-review, navara-commit-and-pr, navara-page-testing,
  navara-add-example: `<paths>`

Files the skills cite that the base lacks are read here, read only, and
never go in the PR:

- `<absolute path>` (e.g. the issue file the user named, a reference file a skill's
  development copy adds)

Cite a behaviour by the test or model that states it.

## Running commands

- Run every heavy command (WORKER.md, "Heavy commands go through the
  gate") through the gate:
  `<absolute path of the skill>/scripts/heavy-gate.mjs <command>`.
  A command waiting at the gate prints nothing; `pgrep -fl heavy-gate`
  shows it.
- Start the dev server and data servers in the background on your port
  (`pnpm --filter @navaramap/three dev --port <53xx> --strictPort`). Never wait for them to exit: they do not,
  so a step that waits on one never ends. Your last steps (commit, report)
  go ahead while they run, and they stay running for the lead.
- Write each loop's log to `<batch dir>/logs/<slug>-<loop>.log`.
- Do not edit files a page imports while a capture runs on it: the dev
  server reloads the page mid-capture.

## Order

1. Reproduce: the failing test, and for a visible change a "before"
   capture (navara-commit-and-pr, "Screenshots"), before touching the code.
2. Fix; run the edit and change loops, then the final loop once
   (navara-verify `references/iteration.md`). In stage 4, check pages with
   Playwright on your port, not the user's Chrome. Skip stage 5: the lead
   gets the independent review and runs the check in the user's Chrome.
3. Commit locally with a one-line message (navara-commit-and-pr); this
   brief is the instruction to commit. If signing fails twice, leave the
   change staged, report, and stop; never pass `--no-gpg-sign`.
4. Report and stop. Do not push: the lead reviews the change, runs the page
   check, and sends the findings to fix. Fix them through the edit and
   change loops, run the final loop, commit, report, and stop again: the
   lead reviews the fixes, and sends the go-ahead after the last review
   round.
5. After the go-ahead, before the first push (no PR exists yet):
   `git fetch upstream main`; read `git diff <base> upstream/main --
   skills/` and apply what the branch now needs; rebase onto
   `upstream/main`; rerun the change loop, rebuilding the WASM first when
   the rebase brought changes under `crates/`, and the final loop once when
   anything changed since your last one (the rebase, the base's skill
   changes), with each heavy tier whose paths those changes touch; commit
   what format and lint write. When it needs a code fix, make it, report, and stop: the lead
   reviews that fix before the push. Otherwise push to `origin` and
   open a draft PR per navara-commit-and-pr: the go-ahead stands for the
   navara-code-review report it asks for (the lead's review), so run no
   review of your own. If the permission check stops
   the push, report that; do not work around it. Later updates to the open
   PR are the lead's.
6. Answer every later message from the lead with SendMessage to `main`,
   not with a final report: a second final report is not delivered.

## Report

- What changed, the commit's hash and one-line message, and the test
  results before and after the fix.
- The final loop's results with timings, and each claim's scope
  (navara-verify, "What a passing check covers").
- For every result above, the code it ran at, filled as navara-verify's
  stage 6 table fills "Ran at" (commit, `clean` or `diff <id>`). The lead
  sends back a report without it.
- The PR URL once opened.
- **Skill feedback:** per skill, the passage, what happened, and a
  suggested wording, or "none". The `spec-sources.md` rows the change
  added, if any.
- WORKER.md's `Skills read:` and `Files read in full:` lines, last; the
  lead checks them against your transcript.
