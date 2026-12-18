// node --test skills/navara-change-explainer/scripts/statechart.test.mjs
//
// Faults planted by hand in statechart.mjs, each caught by the case named:
//   reachable check empty           -> "fails reachable for a state entered ..."
//   exits check never fails         -> "fails exits for a state whose every ..."
//   hiding check never fails        -> "fails hiding when only some steps ..."
//   invariants check never fails    -> "fails invariants when a chart state ..."
//   arrow limit ignored             -> "fails arrows above the limit"
//   state-and-parent not checked    -> "fails labels for a state that is also ..."
//   exit code always 0              -> "exits with 1 when a rule check fails"
//   groups check removed            -> "fails groups when a chart state holds ..."
//   mermaid check given no lint     -> "fails mermaid for a bad label no other ..."
//   no union of a model state's broken invariants across samples
//                                   -> "unions the invariants each sample ..."
//   --max-arrows read with Number() unchecked (NaN passes)
//                                   -> "exits with 2 on a count option that is not ..."
//   count options accept 0 (`\d+` instead of `[1-9]\d*`)
//                                   -> "exits with 2 on a count option that is not ..."
//   an input other than .jsonl read as JSONL
//                                   -> "exits with 2 without a view or on bad input"
//   main-module guard on argv[1] without its real path
//                                   -> "runs when started through a symbolic link ..."
// test-floor: the removed cases checked the Quint sampling and ITF input, which the script no longer has
// test-floor: quint-traces.test.mjs checked the Quint trace generator, which is deleted with the committed traces it wrote
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildChart,
  labelProblems,
  lintMermaid,
  mermaidId,
  runsFromJsonl,
  UsageError,
} from "./statechart.mjs";

const SCRIPT = fileURLToPath(new URL("./statechart.mjs", import.meta.url));

/** JSONL of one case through the states `s` names, e.g. ["a", "go", "b"]. */
function jsonl(...cases) {
  const lines = [];
  cases.forEach((path, c) => {
    for (let i = 0; i + 2 < path.length; i += 2) {
      const line = { case: c, from: { s: path[i] }, step: path[i + 1], to: { s: path[i + 2] } };
      if (path[i + 2].endsWith("!")) line.broken = ["rule"];
      lines.push(JSON.stringify(line));
    }
  });
  return lines.join("\n");
}

/** A view whose states are the `s` field and whose labels come from `labels`. */
function view(labels, extra = {}) {
  return {
    state: ({ s }) => (s.includes("/") ? s.replace("!", "").split("/") : s.replace("!", "")),
    step: (action) => (action in labels ? labels[action] : action),
    ...extra,
  };
}

const chart = (text, v, opts) => buildChart(runsFromJsonl(text), v, opts);
const failures = (result, name) => result.checks.find((c) => c.name === name).failures;

describe("buildChart", () => {
  it("merges steps with the same states and label into one arrow", () => {
    const result = chart(jsonl(["a", "go", "b", "back", "a", "go", "b"]), view({}));
    assert.equal(result.ok, true);
    assert.match(result.mermaid, /^ {2}a --> b : go$/m);
    assert.equal(result.mermaid.match(/a --> b/g).length, 1);
    assert.match(result.report, /\| a \| b \| go \| 2 \| go ×2 \|/);
  });

  it("joins different labels between the same states on one edge", () => {
    const result = chart(jsonl(["a", "go", "b", "back", "a", "run", "b"]), view({}));
    assert.match(result.mermaid, /a --> b : (go<br\/>run|run<br\/>go)/);
    assert.equal(result.mermaid.match(/a --> b/g).length, 1);
  });

  it("lists hidden steps and steps that change no chart state", () => {
    const result = chart(
      jsonl(["a", "go", "b", "skip", "c", "back", "a", "tick", "a"]),
      view({ skip: null, tick: null }),
    );
    assert.deepEqual(failures(result, "hiding"), []);
    assert.match(result.report, /- b -> c: 1 steps \(skip ×1\)/);
    assert.match(result.report, /- a: 1 steps \(tick ×1\)/);
  });

  it("fails reachable for a state entered only by hidden steps", () => {
    const result = chart(
      jsonl(["a", "skip", "b", "back", "a", "go", "c"]),
      view({ skip: null }),
    );
    assert.equal(result.ok, false);
    assert.deepEqual(failures(result, "reachable"), ["b is not reachable"]);
    assert.deepEqual(failures(result, "exits"), []);
  });

  it("fails exits for a state whose every step out is hidden", () => {
    const result = chart(jsonl(["a", "go", "b", "back", "a"]), view({ back: null }));
    assert.deepEqual(failures(result, "exits"), ["b has 1 steps out but no arrow out"]);
  });

  it("fails hiding when only some steps between two states are hidden", () => {
    const result = chart(jsonl(["a", "go", "b"], ["a", "skip", "b"]), view({ skip: null }));
    assert.equal(failures(result, "hiding").length, 1);
    assert.match(failures(result, "hiding")[0], /a -> b: 1 steps hidden \(skip\), 1 shown/);
  });

  it("fails invariants when a chart state merges broken and sound states", () => {
    const merged = { state: () => "one", step: () => "go" };
    const result = chart(jsonl(["a", "go", "b!"]), merged);
    assert.equal(failures(result, "invariants").length, 1);
    assert.match(result.mermaid, /class one broken/);
  });

  it("marks broken states and keeps the shortest bug path", () => {
    const result = chart(
      jsonl(["a", "go", "b", "go", "c!"], ["a", "jump", "c!"]),
      view({}, { invariants: { rule: "the rule breaks" } }),
    );
    assert.equal(result.ok, true);
    assert.match(result.mermaid, /class c broken/);
    assert.match(result.mermaid, /note right of c : the rule breaks/);
    assert.match(result.report, /Shortest sampled bug path \(case 1, 1 steps\)/);
  });

  it("fails labels with Mermaid-breaking characters or code names", () => {
    const result = chart(
      jsonl(["a{1}", "go", "b", "fetchDone", "a{1}"]),
      view({ go: "x; y" }),
    );
    const problems = failures(result, "labels");
    assert.ok(problems.some((p) => p.includes('"a{1}" contains "{"')));
    assert.ok(problems.some((p) => p.includes('"x; y" contains ";"')));
    assert.ok(problems.some((p) => p.includes("code name fetchDone")));
  });

  it("fails labels for a state that is also a parent", () => {
    const result = chart(jsonl(["p", "go", "p/q"]), view({}));
    assert.deepEqual(failures(result, "labels"), ["p is both a state and a parent"]);
  });

  it("draws one arrow from a parent when every state inside has it", () => {
    const result = chart(
      jsonl(["p/a", "next", "p/b", "reset", "x"], ["p/a", "reset", "x", "enter", "p/a"]),
      view({}),
    );
    assert.equal(result.ok, true);
    assert.match(result.mermaid, /^ {2}p --> x : reset$/m);
    assert.doesNotMatch(result.mermaid, /a --> x/);
  });

  it("unions the invariants each sample of a model state breaks", () => {
    // Sample 0 checks no invariant on b; sample 1 finds b breaking "rule".
    const lines = (cBroken) =>
      [
        { case: 0, from: { s: "a" }, step: "go", to: { s: "b" } },
        { case: 1, from: { s: "a" }, step: "go", to: { s: "b" }, broken: ["rule"] },
        { case: 2, from: { s: "a" }, step: "run", to: { s: "c" }, broken: cBroken },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n");
    const merged = view({}, { state: ({ s }) => (s === "a" ? "start" : "done") });
    assert.equal(failures(chart(lines(["rule"]), merged), "invariants").length, 0);
    assert.match(
      failures(chart(lines([]), merged), "invariants")[0] ?? "",
      /done merges model states: 1 breaking \[rule\], 1 breaking \[\]/,
    );
  });

  it("fails groups when a chart state holds model states of two groups", () => {
    const grouped = view(
      {},
      {
        state: ({ s }) => (s === "a" ? "start" : "done"),
        group: ({ s }) => (s === "b" ? "loaded" : "idle"),
      },
    );
    const result = chart(jsonl(["a", "go", "b"], ["a", "run", "c"]), grouped);
    assert.equal(result.ok, false);
    assert.deepEqual(failures(result, "groups"), ["done is in groups loaded, idle"]);
  });

  it("fails mermaid for a bad label no other check reads", () => {
    // The title of parallel regions is written into the chart only.
    const parallel = {
      title: "x; y",
      state: ({ s }) => ({ left: s[0], right: s[1] }),
      step: (action) => action,
    };
    const result = chart(jsonl(["ab", "go", "cb"]), parallel);
    assert.equal(result.ok, false);
    assert.deepEqual(failures(result, "labels"), []);
    assert.deepEqual(failures(result, "mermaid"), ['label "x; y" contains {, } or ;']);
  });

  it("fails arrows above the limit", () => {
    const result = chart(jsonl(["a", "go", "b", "back", "a"]), view({}), { maxArrows: 1 });
    assert.deepEqual(failures(result, "arrows"), ["2 arrows"]);
  });

  it("draws parallel regions", () => {
    const parallel = {
      state: ({ s }) => ({ left: s[0], right: s[1] }),
      step: (action) => action,
    };
    const result = chart(jsonl(["ab", "go", "cb", "turn", "cd"]), parallel);
    assert.equal(result.ok, true);
    assert.match(result.mermaid, /^ {4}--$/m);
    assert.match(result.mermaid, /a --> c : go/);
    assert.match(result.mermaid, /b --> d : turn/);
  });

  it("rejects a view state that is no label", () => {
    assert.throws(() => chart(jsonl(["a", "go", "b"]), { state: () => 3, step: () => "x" }), UsageError);
  });
});

describe("labels and IDs", () => {
  it("makes IDs that are no Mermaid keyword", () => {
    const taken = new Set();
    assert.equal(mermaidId("End", taken), "end2");
    assert.equal(mermaidId("state", taken), "state2");
    assert.equal(mermaidId("Waiting for its delay", taken), "waitingForItsDelay");
    assert.equal(mermaidId("読み込み中", taken), "s");
    assert.equal(mermaidId("読み込み完了", taken), "s2");
  });

  it("lints keyword IDs and bad labels in Mermaid text", () => {
    const text = 'stateDiagram-v2\n  state "x;y" as a\n  end --> a : go\n  a --> b : {z}\n';
    assert.deepEqual(lintMermaid(text), [
      'label "x;y" contains {, } or ;',
      "ID end is a Mermaid keyword",
      'label "{z}" contains {, } or ;',
    ]);
  });

  it("accepts brackets and plain words that are also variable names", () => {
    assert.deepEqual(labelProblems("the tile loads [while the layer exists]", ["tile", "layer"]), []);
    assert.equal(labelProblems("", []).length, 1);
  });
});

describe("inputs", () => {
  it("splits a JSONL case where a step does not start where the last ended", () => {
    const text = [
      '{"case":0,"from":{"s":"a"},"step":"go","to":{"s":"b"}}',
      '{"case":0,"from":{"s":"c"},"step":"go","to":{"s":"d"},"args":"1"}',
    ].join("\n");
    const runs = runsFromJsonl(text);
    assert.equal(runs.length, 2);
    assert.deepEqual(runs[1].steps[0].picks, { args: "1" });
  });

});

describe("command line", () => {
  const dir = mkdtempSync(join(tmpdir(), "statechart-test-"));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  const goodView = join(dir, "view.mjs");
  writeFileSync(goodView, "export const state = ({ s }) => s;\nexport const step = (a) => a;\n");
  const hidingView = join(dir, "hiding.mjs");
  writeFileSync(hidingView, "export const state = ({ s }) => s;\nexport const step = () => null;\n");
  const steps = join(dir, "steps.jsonl");
  writeFileSync(steps, jsonl(["a", "go", "b", "back", "a"]));

  it("exits with 0 and writes the chart and the report", () => {
    const out = join(dir, "ok");
    const result = run(steps, `--view=${goodView}`, `--out=${out}`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(join(out, "chart.mmd"), "utf8"), /^stateDiagram-v2/);
    assert.match(readFileSync(join(out, "report.md"), "utf8"), /## Rule checks/);
  });

  it("exits with 1 when a rule check fails", () => {
    const result = run(steps, `--view=${hidingView}`, `--out=${join(dir, "fail")}`);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL exits/);
  });

  it("exits with 2 without a view or on bad input", () => {
    assert.equal(run(steps).status, 2);
    const bad = join(dir, "bad.jsonl");
    writeFileSync(bad, "{not json}\n");
    const result = run(bad, `--view=${goodView}`, `--out=${dir}`);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /line 1/);
    const itf = join(dir, "trace.itf.json");
    writeFileSync(itf, "{}\n");
    const other = run(itf, `--view=${goodView}`, `--out=${dir}`);
    assert.equal(other.status, 2);
    assert.match(other.stderr, /not a \.jsonl file/);
  });

  it("exits with 2 on a count option that is not a positive integer", () => {
    for (const option of ["--max-arrows"]) {
      for (const value of ["l", "0", "-3", "2.5", ""]) {
        const result = run(steps, `--view=${goodView}`, `--out=${join(dir, "count")}`, `${option}=${value}`);
        assert.equal(result.status, 2, `${option}=${value}: ${result.stdout}`);
        assert.match(result.stderr, new RegExp(`${option} must be a positive integer`));
      }
    }
  });

});

describe("the command line", () => {
  it("runs when started through a symbolic link to its directory", () => {
    const link = join(mkdtempSync(join(tmpdir(), "statechart-link-")), "scripts");
    symlinkSync(dirname(SCRIPT), link);
    const r = spawnSync(process.execPath, [join(link, "statechart.mjs"), "--no-such-option"], { encoding: "utf8" });
    rmSync(dirname(link), { recursive: true, force: true });
    assert.equal(r.status, 2, r.stdout + r.stderr);
  });
});
