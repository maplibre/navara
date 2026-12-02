import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  ToolError,
  UsageError,
  ViolationError,
  compactTrace,
  fromItf,
  generate,
  main,
  parseCli,
  parseObservations,
  sha256,
} from "./quint-traces.mjs";

const int = (n) => ({ "#bigint": String(n) });
const none = { tag: "None", value: { "#tup": [] } };
const some = (v) => ({ tag: "Some", value: v });

/** An ITF state of an instance `inst` of module `m` with variables `level` and `drawn`. */
function state(action, picks, level, drawn) {
  return {
    "inst::m::level": int(level),
    "inst::m::drawn": { "#set": drawn.map(int) },
    "mbt::actionTaken": action,
    "mbt::nondetPicks": picks,
  };
}

const ITF = {
  states: [
    state("init", { l: some(int(2)), t: none }, 2, []),
    state("pass", { l: none, t: none }, 2, []),
    state("deliver", { l: none, t: some(int(3)) }, 2, []),
    state("pass", { l: none, t: none }, 2, [3, 2]),
    state("setView", { l: some(int(1)), t: none }, 1, [3, 2]),
  ],
};

const tmp = mkdtempSync(join(tmpdir(), "quint-traces-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe("fromItf", () => {
  it("converts ITF values to plain JSON", () => {
    assert.equal(fromItf(int(-5)), -5);
    assert.deepEqual(fromItf({ "#set": [int(3), int(1), int(2)] }), [1, 2, 3]);
    assert.deepEqual(fromItf({ "#tup": [int(1), "a"] }), [1, "a"]);
    assert.deepEqual(fromItf({ "#map": [[int(0), { tag: "Idle", value: { "#tup": [] } }]] }), [
      [0, "Idle"],
    ]);
    assert.deepEqual(fromItf({ tag: "Some", value: int(4) }), { Some: 4 });
    assert.deepEqual(fromItf({ a: int(1), b: [true] }), { a: 1, b: [true] });
    assert.equal(fromItf("text"), "text");
  });

  it("rejects what JSON cannot hold exactly", () => {
    assert.throws(() => fromItf(int("9007199254740993")), ToolError);
    assert.throws(() => fromItf({ "#unserializable": "f" }), ToolError);
  });
});

describe("compactTrace", () => {
  it("keeps the picks made and the variables changed", () => {
    assert.deepEqual(compactTrace(ITF, ["level", "drawn"]), [
      ["init", { l: 2 }, { level: 2, drawn: [] }],
      "pass",
      ["deliver", { t: 3 }],
      ["pass", {}, { drawn: [2, 3] }],
      ["setView", { l: 1 }, { level: 1 }],
    ]);
  });

  it("fails on a variable that is missing or ambiguous", () => {
    assert.throws(() => compactTrace(ITF, ["data"]), /data: 0 matches/);
    const twice = { states: [{ ...ITF.states[0], "other::m::level": int(1) }] };
    assert.throws(() => compactTrace(twice, ["level"]), /level: 2 matches/);
  });

  it("fails on a trace without action names", () => {
    const anonymous = { states: [{ ...ITF.states[0], "mbt::actionTaken": "" }] };
    assert.throws(() => compactTrace(anonymous, ["level"]), /--mbt/);
    assert.throws(() => compactTrace({ states: [] }, ["level"]), ToolError);
  });
});

describe("parseObservations", () => {
  it("reads every count, zero included", () => {
    const stdout = [
      "[ok] No violation found (774ms).",
      "Observations:",
      "rootHeldUnbuilt was observed in 0 trace(s) out of 300 explored (0.00%)",
      "zoomOutHeld was observed in 146 trace(s) out of 300 explored (48.67%)",
      "  zoomInHeld was observed in 9 trace(s) out of 300 explored",
    ].join("\n");
    assert.deepEqual(parseObservations(stdout), { rootHeldUnbuilt: 0, zoomOutHeld: 146 });
  });
});

describe("parseCli", () => {
  it("applies the defaults", () => {
    const options = parseCli(["a/m.qnt", "--main", "x,y", "--vars", "drawn"]);
    assert.deepEqual(options.mains, ["x", "y"]);
    assert.deepEqual(options.vars, ["drawn"]);
    assert.equal(options.seed, "7");
    assert.equal(options.traces, 300);
    assert.equal(options.steps, 30);
    assert.ok(options.outDir.endsWith("a"));
  });

  it("rejects incomplete or unknown options", () => {
    assert.throws(() => parseCli(["m.qnt", "--vars", "drawn"]), UsageError);
    assert.throws(() => parseCli(["m.qnt", "--main", "x"]), UsageError);
    assert.throws(() => parseCli(["--main", "x", "--vars", "d"]), UsageError);
    assert.throws(() => parseCli(["m.qnt", "--main", "x", "--vars", "d", "--seeds", "1"]), UsageError);
    assert.throws(() => parseCli(["m.qnt", "--main", "x", "--vars", "d", "--traces", "0"]), UsageError);
  });

  it("exits 2 on a usage error", () => {
    assert.equal(main(["m.qnt", "--bogus"]), 2);
  });
});

describe("generate", () => {
  const model = join(tmp, "m.qnt");
  writeFileSync(model, "module m {}\n");

  /** A fake `quint run` that writes `count` copies of ITF and exits with `status`. */
  function fakeQuint({ count, status = 0, stdout = "" }) {
    const calls = [];
    const run = (args) => {
      calls.push(args);
      const out = args.find((a) => a.startsWith("--out-itf=")).slice("--out-itf=".length);
      for (let i = 0; i < count; i++) {
        writeFileSync(out.replace("{seq}", String(i)), JSON.stringify(ITF));
      }
      return { status, stdout, stderr: "" };
    };
    return { run, calls };
  }

  const options = (outDir) => ({
    model,
    mains: ["inst"],
    vars: ["level", "drawn"],
    seed: "11",
    traces: 2,
    steps: 4,
    outDir,
  });

  it("writes a header with the model hash, then one trace per line", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    const fake = fakeQuint({ count: 2, stdout: "x was observed in 1 trace(s) out of 2 explored" });
    const [{ path }] = generate(options(outDir), fake.run);
    assert.equal(path, join(outDir, "m.inst.jsonl"));
    const lines = readFileSync(path, "utf8").split("\n");
    assert.equal(lines.at(-1), "", "the file ends with a newline");
    const header = JSON.parse(lines[0]);
    assert.equal(header.sha256, sha256(readFileSync(model)));
    assert.deepEqual(
      { ...header, model: undefined, sha256: undefined },
      {
        model: undefined,
        sha256: undefined,
        quint: "0.34.0",
        main: "inst",
        seed: "11",
        traces: 2,
        steps: 4,
        vars: ["level", "drawn"],
        observations: { x: 1 },
      },
    );
    assert.deepEqual(JSON.parse(lines[1]), compactTrace(ITF, ["level", "drawn"]));
    assert.equal(lines.length, 4);
    const args = fake.calls[0];
    for (const arg of ["--main=inst", "--seed=11", "--max-samples=2", "--n-traces=2", "--max-steps=4", "--mbt"]) {
      assert.ok(args.includes(arg), arg);
    }
  });

  it("writes nothing when the model violates an invariant", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    assert.throws(() => generate(options(outDir), fakeQuint({ count: 2, status: 1 }).run), ViolationError);
    assert.deepEqual(readdirSync(outDir), []);
  });

  it("fails on a quint error or a missing trace", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    assert.throws(() => generate(options(outDir), fakeQuint({ count: 2, status: 2 }).run), ToolError);
    // Killed by a signal.
    assert.throws(() => generate(options(outDir), fakeQuint({ count: 2, status: null }).run), ToolError);
    assert.throws(() => generate(options(outDir), fakeQuint({ count: 1 }).run), /wrote 1 traces, expected 2/);
    assert.deepEqual(readdirSync(outDir), []);
  });
});

// Faults planted by hand in quint-traces.mjs, each seen failing this file:
// sets left unsorted; unsafe integers or `#unserializable` accepted; a
// variant without value kept as an object; `None` picks kept; every variable
// written on every step; no bare action step; an ambiguous, missing-action or
// empty trace accepted; a violation (exit 1), a signal or quint error, or a
// missing trace ignored; the hash, seed, max steps or observations (zero
// counts included) not passed through; `--traces 0`, a missing `--main` or
// two model files accepted; a usage error exiting 1; no final newline.
