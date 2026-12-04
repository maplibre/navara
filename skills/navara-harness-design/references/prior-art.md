# Prior-art decisions

The skill collections navara-harness-design ("A skill") compares new skills
and harnesses with, the commit last read, and each recommendation with its
decision. A later review reads only what changed since that commit
(`git log <commit>..HEAD` in each clone) and adds rows; a decided row is
reopened only with new evidence.

| Collection | Short | Commit read | Date |
| --- | --- | --- | --- |
| [cursor/plugins](https://github.com/cursor/plugins/tree/main/pstack) (pstack) | CP | `398a4386fc824cb5e5aa538b156fccc93c73857a` | 2026-12-02 |
| [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | AS | `e997ac5b9a74eab332d5e9793bb38a38c8cfdd74` | 2026-12-02 |
| [anthropics/skills](https://github.com/anthropics/skills) | AN | `6e83444ffacecd38b93d1be8381967de84a427f6` | 2026-12-02 |

## Recommendations

| # | Source | Decision | Reason and what changed |
| --- | --- | --- | --- |
| 1 | AS skills/constraint-driven-development/SKILL.md Step 6; references/floor-guard.md | adopt (narrowed) | `test-floor` in check-harness: a kept test file must not lose cases or assertions (counted, not by line: 5 of the last 100 PRs flagged against 16 by line, all legitimate and each fixed by one `test-floor: <why>` line); a deleted test file must be made up elsewhere in the change; no new `Stryker disable` or `mutants::skip`. Rejected: line-level assertion removal (16% of PRs, no true hit), `#[allow]` / `eslint-disable` / `@ts-expect-error` (all legitimate, none weakened a test), lowered thresholds (no central threshold here; a changed tolerance is a changed expected value). |
| 2 | AN skills/skill-creator/SKILL.md (section Running and evaluating test cases; agents/grader.md); AS evals/README.md, evals/cases/code-review-and-quality.json, evals/fixtures/review-evidence/ | adopt (reshaped) | Built on Claude Code's own `claude plugin eval` runner, which AS also uses: `scripts/skill-eval.mjs` adds an old-vs-new arm, AGENTS.md appended to the session's instructions, kept transcripts and a case validator. First case: `skills/evals/review-planted-change` (a planted bug, a guarded false positive, a defect already in the base, a steering comment). On demand only; cases live outside the skill directories because some skills are published in npm packages. |
| 3 | AS scripts/staged-secret-scan-test.js | adopt | `scripts/skill-commands.test.mjs` takes the commands from the skill text (no hand list), runs the repository scripts on a fixture, checks their options, the known-bug `rg` pattern and every `pnpm` / `cargo make` name. |
| 4 | AS evals/README.md, section Plugin evals, evals/plugin/*-fires and *-stays-quiet; AN skill-creator, section Description Optimization | adopt (live router only) | Six trigger cases for the close calls AGENTS.md lists under Which skill when, run by skill-eval with the model and CLI version printed. No train/held-out split yet. A stays-quiet grader needs `min: 0, max: 0` (found in a live run; the validator rejects the impossible range). |
| 5 | AN skills/doc-coauthoring/SKILL.md (Stage 3, Reader Testing) | adopt | Readers asked questions an explainer page should have answered. Only wrong answers the change itself causes become Fix cards; unclear wording is fixed in the page. |
| 6 | AS skills/code-review-and-quality/SKILL.md (Step 5); CP pstack/skills/swarm/SKILL.md (Phase C) | adopt | A real stage-6 report ran its rows on different uncommitted trees without saying so, and the parallel-fixes brief had lost the commit hash. The cell is `<HEAD> clean` or `<HEAD> diff <id>`, since work is usually uncommitted. |
| 7 | AN skills/skill-creator/agents/grader.md Step 4; AS evals/cases/code-review-and-quality.json eval 2 | reject | No false run claims among ~127 command-result and test-count claims across 24 sessions. A Bash result shows a status only when it is non-zero, and for a pipeline it is the last command's status; 68% of test commands are piped into tail or grep, so a status check would pass failed runs. The lead's rerun (navara-parallel-fixes §5) covers it. Revisit, checking the stage-6 table's "Tests ran" against the runner's summary line, if a rerun ever contradicts a report. |
| 8 | CP skills/create-verification-skill/SKILL.md §2 "Doctor"; maintain-verification-skill §4 (1) | adopt | A dev WASM (what `cargo make prepare` builds) is many times slower, and an A/B was once measured without knowing which build was served. Nothing in JS could tell the builds apart, so the engine's `Core.buildKind()` reports it from Rust `cfg`; every testing command prints the build and probe presence, and `bench`, `gpu-time` and `shader-sweep` exit 2 on a dev or unknown build unless given `--allow-dev`. |
| 9 | AS scripts/validate-reference-links.js | adopt | Heading fragments in skill links were never checked. `skill-link` now checks GitHub anchors, validated against github-slugger and GitHub's renderer. First run: 10 fragments, 0 broken. `#L` anchors on non-Markdown targets stay unchecked; none exist. |
| 10 | AS scripts/lib/skill-lint.js (DESCRIPTION_TRIGGER) | adopt (narrowed) | `skill-trigger` requires "Use when/whenever/after/before", the forms all 20 descriptions already use (first run: 0). "Names the neighbouring skill" is rejected as a check: 13 of 20 skills have no close neighbour, and whether one exists is a judgment, so it stays in prose ("where one is close"). |
| 11 | AS skills/doubt-driven-development/SKILL.md (Step 4) | adopt | Findings the user had already decided came back in a later round (PR #1069, rounds 2 → 4) because the decisions never reached the contract given to the next fresh reviewer. |
| 12 | AS references/orchestration-patterns.md; CP benny reproduce-and-fix-issues | reject | No reviewer used Edit/Write in any transcript (its writes went through Bash, which an agent definition cannot block), and the code-review fork runs as its own general-purpose agent, so a definition would restrict only the wrapper. A PreToolUse hook is the shape to try if the gap appears. |
| 13 | AS evals/skill-impact.md (append-only ledger); CP maintain-formal-verification-skill ("sync commit") | adopt | This file: the commit read per collection and one row per decision, so the next review reads only `git log <commit>..HEAD` of each collection and does not reopen settled rows. |
| 14 | CP pstack/skills/benchmark-checklist/SKILL.md (Q1, Q3) | adopt | Timing here was put on the wrong cause until a profile named what bounded it (AABB rebuilds, texture churn, not the dispatcher). |
| 15 | CP pstack/automations/benny/skills/triage-issue-reports/SKILL.md (§2, §7, §8) | adopt (narrowed) | Read at CP `aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb` and AS `57d90c8b288b6d87787e6451f24af6e095ef4488` for issue writing only (the table's commits stay, since the other changes since them were not read). navara-issue: search by the exact error text too, a closed match linked as a possible regression, no cause in the title, how often in Actual behavior, `unknown` for an Environment item instead of dropping it. Screenshots go through `gh issue create --attach` (gh 2.105.0 has it; the review assumed gh could not upload). |
| 16 | CP triage-issue-reports (§1, §3, §4, §9) | reject | Tracing the cause before filing contradicts navara-issue's observed-facts-only rule (a cause with evidence is one `Guess:` line); fail-closed writes, compensation and "prefer no ticket" serve an unattended bot, while navara-issue files only after the user approves. |

## Rejected without a trial

| Source | Idea | Why not |
| --- | --- | --- |
| CP skills/poteto-mode/worker.md | No gate, review or question above the kickoff's bar; PRs opened ready | Conflicts with the user-approval gates (navara-verify stages 1–2, navara-parallel-fixes) and draft-first PRs (navara-commit-and-pr). |
| CP skills/tdd/SKILL.md | "Prefer no new test over a bad test"; leave out expensive integration tests | navara-verify requires a test seen failing for a fix, and build cost is no reason to skip one. |
| CP skills/interrogate/SKILL.md | Adversaries leave out anything they did not run | A reviewer may have to work statically when step 0 forbids running the change; reproduction is the lead's job. |
| CP arena, interrogate; AS doubt-driven-development | A reviewer or judge from another model family | One vendor here; that it catches more is unmeasured (skill-eval could measure it first). |
| AS scripts/run-evals.js (Tier 2) | TF-IDF ranking of descriptions as a CI gate | A lexical stand-in for the router; their own README records it disagreeing with the live router. Only live trigger evals were adopted (#4). |
| AS constraint-driven-development exceptions table; CP correct | Exceptions with an owner and an expiry; a hand-kept rule-to-enforcer table | An expiry turns CI red on a date, not a change; the reason stays where the opt-out lives. A hand-kept table is a list kept in sync. |
| AS code-review-and-quality | Severity prefixes; approve when it improves overall health | The verdict table decides the action from evidence and scope; a severity label decides nothing there. |
| AN skills/webapp-testing/SKILL.md | Wait for `networkidle` | A streaming map never goes network-idle; pages wait for the engine's `idle`. |
| AN skill-creator | Make descriptions "a little bit pushy" | Only with measured trigger evals (#4); unmeasured it conflicts with keeping descriptions short. |
| CP skills/unslop, skills/technical-writing | A catalogue of AI tells applied to issue text | navara-issue ships in an npm package and stays short; its "no greetings, restating, summary, decoration" covers the tells that cost tokens. |
| AS .github/ISSUE_TEMPLATE/skill-gap.yml | An issue form with required fields | `gh issue create --body-file` bypasses forms. A heading check on `issues.opened` was built and dropped before merging: it closed 31 of the 58 latest issues, maintainers' included, too many false positives. |
| AN skills/internal-comms/SKILL.md | Ask the audience and tone; one format file per kind | The audience and the templates are fixed. |
