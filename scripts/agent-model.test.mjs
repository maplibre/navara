// node --test scripts/agent-model.test.mjs
//
// Faults planted by hand in a copy of agent-model.mjs (25, all caught), each
// caught by the case named:
//   implement accepted as a role, role check removed
//                               -> "rejects any role but explain"
//                                  (the second also "exits with 2 on a usage error")
//   no word boundary around opus/fable
//                               -> "keeps the session's model on any other session ..."
//   fable dropped, match made case-sensitive
//                               -> "picks sonnet for explain ..."
//   each of the six KEEP_IF_SET entries dropped
//                               -> "keeps the session's model when a variable ..."
//   value variables read as flags, ANTHROPIC_BASE_URL made a flag
//                               -> "reads a value variable set to anything ..."
//   flags read as values, _VERTEX or _FOUNDRY made a value, an empty value
//   counted as set              -> "reads a provider flag set to 0, ..."
//   "0" read as on, value not trimmed and lowercased
//                               -> "reads a provider flag set to 0, ..." and
//                                  "turns the choice off with NAVARA_AGENT_TIERING=0, ..."
//   "no" read as on, NAVARA_AGENT_TIERING ignored, an empty one read as off
//                               -> "turns the choice off with NAVARA_AGENT_TIERING=0, ..."
//   missing --session accepted, positional accepted, exit 0 on a usage error
//                               -> "exits with 2 on a usage error"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chooseAgentModel, isHighEnd } from "./agent-model.mjs";

const SCRIPT = fileURLToPath(new URL("./agent-model.mjs", import.meta.url));

const FLAG_VARS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];
const VALUE_VARS = [
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
];
const KEEP_VARS = [...VALUE_VARS, ...FLAG_VARS];
const SESSIONS = {
  highEnd: [
    "claude-opus-5-5",
    "claude-fable-5-2",
    "Opus 5.5",
    "opus[1m]",
    "us.anthropic.claude-opus-5-5-v1:0",
  ],
  other: [
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "Sonnet 5.5",
    "unknown",
    "",
    "octopus-1",
  ],
};
const ROLES = ["explain"];

const pick = (session, role, env = {}) =>
  chooseAgentModel({ session, role, env }).model;

describe("chooseAgentModel", () => {
  it("picks sonnet for explain from an Opus or Fable session", () => {
    for (const session of SESSIONS.highEnd) {
      assert.equal(pick(session, "explain"), "sonnet", session);
    }
  });

  it("keeps the session's model on any other session, the unknown one included", () => {
    for (const session of SESSIONS.other) {
      for (const role of ROLES)
        assert.equal(pick(session, role), null, `${session} ${role}`);
    }
  });

  it("keeps the session's model when a variable the user set decides it", () => {
    for (const name of KEEP_VARS) {
      const { model, reason } = chooseAgentModel({
        session: "claude-opus-5-5",
        role: "explain",
        env: {
          [name]: name.startsWith("CLAUDE_CODE_USE")
            ? "1"
            : "claude-sonnet-4-5",
        },
      });
      assert.equal(model, null, name);
      assert.match(reason, new RegExp(name));
    }
  });

  it("reads a provider flag set to 0, false or empty as unset", () => {
    for (const name of FLAG_VARS) {
      for (const value of ["0", "false", "FALSE", ""]) {
        assert.equal(
          pick("claude-opus-5-5", "explain", { [name]: value }),
          "sonnet",
          `${name}=${value}`,
        );
      }
    }
  });

  it("reads a value variable set to anything but the empty string as set, 0 and off included", () => {
    for (const name of VALUE_VARS) {
      for (const value of ["0", "off", "false", " "]) {
        assert.equal(
          pick("claude-opus-5-5", "explain", { [name]: value }),
          null,
          `${name}=${JSON.stringify(value)}`,
        );
      }
      assert.equal(
        pick("claude-opus-5-5", "explain", { [name]: "" }),
        "sonnet",
        name,
      );
    }
  });

  it("turns the choice off with NAVARA_AGENT_TIERING=0, false, off or no", () => {
    for (const value of ["0", "false", "off", " Off ", "no"]) {
      assert.equal(
        pick("claude-opus-5-5", "explain", { NAVARA_AGENT_TIERING: value }),
        null,
        value,
      );
    }
    for (const value of ["1", "", " "]) {
      assert.equal(
        pick("claude-opus-5-5", "explain", { NAVARA_AGENT_TIERING: value }),
        "sonnet",
        JSON.stringify(value),
      );
    }
  });

  it("never names a model other than sonnet, and names one only from a high-end session", () => {
    const envs = [
      {},
      ...KEEP_VARS.map((name) => ({ [name]: "1" })),
      { NAVARA_AGENT_TIERING: "0" },
    ];
    for (const session of [...SESSIONS.highEnd, ...SESSIONS.other]) {
      for (const role of ROLES) {
        for (const env of envs) {
          const model = pick(session, role, env);
          assert.ok(model === null || model === "sonnet", `${session} ${role}`);
          if (model) assert.ok(isHighEnd(session), session);
        }
      }
    }
  });

  it("rejects any role but explain", () => {
    for (const role of ["implement", "review", "plan", "investigate"]) {
      assert.throws(
        () => pick("claude-opus-5-5", role),
        new RegExp(`unknown role "${role}"`),
      );
    }
  });
});

describe("agent-model.mjs", () => {
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });

  it("prints the model and why on one line", () => {
    const result = run(["--session", "claude-opus-5-5", "--role", "explain"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^sonnet \S.*\n$/);
  });

  it("prints omit for the session's model and reads the variables of its environment", () => {
    const result = run(["--session", "claude-opus-5-5", "--role", "explain"], {
      CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^omit CLAUDE_CODE_SUBAGENT_MODEL is set/);
  });

  it("accepts an empty session as unknown", () => {
    const result = run(["--session", "", "--role", "explain"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^omit /);
  });

  it("exits with 2 on a usage error", () => {
    for (const args of [
      ["--role", "explain"],
      ["--session", "claude-opus-5-5"],
      ["--session", "claude-opus-5-5", "--role", "implement"],
      ["--session", "claude-opus-5-5", "--role", "explain", "extra"],
      [
        "--session",
        "claude-opus-5-5",
        "--role",
        "implement",
        "--model",
        "opus",
      ],
    ]) {
      const result = run(args);
      assert.equal(result.status, 2, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
    }
  });
});
