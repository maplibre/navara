# When a batch goes wrong

The lead's moves for what goes wrong while the agents work and after the
PRs are open (SKILL.md §5).

- **An agent silent for 20 minutes** is waiting at the gate for memory
  (`pgrep -fl heavy-gate`) or, more often, for a background process that
  never exits (a dev server). In the second case, check its worktree and
  tell it to finish its last steps.
- **Commit signing fails** for every agent at once when the signing key
  sits in a locked password manager.
  The agents leave the change staged and report with their commit
  message. Retry once yourself (the failure is often transient), then ask
  the user once to unlock, and commit each branch (`git -C <worktree>
  commit -m "<the agent's message>"`).
- **A push the permission check stops:** the agent reports it and does not
  work around it. Check that the user's approval (SKILL.md §2) covers this push,
  ask if it does not, then push and open the draft PR yourself.
- **A failing CI check:** run it on `upstream/main` alone first. When main
  fails too, the failure is not the issue's (navara-verify, "Failures you
  did not cause"), and it blocks every branch: propose fixing main in its
  own small PR, as a new item for the user's approval, and update the
  branches once it lands. Never fold that fix into the issue PRs.
- A conflict between two branches that only one landing order reveals (a
  page one PR adds, a check another PR adds over every page): say in both
  PR bodies which one adds what when it lands second, and do it then.
