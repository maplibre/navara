// Keeps the rosenzu findings whose cited lines a change touches.
//
//   node findings-in-diff.mjs <findings.json> <base> [head] [--slack <lines>]
//
// <findings.json> is the result of the rosenzu `findings` tool saved to a
// file ({ findings: [...] }). A finding is kept when one of its evidence
// labels (`path:start-end`) overlaps a hunk of `git diff <base> [head]` on
// the base side, widened by `--slack` lines (default 10): the labels are at
// the map's commit, so code moved since then shifts them. Prints one line per
// kept finding: its number, severity, stations and the labels that matched.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const USAGE =
  "usage: findings-in-diff.mjs <findings.json> <base> [head] [--slack <lines>]";
const args = process.argv.slice(2);
const slackAt = args.indexOf("--slack");
const slack = slackAt === -1 ? 10 : Number(args.splice(slackAt, 2)[1]);
const [file, base, head, ...rest] = args;
if (!file || !base || rest.length > 0 || !Number.isInteger(slack) || slack < 0) {
  console.error(USAGE);
  process.exit(2);
}

for (const ref of head ? [base, head] : [base]) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      stdio: "ignore",
    });
  } catch {
    console.error(`${ref} is not a commit git knows`);
    process.exit(2);
  }
}

const hunks = new Map();
function changed(path) {
  if (!hunks.has(path)) {
    const range = head ? [base, head] : [base];
    let diff = "";
    try {
      diff = execFileSync("git", ["diff", "-U0", ...range, "--", path], {
        encoding: "utf8",
        maxBuffer: 64 << 20,
      });
    } catch {
      // A path git does not know (a docs URL label) changes nothing.
    }
    const spans = [];
    for (const [, start, count] of diff.matchAll(
      /^@@ -(\d+)(?:,(\d+))? /gm,
    )) {
      const from = Number(start);
      // A pure insertion (count 0) sits after line `from`.
      const n = count === undefined ? 1 : Number(count);
      spans.push([from, from + Math.max(n, 1) - 1]);
    }
    hunks.set(path, spans);
  }
  return hunks.get(path);
}

function touches(label) {
  const match = label.match(/^([\w./-]+\.\w+):(\d+)(?:-(\d+))?/);
  if (!match) return false;
  const start = Number(match[2]) - slack;
  const end = Number(match[3] ?? match[2]) + slack;
  return changed(match[1]).some(([from, to]) => from <= end && to >= start);
}

const { findings } = JSON.parse(readFileSync(file, "utf8"));
if (!Array.isArray(findings)) {
  console.error(`${file} has no findings array: save the findings tool's result`);
  process.exit(2);
}
for (const finding of findings) {
  const hits = (finding.evidence ?? [])
    .map((e) => e.label)
    .filter(touches);
  if (hits.length === 0) continue;
  const stations = (finding.stations ?? []).map((s) => s.id).join(",");
  console.log(
    `#${finding.n} ${finding.severity} [${stations}] ${hits.join(" ; ")}`,
  );
}
