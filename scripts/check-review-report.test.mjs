// node --test scripts/check-review-report.test.mjs
//
// Faults planted by hand in a copy of check-review-report.mjs, each caught by
// the case named:
//   unknown keys accepted          -> "reports each unfilled or malformed key"
//   round not checked              -> "reports each unfilled or malformed key"
//   id checked as text only (an integer id refused), or not checked
//                                  -> "reports each unfilled or malformed key"
//   empty or dash text accepted    -> "reports each unfilled or malformed key"
//   a flag given as "yes" accepted -> "reports each unfilled or malformed key"
//   where without a line accepted  -> "reports each unfilled or malformed key"
//   any ranAt accepted             -> "reports each unfilled or malformed key"
//   a reviewer's verdict accepted  -> "the reviewer leaves the verdict null ..."
//   verdict required from the reviewer
//                                  -> "the reviewer leaves the verdict null ..."
//   any verdict accepted from the lead
//                                  -> "the lead's file needs a verdict ..."
//   Out of scope allowed on added code
//                                  -> "the lead's file needs a verdict ..."
//   a file without a findings list read as zero findings
//                                  -> "exits 2 on a usage error or a file it cannot read"
//   exit 0 on a problem            -> "the CLI exits 1 on a problem, 0 when clean ..."
//   only the first file checked    -> "the CLI exits 1 on a problem, 0 when clean ..."
//   main-module guard on argv[1] without its real path
//                                  -> "the CLI exits 1 on a problem, 0 when clean ..."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check } from "./check-review-report.mjs";

const SCRIPT = fileURLToPath(new URL("./check-review-report.mjs", import.meta.url));

/** A finding as the reviewer hands it over, with `patch` applied. */
const finding = (patch = {}) => ({
  round: 1,
  id: "1",
  where: "src/a.mjs:3",
  claim: "the loop drops the last row",
  scenario: "visibleTiles(2, {0..1, 0..1}) misses (1, 1)",
  behaviourBug: true,
  addedByChange: true,
  ruleChecked: "PLAN.md criterion 1",
  engineCodeRead: "none cited",
  evidence: "node -e '…' printed 1 tile, 4 expected",
  ranAt: "1a2b3c4 diff 0f1e2d3c",
  verdict: null,
  ...patch,
});
const checks = (problems) => problems.map((p) => p.split(" ").slice(0, 2).join(" "));

test("passes a filled reviewer file, and zero findings", () => {
  assert.deepEqual(check({ findings: [finding(), finding({ id: "2", where: "src/b.mjs:9-12", ranAt: "not run", addedByChange: false })] }, { reviewer: true }), []);
  assert.deepEqual(check({ findings: [] }, { reviewer: true }), []);
  assert.deepEqual(check({ findings: [] }), []);
});

test("reports each unfilled or malformed key", () => {
  const findings = [
    finding({ extra: 1 }),
    finding({ round: 0 }),
    finding({ claim: "" }),
    finding({ evidence: "—" }),
    finding({ behaviourBug: "yes" }),
    finding({ where: "skills/x/SKILL.md \"When\"" }),
    finding({ ranAt: "yesterday" }),
    finding({ id: "" }),
    finding({ id: 2 }),
  ];
  delete findings[2].scenario;
  assert.deepEqual(checks(check({ findings }, { reviewer: true, file: "f.json" })), [
    "key f.json:findings[0]",
    "round f.json:findings[1]",
    "empty f.json:findings[2]",
    "empty f.json:findings[2]",
    "empty f.json:findings[3]",
    "flag f.json:findings[4]",
    "where f.json:findings[5]",
    "ran-at f.json:findings[6]",
    "id f.json:findings[7]",
  ]);
});

test("the reviewer leaves the verdict null, which the lead's file may not", () => {
  assert.deepEqual(checks(check({ findings: [finding({ verdict: "Adopt" })] }, { reviewer: true, file: "f" })), ["verdict f:findings[0]"]);
  assert.deepEqual(check({ findings: [finding({ verdict: undefined })] }, { reviewer: true }), []);
});

test("the lead's file needs a verdict, never Out of scope on added code", () => {
  assert.deepEqual(checks(check({ findings: [finding()] }, { file: "f" })), ["verdict f:findings[0]"]);
  assert.deepEqual(checks(check({ findings: [finding({ verdict: "Fix later" })] }, { file: "f" })), ["verdict f:findings[0]"]);
  assert.deepEqual(checks(check({ findings: [finding({ verdict: "Out of scope" })] }, { file: "f" })), ["scope f:findings[0]"]);
  assert.deepEqual(check({ findings: [finding({ verdict: "Out of scope", addedByChange: false })] }), []);
  assert.deepEqual(check({ findings: [finding({ verdict: "Adopt" })] }), []);
});

test("exits 2 on a usage error or a file it cannot read", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-review-report-"));
  writeFileSync(join(dir, "none.json"), JSON.stringify({ rows: [] }));
  writeFileSync(join(dir, "bad.json"), "{");
  const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: "utf8" });
  assert.equal(run().status, 2);
  assert.equal(run("--nope", join(dir, "none.json")).status, 2);
  for (const f of ["none.json", "bad.json", "missing.json"]) assert.equal(run(join(dir, f)).status, 2, f);
  assert.throws(() => check({ rows: [] }), /no "findings" list/);
});

test("the CLI exits 1 on a problem, 0 when clean, for every file, also through a symbolic link", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-review-report-"));
  writeFileSync(join(dir, "good.json"), JSON.stringify({ findings: [finding()] }));
  writeFileSync(join(dir, "bad.json"), JSON.stringify({ findings: [finding({ claim: "" })] }));
  const link = join(dir, "link.mjs");
  symlinkSync(SCRIPT, link);
  const run = (...a) => spawnSync(process.execPath, [link, "--reviewer", ...a], { encoding: "utf8" });
  const good = run(join(dir, "good.json"));
  assert.equal(good.status, 0, good.stderr);
  const bad = run(join(dir, "good.json"), join(dir, "bad.json"));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^empty .*bad\.json:findings\[0\] /m);
});
