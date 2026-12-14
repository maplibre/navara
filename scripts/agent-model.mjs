#!/usr/bin/env node
// Prints the model to pass to the Agent tool's `model` parameter for an
// agent you start (skills/WORKER.md, "When you start an agent"):
//
//   node scripts/agent-model.mjs --session <your model> --role <role>
//
// `<your model>` is the model the session runs, as you know it (its id or
// name, `unknown` when you cannot tell). The one role is `explain`
// (navara-change-explainer); every other agent is started without `model`
// and does not run this (navara-harness-design references/prior-art.md,
// row 25).
//
// One line on stdout, `sonnet <why>` or `omit <why>`. `omit` means: start
// the agent without `model`, so it runs on whatever the user configured or
// the session's own model. `sonnet` is printed only from a session on an
// Opus or Fable model, when none of these is set:
//   CLAUDE_CODE_SUBAGENT_MODEL       the user chose the agents' model; a
//                                    `model` parameter would override it
//   ANTHROPIC_BASE_URL,
//   ANTHROPIC_DEFAULT_SONNET_MODEL   the `sonnet` alias may name a model
//   CLAUDE_CODE_USE_BEDROCK, _VERTEX, other than the one the role was
//   _FOUNDRY                         evaluated on
//   NAVARA_AGENT_TIERING=0 (or false, off, no)
//                                    the user turned the choice off
// A variable set to the empty string counts as unset. A value variable
// (the first three) set to anything else counts as set; a flag (the
// CLAUDE_CODE_USE_ ones) set to 0, false, off or no counts as unset.
// No input prints a model above Sonnet, so an agent never runs on a larger
// model than the session.
//
// Exit 0 with the line on stdout; exit 2 on a usage error.
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

class UsageError extends Error {}

/** Roles whose work a fixed procedure decides. */
const ROLES = new Set(["explain"]);

/** The variables that keep the session's model: name, flag or value, why. */
const KEEP_IF_SET = [
  ["CLAUDE_CODE_SUBAGENT_MODEL", "value", "the user chose the agents' model"],
  ["CLAUDE_CODE_USE_BEDROCK", "flag", "the sonnet alias resolves per provider"],
  ["CLAUDE_CODE_USE_VERTEX", "flag", "the sonnet alias resolves per provider"],
  ["CLAUDE_CODE_USE_FOUNDRY", "flag", "the sonnet alias resolves per provider"],
  ["ANTHROPIC_BASE_URL", "value", "a gateway may resolve the sonnet alias"],
  ["ANTHROPIC_DEFAULT_SONNET_MODEL", "value", "the sonnet alias is redefined"],
];

const isSet = (value) => value !== undefined && value !== "";

const isOn = (value) =>
  isSet(value) &&
  !["0", "false", "off", "no"].includes(value.trim().toLowerCase());

/** Whether `session` names an Opus or Fable model. */
export function isHighEnd(session) {
  return /(^|[^a-z])(opus|fable)([^a-z]|$)/i.test(session);
}

/**
 * The model for an agent in `role` started from a session on `session`:
 * `{ model: "sonnet" | null, reason }`, null meaning no `model` parameter.
 */
export function chooseAgentModel({ session, role, env = process.env }) {
  if (!ROLES.has(role)) {
    throw new UsageError(
      `unknown role "${role}": one of ${[...ROLES].join(", ")}`,
    );
  }
  const omit = (reason) => ({ model: null, reason });
  if (!isHighEnd(session)) {
    return omit(`the session runs "${session}", not an Opus or Fable model`);
  }
  const tiering = env.NAVARA_AGENT_TIERING;
  if (tiering !== undefined && tiering.trim() !== "" && !isOn(tiering)) {
    return omit(`NAVARA_AGENT_TIERING=${tiering} turns the choice off`);
  }
  for (const [name, kind, why] of KEEP_IF_SET) {
    const set = kind === "flag" ? isOn(env[name]) : isSet(env[name]);
    if (set) return omit(`${name} is set: ${why}`);
  }
  return {
    model: "sonnet",
    reason: `the session runs "${session}" and ${role} follows a fixed procedure`,
  };
}

const USAGE =
  "usage: agent-model.mjs --session <your model|unknown> --role explain";

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        session: { type: "string" },
        role: { type: "string" },
      },
    });
    if (positionals.length || values.session === undefined || !values.role) {
      throw new UsageError(USAGE);
    }
    const { model, reason } = chooseAgentModel({
      session: values.session,
      role: values.role,
    });
    console.log(`${model ?? "omit"} ${reason}`);
  } catch (error) {
    console.error(
      error instanceof UsageError || error.code?.startsWith?.("ERR_PARSE_ARGS")
        ? error.message
        : error,
    );
    process.exit(2);
  }
}
