#!/usr/bin/env node
// Checks the findings file of a navara-code-review round (steps 1 to 3): a
// JSON file the reviewer fills and the lead completes with a verdict per
// finding.
//
//   node scripts/check-review-report.mjs [--reviewer] <findings.json>...
//
// The file is {"findings": [<finding>, ...]}; an empty list is a review
// with zero findings. Each finding holds exactly these keys:
//
//   round           the review round, a positive integer
//   id              the finding's id within its round, a string or an integer
//   where           `path:line` (or `path:first-last`) in the reviewed commit,
//                   or where a script printed it (`pr:body:3`)
//   claim           what is wrong
//   scenario        the failure scenario, or the rule it breaks
//   behaviourBug    true or false
//   addedByChange   true when the change added, altered or newly reached the
//                   code, else false
//   ruleChecked     the spec section, test or rule checked ("none applies")
//   engineCodeRead  the path or URL of another engine's code read, or
//                   "none cited"
//   evidence        how it was reproduced or shown: a command and what it
//                   printed, a test, or the rule's text
//   ranAt           a cell `scripts/ran-at.mjs` printed for the code the
//                   evidence ran on, or "not run"
//   verdict         null from the reviewer; the lead's verdict, one of
//                   VERDICTS, in the finished file
//
// --reviewer checks a file as the reviewer hands it over: every key but
// verdict filled, and verdict null (a verdict handed over anchors the lead).
// Without it every key is required, and code the change added is never Out
// of scope.
//
// Exit 0 when every finding passes, 1 printing `<check> <file>:findings[<i>]
// <why>` per problem, 2 on a usage error, a file it cannot read or parse, or
// one without a findings list (nothing was checked).
import { readFileSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";

export const VERDICTS = ["Contract unclear", "Adopt", "Reject", "Out of scope", "Block", "Ask the user"];
const TEXT = ["where", "claim", "scenario", "ruleChecked", "engineCodeRead", "evidence", "ranAt"];
const FLAGS = ["behaviourBug", "addedByChange"];
export const KEYS = ["round", "id", ...TEXT, ...FLAGS, "verdict"];

/** Problems in one parsed findings file; throws when it has no findings list. */
export function check(report, { reviewer = false, file = "<findings>" } = {}) {
  if (!report || !Array.isArray(report.findings))
    throw new Error(`${file}: no "findings" list`);
  const problems = [];
  report.findings.forEach((f, i) => {
    const at = `${file}:findings[${i}]`;
    const find = (check, why) => problems.push(`${check} ${at} ${why}`);
    if (!f || typeof f !== "object" || Array.isArray(f)) return find("shape", "is not an object");
    for (const key of Object.keys(f)) if (!KEYS.includes(key)) find("key", `unknown key "${key}"`);
    if (!Number.isInteger(f.round) || f.round < 1) find("round", `"round" is ${JSON.stringify(f.round)}: a round number from 1`);
    if (!(Number.isInteger(f.id) || (typeof f.id === "string" && f.id.trim())))
      find("id", `"id" is ${JSON.stringify(f.id)}: a string or an integer`);
    for (const key of TEXT)
      if (typeof f[key] !== "string" || /^\s*(-|—|–)?\s*$/.test(f[key]))
        find("empty", `"${key}" is not filled ("none applies", "none cited" and "not run" are answers)`);
    for (const key of FLAGS)
      if (typeof f[key] !== "boolean") find("flag", `"${key}" is ${JSON.stringify(f[key])}: true or false`);
    if (typeof f.where === "string" && !/^\S.*:\d+(-\d+)?$/.test(f.where.trim()))
      find("where", `"${f.where}" is not path:line`);
    if (typeof f.ranAt === "string" && !/^not run$/.test(f.ranAt.trim()) && !/^[0-9a-f]{7,40} (clean|diff [0-9a-f]{8})$/.test(f.ranAt.trim()))
      find("ran-at", `"${f.ranAt}" is neither "not run" nor a cell scripts/ran-at.mjs prints`);
    if (reviewer) {
      if (f.verdict !== null && f.verdict !== undefined)
        find("verdict", "the reviewer leaves verdict null: the lead judges it (navara-code-review step 2)");
      return;
    }
    if (!VERDICTS.includes(f.verdict)) find("verdict", `${JSON.stringify(f.verdict)} is not a verdict: ${VERDICTS.join(", ")}`);
    else if (f.addedByChange === true && f.verdict === "Out of scope")
      find("scope", "code the change added, altered or newly reached is never Out of scope");
  });
  return problems;
}

const USAGE = "usage: check-review-report.mjs [--reviewer] <findings.json>...";

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: { reviewer: { type: "boolean", default: false } },
    }));
    if (!positionals.length) throw new Error(USAGE);
  } catch (error) {
    console.error(`check-review-report: ${error.message}`);
    process.exit(2);
  }
  const problems = [];
  let findings = 0;
  for (const file of positionals) {
    try {
      const report = JSON.parse(readFileSync(file, "utf8"));
      problems.push(...check(report, { reviewer: values.reviewer, file }));
      findings += report.findings.length;
    } catch (error) {
      console.error(`check-review-report: ${error.message}`);
      process.exit(2);
    }
  }
  for (const p of problems) console.log(p);
  console.error(`check-review-report: ${positionals.length} file(s), ${findings} finding(s), ${problems.length} problem(s)`);
  process.exit(problems.length ? 1 : 0);
}
