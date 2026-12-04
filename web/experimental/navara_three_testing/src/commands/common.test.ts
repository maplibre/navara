// Faults planted by hand in common.ts, each caught here: judge putting "not
// run" before a finding, exitCode passing no row and exiting 0 on a row not
// run, pageProblems dropping failed requests or errors, problemsSince
// counting failed requests or errors from before the mark, runNotCounted
// ignoring idle, measuredExit always 0, parseGrid taking "0" without
// allowZero, readCases accepting an empty selection
// or dropping a name --only gives that the file lacks; intOption accepting
// a non-integer; parseVariants accepting repeated names or names with other
// characters; captureTag in the old form (`a` round 2 = variant `a2`).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  captureTag,
  exitCode,
  intOption,
  judge,
  measuredExit,
  pageProblems,
  parseGrid,
  parseVariants,
  problemsSince,
  readCases,
  runNotCounted,
} from "./common.js";

describe("judge and exitCode", () => {
  it("lets a finding win over a reason the row did not run", () => {
    expect(judge(["a", false, undefined], ["b"])).toEqual({
      verdict: "fail",
      reasons: ["a"],
    });
    expect(judge([false], ["b", false])).toEqual({
      verdict: "not run",
      reasons: ["b"],
    });
    expect(judge([false, undefined], [false])).toEqual({
      verdict: "pass",
      reasons: [],
    });
  });

  it("exits 1 on a failure, 2 on a row not run or no row, else 0", () => {
    const pass = judge([]);
    const fail = judge(["x"]);
    const notRun = judge([], ["y"]);
    expect(exitCode([pass, notRun, fail])).toBe(1);
    expect(exitCode([pass, notRun])).toBe(2);
    expect(exitCode([])).toBe(2);
    expect(exitCode([pass, pass])).toBe(0);
    expect(measuredExit(1)).toBe(0);
    expect(measuredExit(0)).toBe(2);
  });
});

describe("page problems", () => {
  it("counts failed requests and errors, naming the first", () => {
    expect(pageProblems({ errors: [], failedRequests: [] })).toEqual([]);
    expect(
      pageProblems({
        errors: ["boom"],
        failedRequests: ["503 GET https://a", "404 GET https://b"],
      }),
    ).toEqual([
      "2 failed requests (first: 503 GET https://a)",
      "1 page error (first: boom)",
    ]);
  });

  it("charges only what a page logged since the mark", () => {
    const page = { errors: ["old"], failedRequests: ["404 GET https://old"] };
    const since = problemsSince(page);
    expect(since()).toEqual([]);
    page.failedRequests.push("net::ERR_FAILED GET https://c");
    expect(since()).toEqual([
      "1 failed request (first: net::ERR_FAILED GET https://c)",
    ]);
  });

  it("does not count a measured run that never settled or logged problems", () => {
    const clean = { idle: true, errors: [], failedRequests: [] };
    expect(runNotCounted("a2", clean)).toEqual([]);
    expect(runNotCounted("a2", { ...clean, idle: false })).toEqual([
      "a2 did not settle",
    ]);
    expect(runNotCounted("b", { ...clean, errors: ["x"] })).toEqual([
      "b 1 page error (first: x)",
    ]);
  });
});

describe("option parsing", () => {
  it("reads a grid or rejects it", () => {
    expect(parseGrid("19x15", "grid")).toEqual([19, 15]);
    expect(parseGrid("0", "pick-grid", true)).toEqual([0, 0]);
    expect(() => parseGrid("0", "grid")).toThrow(/--grid/);
    expect(() => parseGrid("7x", "grid")).toThrow(/--grid/);
    expect(() => parseGrid("0x5", "grid")).toThrow(/--grid/);
  });

  it("reads an integer option or rejects it", () => {
    expect(intOption("240", "frames")).toBe(240);
    expect(intOption("0", "converge", 0)).toBe(0);
    for (const bad of ["abc", "", "2.5", "0", "-3", "1e3"]) {
      expect(() => intOption(bad, "frames")).toThrow(/--frames/);
    }
  });

  it("rejects repeated or unsafe variant names, so capture tags stay unique", () => {
    expect(parseVariants("a=5173,b=http://h:5174/")).toEqual([
      { name: "a", origin: "http://localhost:5173" },
      { name: "b", origin: "http://h:5174" },
    ]);
    expect(() => parseVariants("a=5173,a=5174")).toThrow(/"a" is repeated/);
    expect(() => parseVariants("a~2=5173")).toThrow(/a~2/);
    const tags = ["a", "a2"].flatMap((v) =>
      [0, 1, 2].map((r) => captureTag(v, r)),
    );
    expect(new Set(tags).size).toBe(6);
    expect(captureTag("a", 0)).toBe("a");
  });

  const dir = mkdtempSync(path.join(tmpdir(), "navara-testing-"));
  afterAll(() => rmSync(dir, { recursive: true }));

  it("rejects a cases file that leaves no case", () => {
    const file = path.join(dir, "cases.json");
    writeFileSync(file, JSON.stringify([{ name: "a", path: "/a" }]));
    expect(readCases(file).map((c) => c.name)).toEqual(["a"]);
    expect(() => readCases(file, "b")).toThrow(/"b" not in .*: a$/);
    expect(() => readCases(file, "a,b")).toThrow(/"b" not in/);
    expect(readCases(file, "a").map((c) => c.name)).toEqual(["a"]);
    writeFileSync(file, "[]");
    expect(() => readCases(file)).toThrow(/no cases/);
  });
});
