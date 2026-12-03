#!/usr/bin/env bash
# PreToolUse hook (Bash): always ask the user before starting the mobile device log
# server (debug_tile_server `device-log`), which listens on the whole LAN and
# writes what any client sends to a file. A command it cannot read (no jq,
# input that is not JSON) is asked about too.
ask() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"%s"}}\n' "$1"
  exit 0
}
command -v jq >/dev/null 2>&1 ||
  ask "jq is not installed, so this hook cannot tell whether the command starts the mobile device log server. Install jq, or confirm before running."
command=$(jq -er '.tool_input.command // ""' 2>/dev/null) ||
  ask "This hook cannot read the tool input, so it cannot tell whether the command starts the mobile device log server. Confirm before running."
# Only a command that starts the server: the `device-log` script as a word of
# its own (`pnpm -C debug_tile_server run device-log …`), or deviceLog.ts run
# by a script runner. A path that merely contains the name (this hook, its
# test, `cat …/deviceLog.ts`) is not asked about.
starts='(^|[^[:alnum:]_./-])device-log([^[:alnum:]_./-]|$)'
runs='(^|[^[:alnum:]_./-])(tsx|node|bun|deno|ts-node|vite-node)[[:space:]][^;&|]*deviceLog\.ts'
grep -qE "$starts|$runs" <<<"$command" || exit 0
ask "UNSAFE: starts the mobile device log server, which listens on 0.0.0.0 and appends whatever any device on the LAN sends to a file. Confirm before running."
