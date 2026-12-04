// node --test scripts/quint-traces.test.mjs
//
// Faults planted by hand in quint-traces.mjs, each with the test that caught it
// (run on a copy outside the repository with
// `--test-skip-pattern="finds the quint this repository pins"`):
//   sets left unsorted: "converts ITF values to plain JSON"
//   unsafe integers accepted: "rejects what JSON cannot hold exactly"
//   `#unserializable` accepted: "rejects what JSON cannot hold exactly"
//   a variant without value kept as an object: "converts ITF values to plain JSON"
//   `None` picks kept: "keeps the picks made and the variables changed"
//   every variable written on every step: "keeps the picks made and the variables changed"
//   no bare action step: "keeps the picks made and the variables changed"
//   an ambiguous variable accepted: "fails on a variable that is missing or ambiguous"
//   an empty action name accepted: "fails on a trace without action names"
//   a trace without states accepted: "fails on a trace without action names"
//   a violation ignored: "writes nothing when the model violates an invariant"
//   every exit 1 taken for a violation: "reports any other failing run as a tool error"
//   a signal or other non-zero exit ignored: "reports any other failing run as a tool error"
//   a missing trace ignored: "reports any other failing run as a tool error"
//   a run without observation counts accepted: "fails on a run that prints no observation counts"
//   a zero observation count dropped: "reads every count, zero included"
//   observations not written: "writes a header with the model hash, then one trace per line"
//   colour left on: "runs quint with colour turned off"
//   the given quint command ignored: "runs the installed CLI at the pinned version"
//   quint not listed in package.json accepted: "asks for pnpm install when quint is missing or another version"
//   another installed version accepted: "asks for pnpm install when quint is missing or another version"
//   the header's version not the installed one: "writes a header with the model hash, then one trace per line"
//   `--backend=typescript` not passed: "writes a header with the model hash, then one trace per line"
//   the backend not in the header: "writes a header with the model hash, then one trace per line"
//   the hash, seed or max steps not passed: "writes a header with the model hash, then one trace per line"
//   no final newline: "writes a header with the model hash, then one trace per line"
//   CRLF hashed as is: "hashes the model the same with CRLF and LF line ends"
//   a missing output directory not created: "creates an output directory that does not exist yet"
//   each instance written before the next one ran: "writes no instance when a later one fails"
//   `--traces 0`, a missing `--main` or two model files accepted: "rejects incomplete or unknown options"
//   a usage error exiting 1: "exits 2 on a usage error"
//   the main-module guard on argv[1] without its real path:
//     entry-guard.test.mjs "scripts/quint-traces.mjs started through a symbolic link ..."

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  installedQuint,
  main,
  parseCli,
  parseObservations,
  runQuint,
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
  const OBSERVED = "x was observed in 1 trace(s) out of 2 explored";
  const VIOLATION = "[violation] Found an issue (27ms at 926 traces/second).\n" + OBSERVED;

  /**
   * A fake `quint run` that writes `count` copies of ITF and exits with
   * `status`; `byMain` overrides these per `--main`.
   */
  function fakeQuint({ count, status = 0, stdout = OBSERVED, stderr = "", byMain = {} }) {
    const calls = [];
    const run = (args) => {
      calls.push(args);
      const main = args.find((a) => a.startsWith("--main=")).slice("--main=".length);
      const r = { count, status, stdout, stderr, ...byMain[main] };
      const out = args.find((a) => a.startsWith("--out-itf=")).slice("--out-itf=".length);
      for (let i = 0; i < r.count; i++) {
        writeFileSync(out.replace("{seq}", String(i)), JSON.stringify(ITF));
      }
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    return { version: "0.0.0-fake", run, calls };
  }

  const options = (outDir, mains = ["inst"]) => ({
    model,
    mains,
    vars: ["level", "drawn"],
    seed: "11",
    traces: 2,
    steps: 4,
    outDir,
  });

  it("writes a header with the model hash, then one trace per line", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    const fake = fakeQuint({ count: 2 });
    const [{ path }] = generate(options(outDir), fake);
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
        quint: "0.0.0-fake",
        backend: "typescript",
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
    for (const arg of ["--backend=typescript", "--main=inst", "--seed=11", "--max-samples=2", "--n-traces=2", "--max-steps=4", "--mbt"]) {
      assert.ok(args.includes(arg), arg);
    }
  });

  it("writes nothing when the model violates an invariant", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    const fake = fakeQuint({ count: 2, status: 1, stdout: VIOLATION });
    assert.throws(() => generate(options(outDir), fake), ViolationError);
    assert.deepEqual(readdirSync(outDir), []);
  });

  it("reports any other failing run as a tool error", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    // quint exits 1 for a missing main module or a parse error too.
    const missingMain = { stdout: "", stderr: "error: [QNT405] Main module inst not found\n" };
    for (const fake of [
      fakeQuint({ count: 0, status: 1, ...missingMain }),
      fakeQuint({ count: 0, status: 1, stdout: "", stderr: "Error [QNT000]: mismatched input" }),
      fakeQuint({ count: 2, status: 2 }),
      // Killed by a signal.
      fakeQuint({ count: 2, status: null }),
    ]) {
      assert.throws(() => generate(options(outDir), fake), (e) => e instanceof ToolError);
    }
    assert.throws(() => generate(options(outDir), fakeQuint({ count: 1 })), /wrote 1 traces, expected 2/);
    assert.deepEqual(readdirSync(outDir), []);
  });

  it("fails on a run that prints no observation counts", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    const coloured = "\u001b[33mx\u001b[39m was observed in \u001b[32m1\u001b[39m trace(s)";
    for (const stdout of ["", coloured]) {
      assert.throws(() => generate(options(outDir), fakeQuint({ count: 2, stdout })), /no observation counts/);
    }
    assert.deepEqual(readdirSync(outDir), []);
  });

  it("writes no instance when a later one fails", () => {
    const outDir = mkdtempSync(join(tmp, "out-"));
    const fake = fakeQuint({ count: 2, byMain: { second: { status: 1, stdout: VIOLATION } } });
    assert.throws(() => generate(options(outDir, ["first", "second"]), fake), ViolationError);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(readdirSync(outDir), []);
  });

  it("creates an output directory that does not exist yet", () => {
    const outDir = join(mkdtempSync(join(tmp, "out-")), "nested", "dir");
    const [{ path }] = generate(options(outDir), fakeQuint({ count: 2 }));
    assert.ok(readFileSync(path, "utf8").length > 0);
  });

  it("hashes the model the same with CRLF and LF line ends", () => {
    const crlf = join(tmp, "crlf.qnt");
    writeFileSync(crlf, "module m {}\r\n// a\r\n");
    const lf = join(tmp, "lf.qnt");
    writeFileSync(lf, "module m {}\n// a\n");
    const hashOf = (path) => {
      const outDir = mkdtempSync(join(tmp, "out-"));
      const [{ path: out }] = generate({ ...options(outDir), model: path }, fakeQuint({ count: 2 }));
      return JSON.parse(readFileSync(out, "utf8").split("\n")[0]).sha256;
    };
    assert.equal(hashOf(crlf), hashOf(lf));
    assert.equal(hashOf(lf), sha256(Buffer.from("module m {}\n// a\n")));
  });
});

describe("installedQuint", () => {
  /** A repository root that pins `pinned` and has `installed` in node_modules. */
  function root({ pinned, installed }) {
    const dir = mkdtempSync(join(tmp, "root-"));
    const devDependencies = pinned ? { "@informalsystems/quint": pinned } : {};
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies }));
    if (installed) {
      const pkg = join(dir, "node_modules", "@informalsystems", "quint");
      mkdirSync(join(pkg, "dist"), { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ name: "@informalsystems/quint", version: installed, bin: { quint: "dist/cli.js" } }),
      );
      writeFileSync(join(pkg, "dist", "cli.js"), "console.log(`quint ${process.argv.slice(2).join(' ')}`);\n");
    }
    return dir;
  }

  it("runs the installed CLI at the pinned version", () => {
    const quint = installedQuint(root({ pinned: "0.34.0", installed: "0.34.0" }));
    assert.equal(quint.version, "0.34.0");
    assert.deepEqual(quint.run(["run", "m.qnt"]), { status: 0, stdout: "quint run m.qnt\n", stderr: "" });
  });

  it("asks for pnpm install when quint is missing or another version", () => {
    assert.throws(() => installedQuint(root({ pinned: "0.34.0" })), /not installed: run `pnpm install`/);
    assert.throws(
      () => installedQuint(root({ pinned: "0.34.0", installed: "0.33.0" })),
      /0\.33\.0 is installed, package\.json pins 0\.34\.0: run `pnpm install`/,
    );
    assert.throws(() => installedQuint(root({ installed: "0.34.0" })), /does not list/);
  });

  it("finds the quint this repository pins", () => {
    const pinned = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).devDependencies[
      "@informalsystems/quint"
    ];
    assert.equal(installedQuint().version, pinned);
  });
});

describe("runQuint", () => {
  it("runs quint with colour turned off", () => {
    const fake = join(tmp, "fake-quint.mjs");
    writeFileSync(fake, "console.log(`${process.env.FORCE_COLOR} ${process.env.NO_COLOR} ${process.argv[2]}`);\n");
    const saved = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
    try {
      const { status, stdout } = runQuint(["run"], [process.execPath, fake]);
      assert.equal(status, 0);
      assert.equal(stdout, "0 1 run\n");
    } finally {
      if (saved === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = saved;
    }
  });
});
