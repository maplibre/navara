// Generates a Mermaid statechart from the state graph of a checked model:
// the JSONL steps of a model-based test or a state exploration. A view
// module maps model states and steps to reader-facing labels; the tool
// merges, checks and reports.
//
//   node statechart.mjs <steps.jsonl>... --view=<view.mjs> [--out=<dir>]
//     [--max-arrows=20]
//
// Writes <out>/chart.mmd and <out>/report.md. Exits with 0 when every rule
// check passes, 1 when one fails, 2 on a usage or tool error.
//
// ref: https://github.com/cursor/plugins/tree/main/pstack/skills/statechart
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** An error in the input or the view, reported with exit code 2. */
export class UsageError extends Error {}

// Words Mermaid reads as keywords in any case; an ID must not be one.
const MERMAID_KEYWORDS = new Set([
  "loop",
  "end",
  "alt",
  "opt",
  "par",
  "and",
  "else",
  "critical",
  "break",
  "rect",
  "note",
  "state",
  "direction",
  "as",
  "class",
  "classdef",
  "style",
  "click",
  "default",
  "left",
  "right",
  "of",
  "over",
]);

/** A Mermaid ID made from `label` that is no keyword and not in `taken`. */
export function mermaidId(label, taken = new Set()) {
  const words = label
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  let base = words
    .map((w, i) =>
      i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase(),
    )
    .join("")
    .slice(0, 32);
  if (!/^[a-z]/.test(base)) base = `s${base}`;
  let id = base;
  for (let n = 2; MERMAID_KEYWORDS.has(id.toLowerCase()) || taken.has(id); n++) {
    id = `${base}${n}`;
  }
  taken.add(id);
  return id;
}

/** True for a name that reads as code: camelCase, snake_case or a path. */
function looksLikeCode(name) {
  return /[a-z][A-Z]|_|::/.test(name);
}

/**
 * What is wrong with `label` as a reader-facing Mermaid label: characters
 * that break Mermaid, and the code names (variables, actions) it contains.
 */
export function labelProblems(label, codeNames = []) {
  if (typeof label !== "string" || label.trim() === "") {
    return [`${JSON.stringify(label)} is not a non-empty string`];
  }
  const problems = [];
  for (const bad of ["{", "}", ";", '"', "\n", "-->"]) {
    if (label.includes(bad)) {
      problems.push(`"${label}" contains ${JSON.stringify(bad)}`);
    }
  }
  for (const name of codeNames) {
    if (!looksLikeCode(name)) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^A-Za-z0-9_])${escaped}($|[^A-Za-z0-9_])`).test(label)) {
      problems.push(`"${label}" names the code name ${name}`);
    }
  }
  return problems;
}

/** Problems of a generated `stateDiagram-v2` text: keyword IDs, bad labels. */
export function lintMermaid(text) {
  const problems = [];
  const checkId = (id) => {
    if (id !== "[*]" && MERMAID_KEYWORDS.has(id.toLowerCase())) {
      problems.push(`ID ${id} is a Mermaid keyword`);
    }
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    let m = /^state "([^"]*)" as (\S+)/.exec(line);
    if (m) {
      checkId(m[2]);
      if (/[{};]/.test(m[1])) problems.push(`label "${m[1]}" contains {, } or ;`);
      continue;
    }
    m = /^(\S+) --> (\S+)(?: : (.*))?$/.exec(line);
    if (m) {
      checkId(m[1]);
      checkId(m[2]);
      if (m[3] && /[{};]/.test(m[3])) {
        problems.push(`label "${m[3]}" contains {, } or ;`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- inputs

/** A JSON text with object keys sorted. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Runs from JSONL lines `{"case","from","step","to"}` with
 * optional `"args"` (the step's arguments) and `"broken"` (the invariants the
 * `to` state breaks). A case is one run; each line is one step.
 */
export function runsFromJsonl(text) {
  const byCase = new Map();
  for (const [n, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      throw new UsageError(`line ${n + 1}: ${e.message}`);
    }
    for (const field of ["case", "from", "step", "to"]) {
      if (!(field in entry)) throw new UsageError(`line ${n + 1}: no "${field}"`);
    }
    if (!byCase.has(entry.case)) byCase.set(entry.case, []);
    byCase.get(entry.case).push(entry);
  }
  const runs = [];
  for (const [id, lines] of byCase) {
    const state = (vars, broken) => ({ vars, key: canonical(vars), broken });
    const states = [state(lines[0].from, [])];
    const steps = [];
    for (const line of lines) {
      // Each line is a transition on its own: its `from` wins over the
      // previous `to` when they differ.
      if (states.at(-1).key !== canonical(line.from)) {
        steps.push(null);
        states.push(state(line.from, []));
      }
      steps.push({ action: line.step, picks: line.args === undefined ? {} : { args: line.args } });
      states.push(state(line.to, [...(line.broken ?? [])].sort()));
    }
    // A `null` step splits the run where `from` did not continue `to`.
    let start = 0;
    for (let i = 0; i <= steps.length; i++) {
      if (i === steps.length || steps[i] === null) {
        runs.push({
          name: `case ${id}`,
          states: states.slice(start, i + 1),
          steps: steps.slice(start, i),
        });
        start = i + 1;
      }
    }
  }
  return runs;
}

// ---------------------------------------------------------------- chart

function checkView(view) {
  if (typeof view.state !== "function" || typeof view.step !== "function") {
    throw new UsageError("the view must export state(vars) and step(action, from, to, picks)");
  }
}

/** `[[region, path]]` for what `view.state` returned. */
function regionsOf(value, vars) {
  const pathOf = (v) => {
    const path = typeof v === "string" ? [v] : v;
    if (!Array.isArray(path) || path.length === 0 || path.some((p) => typeof p !== "string")) {
      throw new UsageError(
        `view.state returned ${JSON.stringify(value)} for ${JSON.stringify(vars, replacer)}`,
      );
    }
    return path;
  };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value).map(([region, v]) => [region, pathOf(v)]);
  }
  return [["", pathOf(value)]];
}

function replacer(_, v) {
  if (v instanceof Set) return [...v];
  if (v instanceof Map) return Object.fromEntries(v);
  if (typeof v === "bigint") return v.toString();
  return v;
}

const SEP = "\u0001";
const leafKey = (region, path) => `${region}\u0000${path.join(SEP)}`;
const addCount = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);
const pickText = (picks) => {
  const entries = Object.entries(picks);
  return entries.length
    ? `(${entries.map(([k, v]) => `${k}=${JSON.stringify(v, replacer)}`).join(", ")})`
    : "";
};

/**
 * Builds the chart of `runs` under `view`, runs the rule checks and renders
 * the Mermaid text and the report.
 */
export function buildChart(runs, view, opts = {}) {
  checkView(view);
  const maxArrows = opts.maxArrows ?? 20;
  const stateCache = new Map();
  const leaves = new Map();
  const combos = new Map();
  const arrows = new Map();
  const hidden = new Map();
  const silent = new Map();
  const starts = new Set();
  const modelStates = new Set();
  const transitions = new Set();
  const codeNames = new Set();
  const bugPaths = new Map();
  let regionNames;
  let totalSteps = 0;

  // A model state's broken invariants are the union over its samples: an
  // exploration checks some invariants only in some steps.
  const resolveState = (state) => {
    let entry = stateCache.get(state.key);
    if (entry) {
      for (const b of state.broken) {
        entry.broken.add(b);
        for (const key of entry.keys) leaves.get(key).broken.add(b);
      }
      return entry;
    }
    for (const name of Object.keys(state.vars)) codeNames.add(name);
    const regions = regionsOf(view.state(state.vars), state.vars);
    const names = regions.map(([r]) => r).join(SEP);
    regionNames ??= names;
    if (names !== regionNames) {
      throw new UsageError("view.state must return the same regions for every state");
    }
    const group = view.group?.(state.vars) ?? null;
    entry = { regions, keys: regions.map(([r, p]) => leafKey(r, p)), broken: new Set(state.broken) };
    stateCache.set(state.key, entry);
    for (const [region, path] of regions) {
      const key = leafKey(region, path);
      if (!leaves.has(key)) {
        leaves.set(key, {
          region,
          path,
          modelStates: new Set(),
          groups: new Set(),
          broken: new Set(),
          stepsOut: 0,
        });
      }
      const leaf = leaves.get(key);
      leaf.modelStates.add(state.key);
      leaf.groups.add(group);
      for (const b of state.broken) leaf.broken.add(b);
    }
    return entry;
  };

  for (const run of runs) {
    for (const s of run.states) modelStates.add(s.key);
    const first = resolveState(run.states[0]);
    for (const key of first.keys) starts.add(key);
    for (const [i, step] of run.steps.entries()) {
      totalSteps++;
      codeNames.add(step.action);
      const fromState = run.states[i];
      const toState = run.states[i + 1];
      transitions.add(`${fromState.key}|${step.action}${pickText(step.picks)}|${toState.key}`);
      const from = resolveState(fromState);
      const to = resolveState(toState);
      const label = view.step(step.action, fromState.vars, toState.vars, step.picks) ?? null;
      const action = step.action;
      const changed = from.keys.some((k, r) => k !== to.keys[r]);
      for (const [r, fromKey] of from.keys.entries()) {
        const toKey = to.keys[r];
        if (fromKey !== toKey) leaves.get(fromKey).stepsOut++;
        if (label === null) {
          const map = fromKey === toKey ? silent : hidden;
          const key = `${fromKey}\u0003${toKey}`;
          if (!map.has(key)) map.set(key, { from: fromKey, to: toKey, count: 0, actions: new Map() });
          const entry = map.get(key);
          entry.count++;
          addCount(entry.actions, action);
        } else if (fromKey !== toKey || !changed) {
          const key = `${fromKey}\u0003${toKey}\u0003${label}`;
          if (!arrows.has(key)) {
            arrows.set(key, { from: fromKey, to: toKey, label, count: 0, actions: new Map() });
          }
          const entry = arrows.get(key);
          entry.count++;
          addCount(entry.actions, action);
        }
      }
      for (const name of toState.broken) {
        const best = bugPaths.get(name);
        if (!best || best.index > i + 1) bugPaths.set(name, { run, index: i + 1 });
      }
    }
    for (const name of run.states[0].broken) {
      if (!bugPaths.has(name) || bugPaths.get(name).index > 0) bugPaths.set(name, { run, index: 0 });
    }
  }

  for (const entry of stateCache.values()) {
    const comboKey = entry.keys.join("\u0002");
    if (!combos.has(comboKey)) combos.set(comboKey, { regions: entry.regions, brokenSets: new Map() });
    addCount(combos.get(comboKey).brokenSets, [...entry.broken].sort().join(", "));
  }

  // Order leaves breadth-first from the starts, so the output is stable.
  const outOf = new Map();
  for (const a of arrows.values()) {
    if (!outOf.has(a.from)) outOf.set(a.from, []);
    outOf.get(a.from).push(a);
  }
  for (const list of outOf.values()) list.sort((a, b) => a.label.localeCompare(b.label));
  const reached = new Set();
  const order = [];
  const queue = [...starts].sort();
  for (const key of queue) reached.add(key);
  while (queue.length) {
    const key = queue.shift();
    order.push(key);
    for (const a of outOf.get(key) ?? []) {
      if (!reached.has(a.to)) {
        reached.add(a.to);
        queue.push(a.to);
      }
    }
  }
  const unreached = [...leaves.keys()].filter((k) => !reached.has(k)).sort();
  order.push(...unreached);

  // Rule checks.
  const checks = [];
  const check = (name, rule, failures) => checks.push({ name, rule, failures });
  const display = (key) => {
    const leaf = leaves.get(key);
    return `${leaf.region ? `${leaf.region}: ` : ""}${leaf.path.join(" > ")}`;
  };
  const names = [...codeNames];
  const labelFailures = [];
  const seenLabels = new Set();
  for (const leaf of leaves.values()) {
    for (const part of [leaf.region, ...leaf.path]) {
      if (part === "" || seenLabels.has(part)) continue;
      seenLabels.add(part);
      labelFailures.push(...labelProblems(part, names));
    }
  }
  for (const a of arrows.values()) {
    if (seenLabels.has(a.label)) continue;
    seenLabels.add(a.label);
    labelFailures.push(...labelProblems(a.label, names));
  }
  for (const leaf of leaves.values()) {
    const prefix = leafKey(leaf.region, leaf.path) + SEP;
    for (const other of leaves.keys()) {
      if (other.startsWith(prefix)) {
        labelFailures.push(`${display(leafKey(leaf.region, leaf.path))} is both a state and a parent`);
        break;
      }
    }
  }
  check("labels", "labels are reader words Mermaid can parse", labelFailures);
  check(
    "reachable",
    "every chart state is reachable by arrows from a start state",
    unreached.map((k) => `${display(k)} is not reachable`),
  );
  const exitFailures = [];
  for (const [key, leaf] of leaves) {
    const drawnOut = (outOf.get(key) ?? []).some((a) => a.to !== key);
    if (leaf.stepsOut > 0 && !drawnOut) {
      exitFailures.push(`${display(key)} has ${leaf.stepsOut} steps out but no arrow out`);
    }
  }
  check("exits", "every chart state with a step out keeps an arrow out", exitFailures);
  const hidingFailures = [];
  for (const h of hidden.values()) {
    const shown = [...arrows.values()].filter((a) => a.from === h.from && a.to === h.to);
    if (shown.length) {
      hidingFailures.push(
        `${display(h.from)} -> ${display(h.to)}: ${h.count} steps hidden (${[...h.actions.keys()].join(", ")}), ` +
          `${shown.reduce((n, a) => n + a.count, 0)} shown`,
      );
    }
  }
  check("hiding", "the steps between two chart states are all hidden or all shown", hidingFailures);
  const invariantFailures = [];
  for (const combo of combos.values()) {
    if (combo.brokenSets.size > 1) {
      const sets = [...combo.brokenSets].map(([b, n]) => `${n} breaking [${b}]`).join(", ");
      const where = combo.regions.map(([r, p]) => display(leafKey(r, p))).join(" | ");
      invariantFailures.push(`${where} merges model states: ${sets}`);
    }
  }
  check("invariants", "no chart state merges states that break different invariants", invariantFailures);
  const groupFailures = [];
  for (const [key, leaf] of leaves) {
    if (leaf.groups.size > 1) {
      groupFailures.push(`${display(key)} is in groups ${[...leaf.groups].join(", ")}`);
    }
  }
  check("groups", "a chart state is in one group", groupFailures);
  const drawn = liftArrows(leaves, arrows);
  check(
    "arrows",
    `at most ${maxArrows} arrows`,
    drawn.length > maxArrows ? [`${drawn.length} arrows`] : [],
  );

  const mermaid = renderMermaid({ leaves, order, drawn, starts, view, regionNames });
  check("mermaid", "the chart has no keyword ID and no {, } or ; in a label", lintMermaid(mermaid));

  const stats = {
    runs: runs.length,
    steps: totalSteps,
    modelStates: modelStates.size,
    transitions: transitions.size,
    meanLength: totalSteps / runs.length,
    maxLength: Math.max(...runs.map((r) => r.steps.length)),
  };
  const report = renderReport({
    leaves,
    order,
    drawn,
    hidden,
    silent,
    checks,
    stats,
    bugPaths,
    display,
    resolveState,
    view,
    source: opts.source ?? "input",
  });
  return { mermaid, report, checks, ok: checks.every((c) => c.failures.length === 0), stats };
}

const GROUP_STYLES = [
  "fill:#dbeafe,stroke:#2563eb,color:#1e3a8a",
  "fill:#dcfce7,stroke:#16a34a,color:#14532d",
  "fill:#fef3c7,stroke:#d97706,color:#78350f",
  "fill:#ede9fe,stroke:#7c3aed,color:#4c1d95",
  "fill:#e0f2fe,stroke:#0891b2,color:#164e63",
  "fill:#f1f5f9,stroke:#64748b,color:#1e293b",
];
const BROKEN_STYLE = "fill:#fee2e2,stroke:#dc2626,stroke-width:3px,color:#7f1d1d";

/**
 * The arrows to draw. When every chart state inside a parent has an arrow
 * with the same label to the same state outside it, one arrow leaves the
 * parent instead.
 */
function liftArrows(leaves, arrows) {
  const parents = new Map();
  for (const [key, leaf] of leaves) {
    for (let n = 1; n < leaf.path.length; n++) {
      const parentKey = leafKey(leaf.region, leaf.path.slice(0, n));
      if (!parents.has(parentKey)) {
        parents.set(parentKey, { region: leaf.region, path: leaf.path.slice(0, n), leaves: [] });
      }
      parents.get(parentKey).leaves.push(key);
    }
  }
  const pending = new Set(arrows.values());
  const drawn = [];
  const outermost = [...parents.values()].sort((a, b) => a.path.length - b.path.length);
  for (const parent of outermost) {
    const inside = new Set(parent.leaves);
    const byTarget = new Map();
    for (const a of pending) {
      if (!inside.has(a.from) || inside.has(a.to)) continue;
      const key = `${a.to}\u0003${a.label}`;
      if (!byTarget.has(key)) byTarget.set(key, []);
      byTarget.get(key).push(a);
    }
    for (const list of byTarget.values()) {
      if (list.length !== inside.size) continue;
      const actions = new Map();
      for (const a of list) {
        pending.delete(a);
        for (const [name, n] of a.actions) addCount(actions, name, n);
      }
      drawn.push({
        region: parent.region,
        fromPath: parent.path,
        fromParent: true,
        rankKey: parent.leaves[0],
        to: list[0].to,
        label: list[0].label,
        count: list.reduce((n, a) => n + a.count, 0),
        actions,
      });
    }
  }
  for (const a of pending) {
    const leaf = leaves.get(a.from);
    drawn.push({ ...a, region: leaf.region, fromPath: leaf.path, fromParent: false, rankKey: a.from });
  }
  return drawn;
}

function renderMermaid({ leaves, order, drawn, starts, view, regionNames }) {
  const taken = new Set();
  const ids = new Map();
  const idOf = (region, path) => {
    const key = leafKey(region, path);
    if (!ids.has(key)) ids.set(key, mermaidId(path.at(-1), taken));
    return ids.get(key);
  };
  const regions = regionNames.split(SEP);
  const parallel = !(regions.length === 1 && regions[0] === "");
  const lines = ["stateDiagram-v2"];
  const groupIds = new Map();
  const brokenIds = [];
  const notes = [];
  const indentOf = (depth) => "  ".repeat(depth);
  regions.forEach((region, r) => {
    const base = parallel ? 3 : 1;
    if (parallel) {
      if (r === 0) lines.push(`  state "${view.title ?? "Parallel"}" as ${mermaidId(view.title ?? "parallel", taken)} {`);
      else lines.push("    --");
      lines.push(`    state "${region}" as ${mermaidId(region, taken)} {`);
    }
    // Declare the leaves of the region as a tree of composite states.
    const tree = new Map();
    for (const key of order) {
      const leaf = leaves.get(key);
      if (leaf.region !== region) continue;
      let node = tree;
      leaf.path.forEach((part, i) => {
        const sub = leaf.path.slice(0, i + 1);
        const nodeKey = sub.join(SEP);
        if (!node.has(nodeKey)) node.set(nodeKey, { path: sub, children: new Map(), leaf: null });
        const entry = node.get(nodeKey);
        if (i === leaf.path.length - 1) entry.leaf = key;
        node = entry.children;
      });
    }
    const declare = (nodes, depth) => {
      for (const node of nodes.values()) {
        const id = idOf(region, node.path);
        const label = node.path.at(-1);
        if (node.children.size) {
          lines.push(`${indentOf(depth)}state "${label}" as ${id} {`);
          declare(node.children, depth + 1);
          lines.push(`${indentOf(depth)}}`);
        } else {
          lines.push(`${indentOf(depth)}state "${label}" as ${id}`);
        }
        if (node.leaf) {
          const leaf = leaves.get(node.leaf);
          const group = [...leaf.groups][0];
          if (group !== null && group !== undefined) {
            if (!groupIds.has(group)) groupIds.set(group, []);
            groupIds.get(group).push(id);
          }
          if (leaf.broken.size) {
            brokenIds.push(id);
            const words = [...leaf.broken].map((b) => view.invariants?.[b]).filter(Boolean);
            if (words.length) notes.push(`  note right of ${id} : ${words.join("<br/>")}`);
          }
        }
      }
    };
    declare(tree, base);
    for (const key of [...starts].sort()) {
      const leaf = leaves.get(key);
      if (leaf.region === region) lines.push(`${indentOf(base)}[*] --> ${idOf(region, leaf.path)}`);
    }
    // One edge per pair of states: labels of the same pair share it.
    const pairs = new Map();
    for (const a of drawn) {
      if (a.region !== region) continue;
      const key = `${a.fromPath.join(SEP)}\u0003${a.to}`;
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push(a);
    }
    const rank = new Map(order.map((k, i) => [k, i]));
    const sorted = [...pairs.values()].sort(
      (x, y) => rank.get(x[0].rankKey) - rank.get(y[0].rankKey) || rank.get(x[0].to) - rank.get(y[0].to),
    );
    for (const list of sorted) {
      const to = leaves.get(list[0].to);
      const labels = list.sort((x, y) => y.count - x.count).map((a) => a.label);
      lines.push(
        `${indentOf(base)}${idOf(region, list[0].fromPath)} --> ${idOf(region, to.path)} : ${labels.join("<br/>")}`,
      );
    }
    if (parallel) lines.push("    }");
  });
  if (parallel) lines.push("  }");
  lines.push(...notes);
  [...groupIds.keys()].forEach((group, i) => {
    const cls = `group${i}`;
    lines.push(`  classDef ${cls} ${view.groupStyles?.[group] ?? GROUP_STYLES[i % GROUP_STYLES.length]}`);
    lines.push(`  class ${groupIds.get(group).join(",")} ${cls}`);
  });
  if (brokenIds.length) {
    lines.push(`  classDef broken ${BROKEN_STYLE}`);
    lines.push(`  class ${brokenIds.join(",")} broken`);
  }
  return `${lines.join("\n")}\n`;
}

function renderReport(ctx) {
  const { leaves, order, drawn, hidden, silent, checks, stats, bugPaths, display, view } = ctx;
  const out = [];
  const actionList = (actions) =>
    [...actions].sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a} ×${n}`).join(", ");
  out.push(`# Statechart report: ${ctx.source}`, "");
  out.push(
    `Coverage: ${stats.runs} sampled runs of ${stats.meanLength.toFixed(1)} steps on average ` +
      `(longest ${stats.maxLength}), ${stats.steps} steps, ${stats.modelStates} distinct ` +
      `model states, ${stats.transitions} distinct transitions. The runs are samples, not ` +
      "every reachable state: a missing arrow may only be unsampled.",
  );
  out.push("", "## Rule checks", "");
  for (const c of checks) {
    out.push(`- ${c.failures.length ? "FAIL" : "ok"} **${c.name}**: ${c.rule}`);
    for (const f of c.failures) out.push(`  - ${f}`);
  }
  out.push("", "## Chart states", "", "| State | Model states | Steps out | Breaks |", "| --- | --- | --- | --- |");
  for (const key of order) {
    const leaf = leaves.get(key);
    out.push(
      `| ${display(key)} | ${leaf.modelStates.size} | ${leaf.stepsOut} | ${[...leaf.broken].join(", ")} |`,
    );
  }
  const noExit = order.filter((k) => leaves.get(k).stepsOut === 0);
  if (noExit.length) {
    out.push("", `No sampled step leaves: ${noExit.map(display).join("; ")}.`);
  }
  out.push("", "## Arrows", "", "| From | To | Label | Steps | Actions |", "| --- | --- | --- | --- | --- |");
  const rank = new Map(order.map((k, i) => [k, i]));
  const byOrder = (x, y) => rank.get(x.from) - rank.get(y.from) || rank.get(x.to) - rank.get(y.to);
  const byRank = (x, y) => rank.get(x.rankKey) - rank.get(y.rankKey) || rank.get(x.to) - rank.get(y.to);
  for (const a of [...drawn].sort(byRank)) {
    const from = a.fromParent
      ? `${a.region ? `${a.region}: ` : ""}${a.fromPath.join(" > ")} (every state inside)`
      : display(a.from);
    out.push(`| ${from} | ${display(a.to)} | ${a.label} | ${a.count} | ${actionList(a.actions)} |`);
  }
  out.push("", "## Hidden steps", "");
  if (!hidden.size) out.push("None.");
  for (const h of [...hidden.values()].sort(byOrder)) {
    out.push(`- ${display(h.from)} -> ${display(h.to)}: ${h.count} steps (${actionList(h.actions)})`);
  }
  out.push("", "## Steps that change no chart state", "");
  if (!silent.size) out.push("None.");
  for (const s of [...silent.values()].sort(byOrder)) {
    out.push(`- ${display(s.from)}: ${s.count} steps (${actionList(s.actions)})`);
  }
  out.push("", "## Invariant violations", "");
  if (!bugPaths.size) out.push("None sampled.");
  for (const [name, { run, index }] of [...bugPaths].sort()) {
    const states = new Set();
    for (const leaf of leaves.values()) if (leaf.broken.has(name)) states.add(leaf);
    out.push(`### ${name}`, "");
    if (view.invariants?.[name]) out.push(`Reader words: ${view.invariants[name]}.`, "");
    out.push(
      `Chart states: ${[...leaves.keys()].filter((k) => leaves.get(k).broken.has(name)).map(display).join("; ")}.`,
      "",
      `Shortest sampled bug path (${run.name}, ${index} steps); replay it against the code as a test:`,
      "",
    );
    out.push(`1. start in ${ctx.resolveState(run.states[0]).keys.map(display).join(" | ")}`);
    for (let i = 0; i < index; i++) {
      const step = run.steps[i];
      const to = ctx.resolveState(run.states[i + 1]).keys.map(display).join(" | ");
      out.push(`${i + 2}. ${step.action}${pickText(step.picks)} -> ${to}`);
    }
    out.push("");
  }
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------- CLI

const USAGE =
  "usage: statechart.mjs <steps.jsonl>... --view=<view.mjs> [--out=<dir>] [--max-arrows=20]";

/** The value of a count option, which must be a positive integer. */
function countOption(values, name) {
  const text = values[name];
  if (text === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(text)) {
    throw new UsageError(`--${name} must be a positive integer, not "${text}"`);
  }
  return Number(text);
}

export async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      view: { type: "string" },
      out: { type: "string", default: "." },
      "max-arrows": { type: "string", default: "20" },
    },
  });
  if (!values.view || positionals.length === 0) throw new UsageError(USAGE);
  const counts = {};
  for (const name of ["max-arrows"]) {
    counts[name] = countOption(values, name);
  }
  const mod = await import(pathToFileURL(resolve(values.view)).href);
  const view = mod.default ?? mod;
  let runs = [];
  for (const file of positionals) {
    if (!file.endsWith(".jsonl")) throw new UsageError(`${file}: not a .jsonl file\n${USAGE}`);
    runs.push(...runsFromJsonl(readFileSync(file, "utf8")));
  }
  runs = runs.filter((r) => r.states.length > 0);
  if (!runs.length) throw new UsageError("no states in the input");
  const result = buildChart(runs, view, {
    maxArrows: counts["max-arrows"],
    source: positionals.join(", "),
  });
  mkdirSync(values.out, { recursive: true });
  writeFileSync(join(values.out, "chart.mmd"), result.mermaid);
  writeFileSync(join(values.out, "report.md"), result.report);
  const s = result.stats;
  console.log(
    `${s.runs} runs (${s.meanLength.toFixed(1)} steps on average), ${s.steps} steps, ` +
      `${s.modelStates} model states -> ` +
      `${join(values.out, "chart.mmd")}, ${join(values.out, "report.md")}`,
  );
  for (const c of result.checks) {
    console.log(`${c.failures.length ? "FAIL" : "ok"} ${c.name}`);
    for (const f of c.failures) console.log(`  ${f}`);
  }
  return result.ok ? 0 : 1;
}

// node runs the module at its real path; argv[1] keeps the path as typed,
// which may pass through a symbolic link.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof UsageError || error.code?.startsWith?.("ERR_PARSE_ARGS") ? error.message : error);
      process.exit(2);
    },
  );
}
