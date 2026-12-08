# Rosenzu map

Read this only when the `mcp__rosenzu__*` tools are loaded. Without them,
skip it and say nothing about rosenzu on the page.

[rosenzu](https://rosenzu.eukarya.workers.dev/) is an experimental service
that draws a repository as a transit map: a line is one journey through the
code, a station (`GJ-231a`) one step with its source, and findings are the
possible bugs and doc mismatches its agent noticed on the way. Never ask
the reader to install it. Its tools change often: when one behaves
differently from this file, trust the tool's own description and fix this
file.

- `list_repos` first, then pass the upstream name (`maplibre/navara`, not a
  fork). If the repository is not listed, stop here.
- The map is of the default branch at one commit (`runs` gives its `sha` and
  whether it is `behind`). Compare that commit with the diff's base: a file
  the change touches that moved since the map was drawn makes the map's
  statements about it stale. A map drawn before the change
  (`git merge-base --is-ancestor <change> <map sha>` fails) has none of the
  change's steps, but it describes the code the change replaces: draw it as
  the page's "before" picture, with `ask` saying what the code could not do.
- Use the map only once it has caught up with the files the change
  touches. `freshness.state` from `runs` compares the map with the default
  branch's head, so `behind` alone does not make it stale; what does is a
  file both the change and the default branch changed between the change's
  base and the map's commit:

  ```bash
  comm -12 <(git diff --name-only <map sha> <base> | sort) \
    <(git diff --name-only <base> <head> | sort)
  ```

  rosenzu redraws on its own, so while a run is `in_progress` or a file in
  that list is central to the change, do not wait to publish: write the
  page from the code, publish it, and re-check about every 10 minutes
  (`CronCreate`, session-only, deleted once the map is current or after a
  few hours). When it is current, add what the steps below give and
  republish the same file. A run that failed leaves the page without the
  map.
- `pulls`, then `diff` for a branch or PR it lists: which journeys the
  change alters, its merge risk, and changes the PR description does not
  mention. Each unmentioned change is a review point to fix, or an open
  question. `pulls` lists only open PRs and branches rosenzu drew a diff
  for; a merged PR has none, and neither has a PR from a fork
  (`gh pr view <n> --json isCrossRepository` is `true`), which is every PR
  on `maplibre/navara`. Without a diff, the map of the default branch is
  the page's "before" picture.
- `ask` maps the change onto the map: name the changed files and functions
  and ask which journeys and stations they reach and through which callers.
  It is the only way to find the stations of a file no finding cites. It
  answers only when the person has set their own Claude key in rosenzu (an
  API key, or their own `claude setup-token` token); when it refuses, take
  the station ids from `findings` instead. Its answer is about the map's
  commit, so check each claim against the code like a finding.
- `station` for the station ids `ask` (or `findings`) names: its source
  range, what it does, its neighbours on each journey ("inside stop 2, …;
  before GJ-238 …") and the findings at it. Use its verb-phrase name and id
  for that step in the `sequenceDiagram`, and link the `url` it returns. It
  shares a daily allowance with `ask`, and it lists no whole line, so do not
  walk a line station by station.
- A station states what its step guarantees: what it frees, charges to the
  memory ledger, records even when empty. Check that the change keeps each
  guarantee of a station it alters; one kept where the change could have
  broken it is a *Strength*, one broken is *To fix*.
- `findings` only for changed files that no station from `ask` covers (all
  of them when `ask` refused): it is the costliest call. Call it once per
  `severity` (`medium`, `low`; `high` is for repository admins only), with
  `lang`. Each list can be tens of thousands of characters; past the
  tool-result limit (`low` alone is over 100k) it is saved to a file. Keep
  the findings whose cited lines the change touches:

  ```bash
  node skills/navara-change-explainer/scripts/findings-in-diff.mjs \
    findings.json <base> [head]
  ```

  Matching by file name alone keeps every finding in a large file such as
  `web/navara_three/src/index.ts`. The cited lines are at the map's commit,
  so the match is widened by `--slack` lines (10); a list returned inline,
  not saved, is filtered by reading it.
- Check every finding, from `station` or `findings`, against the current
  code first. A finding is an unverified hypothesis, so one that does not
  hold is dropped, not reported, and so is one about behaviour the change
  does not alter, though its lines sit inside a hunk. One that holds becomes
  a review point: *Fixed in this change* when the change resolves it,
  *Done in another PR* (or left for one) when the change's code relies on
  it, *To fix* when the change keeps or adds it.
- `journeys` lists every line's start, end and id. `ask` and `station`
  already name the lines they reach, so call it only when a line's name is
  missing.
- Line numbers in findings and stations are at the map's commit; the page's
  snippets show the current lines.
- Write the map's commit and the viewer links into the prior art of Why
  this design. Opening the viewer needs a rosenzu sign-in, so the page must
  read fully without them: redraw what you take from the map in Mermaid
  instead of linking to it alone.
