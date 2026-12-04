# Sourced by shell scripts that run a tool neither Cargo.toml nor package.json
# can hold, to declare it where it is used (requireTool in scripts/tools.mjs
# for Node scripts):
#
#   . scripts/require-tool.sh
#   require_tool <name> "<how to install it>" [optional]
#
# A missing required tool prints `<name> is missing: <how>` and exits 2; a
# missing optional one returns 1, so the caller keeps its skip. Write <name>
# literally: check-deps reads it.
require_tool() {
  if command -v "$1" > /dev/null 2>&1; then
    return 0
  fi
  if [ "${3:-}" = optional ]; then
    return 1
  fi
  echo "$1 is missing: $2" >&2
  exit 2
}
