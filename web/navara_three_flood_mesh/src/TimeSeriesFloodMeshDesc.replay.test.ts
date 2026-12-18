/**
 * Random action sequences run on the url-load lifecycle model
 * (`testing/urlLoad.model.ts`) and on `TimeSeriesFloodMeshDesc`, comparing
 * the descriptor's state with the model's after every step.
 *
 * Real: the descriptor, its lifecycle state from `BaseDesc`, and series
 * loaded by `loadTimeSeriesFlood`. Mocked: the worker (`loadInWorker`,
 * terminated on abort and after its first result, as the real one is), the
 * view's context and its GPU limits, `ThreeView.addMesh` reporting a failed
 * creation as `error`, and the shader and geometry helpers of
 * `@navaramap/three`. The model leaves out rendering, the waves, `visible`
 * and every appearance property but `frame` and `colorBy`.
 *
 * Faults planted by hand in `TimeSeriesFloodMeshDesc.ts`, each caught by
 * the replay: `load` emitted after a listener of the progress deleted the
 * mesh; the worker's core never released; a colorBy naming a missing
 * property kept at creation; the progress 1 not emitted; no `error` for a
 * colorBy an update drops; an update given while loading dropped. One more
 * changes nothing the model sees: the surface created after a delete.
 *
 * A deep run sets `FC_SEED` and `FC_NUM_RUNS`.
 * `NAVARA_EXPLORATION_TRACE=<file.jsonl>` writes every step of the model's
 * own cases for navara-change-explainer's `statechart.mjs`.
 */
import { appendFileSync, writeFileSync } from "node:fs";

import { Color } from "@navaramap/three";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { TimeSeriesFloodSeries } from "./series";
import { createFakeView } from "./testing/fakeView";
import { loadRow } from "./testing/rowSeries";
import {
  type Action,
  COLOR_BYS,
  type ColorBy,
  FRAMES,
  type Observation,
  OBSERVATIONS,
  type State,
  UrlLoadModel,
} from "./testing/urlLoad.model";
import type {
  TimeSeriesFloodColorBy,
  TimeSeriesFloodMeshDesc,
} from "./TimeSeriesFloodMeshDesc";

vi.mock("@navaramap/three", () => import("./testing/threeStub"));
const loader = vi.hoisted(() => ({
  fake: undefined as
    | undefined
    | ReturnType<typeof import("./testing/fakeLoader").createFakeLoader>,
}));
vi.mock("./loadInWorker", async () => {
  const { createFakeLoader } = await import("./testing/fakeLoader");
  loader.fake = createFakeLoader();
  return { loadInWorker: loader.fake.loadInWorker };
});

const SEED = Number(process.env.FC_SEED ?? 7);
/** Cases of the replay; the model alone runs 20 times as many. */
const NUM_RUNS = Number(process.env.FC_NUM_RUNS ?? 300);
const MODEL_RUNS = NUM_RUNS * 20;
const MAX_STEPS = 30;
/**
 * Of every 300 cases, how many must reach each observation. A state reached
 * by only a few cases of the PR seed is missed by some random seeds of a deep
 * run.
 */
const MIN_CASES_PER_OBSERVATION = 3;

/**
 * A generated step; one the model does not enable is skipped. The weights
 * keep every observation reached by at least 3 of 300 cases on 19 of 20
 * random seeds: updates are common and the actions that end a load early
 * rare, so that an update given while loading reaches the surface.
 */
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .boolean()
      .map((last) => ({ kind: "progress", last }) as const),
  },
  {
    weight: 4,
    arbitrary: fc
      .record({ fits: fc.boolean(), deleteOnComplete: fc.boolean() })
      .map((r) => ({ kind: "done", ...r }) as const),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "workerFails" } as const) },
  {
    weight: 8,
    arbitrary: fc
      .record({
        colorBy: fc.constantFrom(...COLOR_BYS),
        frame: fc.constantFrom(...FRAMES),
      })
      .map((r) => ({ kind: "update", ...r }) as const),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "updateSeries" } as const) },
  { weight: 2, arbitrary: fc.constant({ kind: "delete" } as const) },
);
const actions = fc.array(action, { maxLength: MAX_STEPS });

const color = (style: string) => new Color().setStyle(style);
const COLOR_BY_CONFIGS: Record<ColorBy, TimeSeriesFloodColorBy | null> = {
  NoColor: null,
  Valid: {
    property: "arrival",
    scale: {
      type: "linear",
      stops: [
        [0, color("#000000")],
        [1, color("#ffffff")],
      ],
    },
  },
  Missing: {
    property: "missing",
    scale: {
      type: "threshold",
      breaks: [1],
      colors: [color("#000000"), color("#ffffff")],
    },
  },
};

// A GPU of 3 texture layers: a series of 1 frame fits, one of 3 does not.
const LIMITS = { maxLayers: 3 };
let fitting: TimeSeriesFloodSeries;
let tooLarge: TimeSeriesFloodSeries;
beforeAll(async () => {
  fitting = await loadRow([{ cells: [0, 1], level: [10, 10] }]);
  tooLarge = await loadRow([
    { cells: [0], level: [10] },
    { cells: [0, 1], level: [10, 10] },
    { cells: [1], level: [10] },
  ]);
});

/** The model's variables the descriptor's state is compared with. */
type Compared = Pick<
  State,
  | "phase"
  | "instance"
  | "shownColorBy"
  | "shownFrame"
  | "loads"
  | "errors"
  | "coreReleases"
  | "rejected"
  | "reported"
>;

/**
 * The model's state as compared; the surface's colorBy and frame mean
 * something only while it shows.
 */
const expected = (s: State, actual: Compared): Compared => ({
  phase: s.phase,
  instance: s.instance,
  shownColorBy: s.instance ? s.shownColorBy : actual.shownColorBy,
  shownFrame: s.instance ? s.shownFrame : actual.shownFrame,
  loads: s.loads,
  errors: s.errors,
  coreReleases: s.coreReleases,
  rejected: s.rejected,
  reported: s.reported,
});

/**
 * The progress emitted, as the model's `reported`; `Decreased` when it fell,
 * which the model never holds.
 */
const reportedOf = (progress: number[]) =>
  progress.some((fraction, i) => i > 0 && fraction < progress[i - 1])
    ? "Decreased"
    : progress.length === 0
      ? "NoProgress"
      : progress[progress.length - 1] === 1
        ? "Complete"
        : "Partial";

/** The descriptor and what it emitted. */
const createReal = () => {
  const { addMesh, cores } = createFakeView(LIMITS);
  const mesh = addMesh({ url: "/flood.zarr", frame: 0 });
  const progress: number[] = [];
  mesh.desc.on("progress", (fraction) => progress.push(fraction));
  return { mesh, cores, progress, rejected: 0 };
};
type Real = ReturnType<typeof createReal>;

/** The descriptor's state, read as the model's variables. */
const observe = (real: Real): Compared => {
  const desc = real.mesh.desc as TimeSeriesFloodMeshDesc;
  const internal = desc as unknown as {
    contents: ({ property: string } | null)[];
    uniforms: { uWaterFrame: { value: number } };
  };
  const worker = loader.fake?.workers[loader.fake.workers.length - 1];
  const instance = desc.raw !== undefined;
  const property = internal.contents[0]?.property;
  return {
    phase: desc.destroyed
      ? "Deleted"
      : instance
        ? "Created"
        : worker && !worker.stopped
          ? "Loading"
          : "Failed",
    instance,
    shownColorBy:
      property === undefined
        ? "NoColor"
        : property === "arrival"
          ? "Valid"
          : "Missing",
    shownFrame: internal.uniforms.uWaterFrame.value,
    loads: real.mesh.events.loads,
    errors: real.mesh.events.errors.length,
    coreReleases: real.cores.released,
    rejected: real.rejected,
    reported: reportedOf(real.progress) as State["reported"],
  };
};

/**
 * Applies an action to the descriptor; an error is a divergence (the
 * model's updates of colorBy and frame never throw).
 */
const apply = (real: Real, action: Action) => {
  const desc = real.mesh.desc;
  const worker = loader.fake?.workers[loader.fake.workers.length - 1];
  switch (action.kind) {
    case "progress":
      // Rising, as the worker's are.
      worker?.progress(action.last ? 1 : 0.5 + real.progress.length / 100);
      return;
    case "done":
      if (action.deleteOnComplete) {
        desc.on("progress", (fraction) => {
          if (fraction === 1) desc.onDestroy();
        });
      }
      worker?.done(action.fits ? fitting : tooLarge);
      return;
    case "workerFails":
      worker?.fail(new Error("water_level is missing"));
      return;
    case "update":
      desc.onUpdateConfig({
        timeSeriesFlood: {
          colorBy: COLOR_BY_CONFIGS[action.colorBy],
          frame: action.frame,
        },
      });
      return;
    case "updateSeries":
      try {
        desc.onUpdateConfig({ timeSeriesFlood: { series: { ...fitting } } });
      } catch {
        real.rejected++;
      }
      return;
    case "delete":
      desc.onDestroy();
      return;
  }
};

const snapshot = (s: State) => ({ ...s });
let nextCase = 0;

/**
 * Runs one case on the model, and with `replay` on the descriptor too,
 * skipping the actions the model does not enable. Throws with the rule
 * broken or the difference, and the actions taken; returns the
 * observations reached.
 */
const runCase = async (
  steps: Action[],
  options: { dropMissingColorBy: boolean; replay: boolean; trace: boolean },
): Promise<Set<Observation>> => {
  const model = new UrlLoadModel(options.dropMissingColorBy);
  const real = options.replay ? createReal() : undefined;
  const reached = new Set(model.observed());
  const taken: Action[] = [];
  const lines: string[] = [];
  const caseId = nextCase++;
  const fail = (what: string) =>
    new Error(`${what}\n  actions: ${JSON.stringify(taken)}`);
  const compare = () => {
    if (!real) return;
    const actual = observe(real);
    const want = expected(model.state, actual);
    if (JSON.stringify(actual) !== JSON.stringify(want))
      throw fail(
        `expected ${JSON.stringify(want)}, got ${JSON.stringify(actual)}`,
      );
  };
  try {
    compare();
    for (const step of steps) {
      if (!model.enabled(step)) continue;
      taken.push(step);
      const from = snapshot(model.state);
      model.step(step);
      const broken = model.broken();
      if (options.trace) {
        const { kind, ...args } = step;
        lines.push(
          JSON.stringify({
            case: caseId,
            from,
            step: kind,
            ...(Object.keys(args).length ? { args: JSON.stringify(args) } : {}),
            to: snapshot(model.state),
            ...(broken ? { broken: [broken] } : {}),
          }),
        );
      }
      if (broken) throw fail(`the model breaks ${broken}`);
      if (real) {
        try {
          apply(real, step);
        } catch (error) {
          throw fail(`the descriptor threw ${String(error)}`);
        }
        // Lets the worker's result reach the descriptor.
        await new Promise((resolve) => setImmediate(resolve));
        compare();
      }
      for (const o of model.observed()) reached.add(o);
    }
  } finally {
    const file = process.env.NAVARA_EXPLORATION_TRACE;
    if (file && lines.length) appendFileSync(file, lines.join("\n") + "\n");
  }
  return reached;
};

/**
 * The cases per observation, with an error naming those reached by fewer
 * than `min` cases.
 */
const reachedTooFew = (counts: Map<Observation, number>, min: number) => {
  const names = Object.keys(OBSERVATIONS) as Observation[];
  const perObservation = names
    .map((name) => `${name}=${counts.get(name) ?? 0}`)
    .join(" ");
  const unreached = names.filter((name) => (counts.get(name) ?? 0) < min);
  return { perObservation, unreached };
};

const tally = (counts: Map<Observation, number>, reached: Set<Observation>) => {
  for (const o of reached) counts.set(o, (counts.get(o) ?? 0) + 1);
};

describe("the url-load lifecycle model", () => {
  it("keeps its rules on any action sequence, and reaches every observation", async () => {
    const file = process.env.NAVARA_EXPLORATION_TRACE;
    if (file) writeFileSync(file, "");
    const counts = new Map<Observation, number>();
    await fc.assert(
      fc.asyncProperty(actions, async (steps) => {
        tally(
          counts,
          await runCase(steps, {
            dropMissingColorBy: true,
            replay: false,
            trace: true,
          }),
        );
      }),
      { seed: SEED, numRuns: MODEL_RUNS },
    );
    const min = Math.max(
      1,
      Math.floor((MIN_CASES_PER_OBSERVATION * MODEL_RUNS) / 300),
    );
    const { perObservation, unreached } = reachedTooFew(counts, min);
    console.log(`model: ${MODEL_RUNS} cases; ${perObservation}`);
    expect(unreached).toEqual([]);
  });

  it("breaks neverBlank in the design that throws on a colorBy naming a missing property", async () => {
    const failure: unknown = await fc
      .assert(
        fc.asyncProperty(actions, async (steps) => {
          await runCase(steps, {
            dropMissingColorBy: false,
            replay: false,
            trace: false,
          });
        }),
        { seed: SEED, numRuns: MODEL_RUNS },
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    // fast-check reports the property's own error as the cause.
    expect(String((failure as { cause?: unknown } | undefined)?.cause)).toMatch(
      /the model breaks neverBlank/,
    );
  });

  it("fails the reachability check below the minimum", () => {
    const names = Object.keys(OBSERVATIONS) as Observation[];
    const atMinimum = new Map(names.map((name) => [name, 3]));
    expect(reachedTooFew(atMinimum, 3).unreached).toEqual([]);
    for (const name of names) {
      const counts = new Map(atMinimum).set(name, 2);
      expect(reachedTooFew(counts, 3).unreached).toEqual([name]);
    }
  });

  it(
    "holds for the descriptor after every step of every case",
    { timeout: 120_000 },
    async () => {
      const counts = new Map<Observation, number>();
      await fc.assert(
        fc.asyncProperty(actions, async (steps) => {
          tally(
            counts,
            await runCase(steps, {
              dropMissingColorBy: true,
              replay: true,
              trace: false,
            }),
          );
        }),
        { seed: SEED, numRuns: NUM_RUNS },
      );
      const min = Math.max(
        1,
        Math.floor((MIN_CASES_PER_OBSERVATION * NUM_RUNS) / 300),
      );
      const { perObservation, unreached } = reachedTooFew(counts, min);
      console.log(`replay: ${NUM_RUNS} cases; ${perObservation}`);
      expect(unreached).toEqual([]);
    },
  );
});
