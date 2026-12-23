// node --test skills/navara-verify/references/examples/tiles3d_lifecycle.test.mjs
//
// A plan-time model (plan-check.md) of a 3D Tiles layer's lifecycle under a
// memory budget that keeps hidden tiles in a retention pool, comparing three
// designs of `layer.delete()`.
//
// Faults planted by hand, each caught by the case named:
//   hideOnDelete given freeOnDelete's flags -> "hideOnDelete breaks ..."
//   a late completion always dropped         -> "noAbortCheck breaks ..."
//   freeOnDelete leaves a Retained tile      -> "freeOnDelete keeps ..."
//   the cleanup never retains (pool unused)  -> "freeOnDelete keeps ..." (poolUsed),
//                                               "hideOnDelete breaks ..."
//   the rule always true                     -> "hideOnDelete breaks ...",
//                                               "noAbortCheck breaks ..."
//   a disabled action taken as a step        -> "a choice picks an enabled ..."
//   the choice's kind not taken modulo the enabled kinds
//                                            -> "a choice picks an enabled ..."
import assert from "node:assert/strict";
import { test } from "node:test";

import * as fc from "fast-check";

const LAYERS = [1, 2];
const TILES = [1, 2, 3, 4];
const POOL = 2;
const owner = (t) => (t <= 2 ? 1 : 2);
const SEED = Number(process.env.FC_SEED ?? 7);
const RUNS = Number(process.env.FC_NUM_RUNS ?? 10_000);

const DESIGNS = {
  // Hide the layer's tiles and let the cleanup decide.
  hideOnDelete: { freeOnDelete: false, dropLateCompletion: true },
  // Free them, without checking the abort signal after the decode.
  noAbortCheck: { freeOnDelete: true, dropLateCompletion: false },
  // Free them, and drop a completion that arrives after the delete.
  freeOnDelete: { freeOnDelete: true, dropLateCompletion: true },
};

const init = () => ({
  alive: new Set(),
  // Layer ids are never reused.
  used: new Set(),
  tile: new Map(TILES.map((t) => [t, "Absent"])),
});
const retainedCount = (s) => TILES.filter((t) => s.tile.get(t) === "Retained").length;

/** The next state, or `undefined` when the action is not enabled. */
function step(design, s, { kind, n }) {
  const set = (v) => ({ ...s, tile: new Map(s.tile).set(n, v) });
  const at = s.tile.get(n);
  switch (kind) {
    case "addLayer":
      if (s.used.has(n)) return undefined;
      return { alive: new Set([...s.alive, n]), used: new Set([...s.used, n]), tile: s.tile };
    case "request":
      return s.alive.has(owner(n)) && at === "Absent" ? set("Loading") : undefined;
    case "complete":
      // The asynchronous decode finishes, possibly after the layer was deleted.
      if (at !== "Loading") return undefined;
      return set(design.dropLateCompletion && !s.alive.has(owner(n)) ? "Absent" : "Visible");
    case "traverseHides":
      return at === "Visible" ? set("Hidden") : undefined;
    case "reshow":
      return s.alive.has(owner(n)) && at === "Retained" ? set("Visible") : undefined;
    case "cleanup":
      // The cleanup keeps hidden tiles while the pool has room.
      return at === "Hidden" ? set(retainedCount(s) < POOL ? "Retained" : "Absent") : undefined;
    case "evict":
      return at === "Retained" ? set("Absent") : undefined;
    case "deleteLayer": {
      if (!s.alive.has(n)) return undefined;
      const tile = new Map(s.tile);
      for (const t of TILES) {
        const v = s.tile.get(t);
        if (owner(t) !== n || v === "Absent") continue;
        if (design.freeOnDelete) tile.set(t, v === "Loading" ? "Loading" : "Absent");
        else if (v === "Visible") tile.set(t, "Hidden");
      }
      return { alive: new Set([...s.alive].filter((l) => l !== n)), used: s.used, tile };
    }
  }
  throw new Error(`no action ${kind}`);
}

// layer.delete() releases the layer's resources. Hidden (until the cleanup
// runs) and Loading (until the completion arrives) are transient.
const deleteReleasesResources = (s) =>
  TILES.every((t) => s.alive.has(owner(t)) || !["Visible", "Retained"].includes(s.tile.get(t)));

// Reachability probes, each the state that triggers a rejected design: a
// design that keeps the rule is acquitted only when its cases reach them.
const PROBES = {
  poolUsed: (s) => retainedCount(s) > 0,
  deletedWhileShown: (s, a) =>
    a.kind === "deleteLayer" &&
    TILES.some((t) => owner(t) === a.n && ["Visible", "Retained"].includes(s.tile.get(t))),
  completedAfterDelete: (s, a) => a.kind === "complete" && !s.alive.has(owner(a.n)),
};

const KINDS = [
  ["addLayer", LAYERS],
  ["deleteLayer", LAYERS],
  ...["request", "complete", "traverseHides", "reshow", "cleanup", "evict"].map((k) => [k, TILES]),
];

/**
 * The action a choice `[kind, index]` picks among those the design enables
 * in `s`, each taken modulo the count: a kind first, as each is one event
 * of the outside world, so every generated sequence is valid and shrinks to
 * a valid one. `undefined` when nothing is enabled.
 */
function pick(design, s, [kind, index]) {
  const enabled = KINDS.map(([k, ns]) =>
    ns.map((n) => ({ kind: k, n })).filter((a) => step(design, s, a) !== undefined),
  ).filter((as) => as.length > 0);
  // Both layers deleted and every tile absent: the case ends.
  if (enabled.length === 0) return undefined;
  const as = enabled[kind % enabled.length];
  return as[index % as.length];
}

/**
 * Runs the actions that `next` returns until it returns `undefined`: the
 * actions taken, the probes reached, and the rule broken if any.
 */
function run(design, next) {
  let s = init();
  const taken = [];
  const reached = new Set();
  for (let a = next(s); a !== undefined; a = next(s)) {
    const after = step(design, s, a);
    if (after === undefined) continue;
    taken.push(a);
    for (const [name, probe] of Object.entries(PROBES)) if (probe(s, a) || probe(after, a)) reached.add(name);
    s = after;
    if (!deleteReleasesResources(s)) return { taken, reached, broken: "deleteReleasesResources" };
  }
  return { taken, reached };
}

const fromChoices = (design, choices) => {
  const it = choices[Symbol.iterator]();
  return (s) => {
    const c = it.next();
    return c.done ? undefined : pick(design, s, c.value);
  };
};

/**
 * `RUNS` cases of up to 30 actions: fast-check's result, the actions of its
 * shrunk counterexample, and the cases per probe.
 */
async function explore(design) {
  const counts = Object.fromEntries(Object.keys(PROBES).map((p) => [p, 0]));
  let result;
  await fc.assert(
    fc.property(fc.array(fc.tuple(fc.nat(7), fc.nat(3)), { maxLength: 30 }), (choices) => {
      const r = run(design, fromChoices(design, choices));
      for (const p of r.reached) counts[p]++;
      return r.broken === undefined;
    }),
    {
      seed: SEED,
      numRuns: RUNS,
      // Hand the result over instead of throwing on a failure.
      noDefaultPlugins: true,
      plugins: [() => ({ onAllRunsComplete: (details) => void (result = details) })],
    },
  );
  const counterexample = result.failed
    ? run(design, fromChoices(design, result.counterexample[0])).taken
    : undefined;
  return { result, counterexample, counts };
}

test("hideOnDelete breaks deleteReleasesResources: the cleanup retains the deleted layer's tile", async () => {
  const { result, counterexample } = await explore(DESIGNS.hideOnDelete);
  assert.equal(result.failed, true);
  const kinds = counterexample.map((a) => a.kind);
  assert.ok(kinds.includes("deleteLayer") && kinds.includes("cleanup"), JSON.stringify(counterexample));
});

test("noAbortCheck breaks deleteReleasesResources: a late decode shows the deleted layer's tile", async () => {
  const { result, counterexample } = await explore(DESIGNS.noAbortCheck);
  assert.equal(result.failed, true);
  const kinds = counterexample.map((a) => a.kind);
  assert.ok(kinds.includes("deleteLayer") && kinds.includes("complete"), JSON.stringify(counterexample));
});

test("freeOnDelete keeps deleteReleasesResources, over cases that reach every probe", async () => {
  const { result, counts } = await explore(DESIGNS.freeOnDelete);
  assert.equal(result.failed, false, JSON.stringify(result.counterexample));
  console.log(`freeOnDelete: ${result.numRuns} cases; ${JSON.stringify(counts)}`);
  const min = Math.max(1, Math.floor(RUNS / 1000));
  for (const [name, count] of Object.entries(counts)) assert.ok(count >= min, `${name}: ${count} of ${RUNS}`);
});

test("a choice picks an enabled action, and a disabled one is never taken", () => {
  // Only addLayer is enabled at first, whatever the choice.
  assert.deepEqual(pick(DESIGNS.freeOnDelete, init(), [5, 1]), { kind: "addLayer", n: 2 });
  const actions = [{ kind: "deleteLayer", n: 1 }, { kind: "complete", n: 1 }, undefined];
  const { taken, reached } = run(DESIGNS.freeOnDelete, () => actions.shift());
  assert.deepEqual(taken, []);
  assert.deepEqual([...reached], []);
});
