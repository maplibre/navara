# AGENTS.md

Navara is a 3D globe map engine prototype: Rust crates (Bevy ECS) compiled to three WASM modules (`navara_wasm` — full engine, `navara_wasm_worker` — background processing, `navara_wasm_api` — lightweight utilities), consumed by TypeScript packages under `web/` (Three.js rendering). Builds are orchestrated with cargo-make.

The engine is headless, and that is Navara's value: GIS logic and engine state live in Rust so the renderer can be replaced (Three.js today; other languages and native platforms later). Which logic goes where, and the exceptions, is navara-engine-dev "Logic goes in Rust".

## Commands

```bash
# First-time setup (requires rustup, Node.js and pnpm)
node scripts/tools.mjs install cargo-make cargo-watch wasm-bindgen-cli  # the build's Cargo tools (tools.json)
cargo make prepare        # builds WASM modules, then installs web deps — order matters

# After code changes, run all four, one at a time in this order
# (why: navara-verify references/iteration.md, "The loops"):
cargo make format         # format all code (Rust + TypeScript)
cargo make lint           # lint with auto-fix
cargo make build-example  # build examples (Rust + WASM + web)
cargo make test           # all tests (Rust + TypeScript)
```

If a change touches only `web/`, the pnpm equivalents are faster, in the same order: `pnpm run format`, `pnpm run lint` then `pnpm run check` (the repository checks `cargo make lint` also runs), `pnpm run build:example` (it runs `pnpm run build` first), `pnpm run test`.

**Never skip the web build after Rust changes.** WASM binaries are consumed by `web/`, so a Rust-only change can still break web builds and tests.

## Docs

- [guide/ARCHITECTURE.md](guide/ARCHITECTURE.md) — system design and Rust/WASM/TypeScript communication patterns
- [guide/RENDERING_PIPELINE.md](guide/RENDERING_PIPELINE.md) — the TS rendering pipeline: pass ordering, the MRT G-buffer (layout, encodings, blending invariants, define stamping), scenes/pass routing, and the `lit` system
- [guide/FRONTEND_JOB_PROTOCOL.md](guide/FRONTEND_JOB_PROTOCOL.md) — how Rust schedules and the frontend runs async work: event contract, `JobDispatcher`, handler rules, the shared worker budget and fetch leader
- [guide/CRATES.md](guide/CRATES.md) — reference for the 40+ Rust crates
- [guide/WASM_API_POLICY.md](guide/WASM_API_POLICY.md) — read before designing TypeScript APIs that wrap WASM
- [guide/RELEASE.md](guide/RELEASE.md) — release flow (changelog generation, tagging, npm/GitHub Release)
- [guide/HOW_TO_WRITE_DOCUMENT.md](guide/HOW_TO_WRITE_DOCUMENT.md) — which layer a piece of knowledge belongs to (guide vs docs vs skills) and how to write it
- [docs/AGENTS.md](docs/AGENTS.md) — when working in `docs/` (user-facing documentation site)

## Skills

`skills/` holds distilled best practices for working with Navara: [navara-usage](skills/navara-usage/SKILL.md) (how to use `@navaramap/three` — for application code, examples, and docs snippets), [navara-flood-mesh](skills/navara-flood-mesh/SKILL.md) (converting flood simulation output and playing it with the nightly-only `@navaramap/three-flood-mesh`), [navara-engine-dev](skills/navara-engine-dev/SKILL.md) (coding rules and design invariants for any code added to this repository), [navara-add-example](skills/navara-add-example/SKILL.md), and [navara-add-docs-example](skills/navara-add-docs-example/SKILL.md), [navara-lp](skills/navara-lp/SKILL.md) (building and maintaining the marketing landing page; its `references/scene-tiers.md` covers the fixed-camera "API tier" scene stills), [navara-add-showcase](skills/navara-add-showcase/SKILL.md) (adding a project to the showcases page from its submission Issue), [navara-maplibre-render-review](skills/navara-maplibre-render-review/SKILL.md) (re-running and reviewing the MapLibre render tests after changing the MapLibre Style plugin), [navara-mobile-device-debug](skills/navara-mobile-device-debug/SKILL.md) (logging and shader bisection on a real phone for failures that only reproduce there), [navara-material-schema-sync](skills/navara-material-schema-sync/SKILL.md) (keeping the generated material JSON of `@navaramap/material-schema`, read by `MaterialSchemaPlugin` and the devtools style editor, in sync with the Rust materials), [navara-release-video](skills/navara-release-video/SKILL.md) (recording the SNS promotion video for a release from the changes since the previous tag), [navara-issue](skills/navara-issue/SKILL.md) (writing a GitHub issue in the repository's issue template, short and without guessed causes; published in `@navaramap/three` for users), [navara-commit-and-pr](skills/navara-commit-and-pr/SKILL.md) (commit messages, writing the PR description from the template, attaching screenshots or videos, and opening the PR as a draft), [navara-parallel-fixes](skills/navara-parallel-fixes/SKILL.md) (fixing several known issues at once: picking them, getting why/what/how approved, one worktree, agent and draft PR per issue; 3 by default), [navara-code-review](skills/navara-code-review/SKILL.md) (after every implementation: `/code-review` from a fresh-context agent, every finding verified, spec-conforming ones adopted, undecidable ones taken to the user), [navara-verify](skills/navara-verify/SKILL.md) (the staged spec → plan → implement → verify workflow: standard vs. Navara's own specifications, plan-time Quint checks, choosing and tiering tests, handling unrelated or ignored failures), [navara-page-testing](skills/navara-page-testing/SKILL.md) (making a page verifiable with `@navaramap/three-testing` and checking it with dataset sweeps, oracles, UI property tests and A/B captures), [navara-shader-quality](skills/navara-shader-quality/SKILL.md) (balancing quality and speed of shaders and effects, and what each `quality` level may degrade), [navara-change-explainer](skills/navara-change-explainer/SKILL.md) (a page that explains a change to a person from the outside in: how to use it, what it does, why, how it works down to the code, why this design, how it was tested, and the points to review), [navara-harness-design](skills/navara-harness-design/SKILL.md) (criteria for adding or judging a skill, check script, harness or oracle: tools before prose, checks seen failing, oracles compared with existing tools), and [supported-maplibre-status](skills/supported-maplibre-status/SKILL.md) (documenting what is supported, partially supported or not, in any package). `pnpm check:skills` (part of `cargo make lint`) checks that each skill is listed here, that its links and quoted section references resolve, and that every script in the skills, `scripts/` and `.claude/hooks/` has a test (or states `test: none, <why>`).

**Which skill when:** a change to Navara runs navara-verify stages 1–4 (plan, implement, verify), with navara-code-review (stage 5) started once stage 3 passes and run alongside stage 4, then navara-commit-and-pr; navara-parallel-fixes runs that flow once per issue for several issues, with each review after the agent's stage 4. Close calls: reviewing someone else's diff or PR for missing tests is navara-verify ("Reviewing a change"), an independent review of your own finished change is navara-code-review, and Claude Code's built-in `code-review` is what navara-code-review's reviewer runs; a page that a script can drive and check is navara-page-testing, and what a `quality` level may give up is navara-shader-quality; a new check, harness or skill is navara-harness-design, and which tests a change needs is navara-verify; an issue, including one that records an out-of-scope finding, is written with navara-issue, and a PR description with navara-commit-and-pr. Before loading a skill or taking a costly step (agents, a model-graded eval, a mutation run, a full build), weigh it against the task the way agents do (skills/WORKER.md, "Weigh a costly step before you take it").

**Agents you start:** subagents load the skill their brief names but often skip the skills and references it points to. So every agent reads [skills/WORKER.md](skills/WORKER.md) first, the rules every agent follows (load the skills, read references whole, end with `Skills read:`), and the brief names the skills the task needs. In Claude Code the SubagentStart hook (`.claude/hooks/subagent-worker.sh`) puts the text of WORKER.md into every agent's context, nested ones included; in another harness, make `Read <repo>/skills/WORKER.md before anything else.` the first line of the brief.

**Skills shipped to users:** `navara-usage` and `navara-issue` are published inside `@navaramap/three` as [pnpm agent skills](https://pnpm.io/agent-skills), so their files live in `web/navara_three/skills/` and `skills/navara-usage` and `skills/navara-issue` are symlinks to them. Likewise, `navara-flood-mesh` lives in `web/experimental/navara_three_flood_mesh/skills/navara-flood-mesh/`, and `navara-page-testing` and `navara-shader-quality` in `web/experimental/navara_three_testing/skills/`. pnpm only picks up `<package>/skills/<name>/SKILL.md`, and symlinks are not packed, so a skill meant for users must keep its real files in the package (listed in `files`) with the symlink on the repo side. The other skills are for work on this repository and stay unpublished.

**When to record knowledge in a skill vs. docs:**

- A skill captures the distilled form: API-usage invariants (e.g. init order), gotchas that produce broken code when unknown, decision guides (which API tier to use), and proven recipes (goal → composition). When you uncover such a pattern while working, add it to the relevant skill first — keep entries terse and verified against the implementation, never guessed.
- Knowledge flows **skills → docs**: user-facing content accumulated in skills should then be expanded into the documentation site (`docs/`, published at https://navara.world/docs/) following its writing rules. Docs are the human-facing, exhaustive form; skills stay the LLM-facing, distilled form.
- Do not reduce skills to link indexes into the docs, and do not duplicate exhaustive API listings into skills — for exact property names and signatures, skills point to the docs site and TypeScript definitions instead.
