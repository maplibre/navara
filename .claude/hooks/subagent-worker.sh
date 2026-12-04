#!/usr/bin/env bash
# SubagentStart hook: every subagent, nested ones and those a built-in skill
# starts included, gets the rules of skills/WORKER.md in its context
# (AGENTS.md, "Agents you start"). The rules themselves are injected, not a
# pointer to them, so an agent cannot skip reading them. CLAUDE_PROJECT_DIR is
# the main checkout even when the agent runs in a worktree. Without WORKER.md
# it exits 1 with a message on stderr: a non-blocking hook error, so the
# missing rules are reported and the agent still starts. Plain bash: no jq
# needed.
dir=${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}
file=$dir/skills/WORKER.md
if [[ ! -f $file ]]; then
  echo "subagent-worker: no $file: the agent starts without its rules (skills/WORKER.md)" >&2
  exit 1
fi

# JSON string escaping for the characters a Markdown file can hold.
json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\r'/\\r}
  s=${s//$'\n'/\\n}
  printf '%s' "$s"
}

# Control characters other than tab, LF and CR are dropped: JSON cannot hold
# them unescaped. Trailing newlines are dropped too.
text="Rules every agent on this repository follows ($file):"$'\n\n'"$(tr -d '\000-\010\013\014\016-\037' < "$file")"
printf '{"hookSpecificOutput":{"hookEventName":"SubagentStart","additionalContext":"%s"}}\n' \
  "$(json_escape "$text")"
