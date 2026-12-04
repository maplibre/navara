# Sourced by shell scripts that run a "system" tool of the root tools.json, to
# declare it where it is used (requireTool in scripts/tools.mjs for Node
# scripts):
#
#   . scripts/require-tool.sh || exit 2
#   require_tool <name> [optional]
#
# The tool is looked up, and its install hint read from tools.json, by `node
# scripts/tools.mjs require`. A missing required tool prints `<name> is
# missing: <how>` and exits 2; a missing optional one returns 1, so the
# caller keeps its skip. A name tools.json does not hold, any other third
# word than `optional`, or a tools.mjs that does not run (no node, a module
# that does not load) exits 2.
# The helper's own directory, with builtins only; CDPATH would send a
# relative cd elsewhere and make it print where it went.
_require_tool_dir=${BASH_SOURCE[0]%/*}
[ "$_require_tool_dir" = "${BASH_SOURCE[0]}" ] && _require_tool_dir=.
_require_tool_mjs="$(CDPATH= cd -- "$_require_tool_dir" > /dev/null && pwd)/tools.mjs"
require_tool() {
  node "$_require_tool_mjs" require "$1" ${2:+"--$2"} > /dev/null
  # 3 is tools.mjs's code for a missing optional tool.
  case $? in
    0) return 0 ;;
    3) return 1 ;;
    *) exit 2 ;;
  esac
}
