/**
 * Replays the traces of the url-load lifecycle model (`model/urlLoad.qnt`)
 * against `TimeSeriesFloodMeshDesc` and compares the descriptor's state with
 * the model's after every step.
 *
 * Real: the descriptor, its lifecycle state from `BaseDesc`, and series
 * loaded by `loadTimeSeriesFlood`. Mocked: the worker (`loadInWorker`,
 * terminated on abort and after its first result, as the real one is), the
 * view's context and its GPU limits, `ThreeView.addMesh` reporting a failed
 * creation as `error`, and the shader and geometry helpers of
 * `@navaramap/three`. The model leaves out rendering, the waves, `visible`
 * and every appearance property but `frame` and `colorBy`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Color } from "@navaramap/three";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { TimeSeriesFloodSeries } from "./series";
import { createFakeView } from "./testing/fakeView";
import { loadRow } from "./testing/rowSeries";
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

const MODEL = resolve(__dirname, "model/urlLoad.qnt");
const TRACES = resolve(__dirname, "model/urlLoad.dropMissing.jsonl");
const REGENERATE =
  "node scripts/quint-traces.mjs web/navara_three_flood_mesh/src/model/urlLoad.qnt " +
  "--main dropMissing --vars phase,instance,shownColorBy,shownFrame,loads,errors,coreReleases,rejected,reported " +
  "--seed 7 --traces 300 --steps 15";
/** Each observation of the model, and whether the traces must reach it. */
const OBSERVATIONS: Record<string, boolean> = {
  deletedWhileLoading: true,
  droppedAtCreation: true,
  appliedAtCreation: true,
  tooLarge: true,
  createdThenDeleted: true,
  workerDoneBeforeSurface: true,
  deletedOnComplete: true,
  workerDoneThenTooLarge: true,
};

type Step = [string, Record<string, unknown>?, Record<string, unknown>?];
type State = {
  phase: string;
  instance: boolean;
  shownColorBy: string;
  shownFrame: number;
  loads: number;
  errors: number;
  coreReleases: number;
  rejected: number;
  reported: string;
};

const readTraces = () => {
  const [header, ...lines] = readFileSync(TRACES, "utf8")
    .split("\n")
    .filter((line) => line !== "");
  return {
    header: JSON.parse(header) as {
      sha256: string;
      quint: string;
      backend: string;
      traces: number;
      observations: Record<string, number>;
    },
    traces: lines.map((line) =>
      (JSON.parse(line) as (string | Step)[]).map((step): Step =>
        typeof step === "string" ? [step] : step,
      ),
    ),
  };
};

const color = (style: string) => new Color().setStyle(style);
const COLOR_BYS: Record<string, TimeSeriesFloodColorBy | null> = {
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

/** The descriptor's state, read as the model's variables. */
const observe = (
  desc: TimeSeriesFloodMeshDesc,
  events: { loads: number; errors: unknown[] },
  cores: { released: number },
  rejected: number,
  progress: number[],
): State => {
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
    loads: events.loads,
    errors: events.errors.length,
    coreReleases: cores.released,
    rejected,
    reported: reportedOf(progress),
  };
};

/** Replays one trace; returns the first step that differs, if any. */
const replay = async (trace: Step[]) => {
  const { addMesh, cores } = createFakeView(LIMITS);
  let mesh: ReturnType<typeof addMesh> | undefined;
  let rejected = 0;
  const progress: number[] = [];
  const model: Partial<State> = {};
  for (const [i, [action, picks = {}, vars = {}]] of trace.entries()) {
    const worker = () => loader.fake?.workers[loader.fake.workers.length - 1];
    switch (action) {
      case "init":
        mesh = addMesh({ url: "/flood.zarr", frame: 0 });
        mesh.desc.on("progress", (fraction) => progress.push(fraction));
        break;
      case "progress":
        // Rising, as the worker's are.
        worker()?.progress(picks.last ? 1 : 0.5 + progress.length / 100);
        break;
      case "done":
        if (picks.deleteOnComplete) {
          const desc = mesh?.desc;
          desc?.on("progress", (fraction) => {
            if (fraction === 1) desc.onDestroy();
          });
        }
        worker()?.done(picks.fits ? fitting : tooLarge);
        break;
      case "workerFails":
        worker()?.fail(new Error("water_level is missing"));
        break;
      case "update":
        try {
          mesh?.desc.onUpdateConfig({
            timeSeriesFlood: {
              colorBy: COLOR_BYS[picks.c as string],
              frame: picks.f as number,
            },
          });
        } catch (error) {
          // The model's updates never throw.
          return {
            step: i,
            action,
            picks,
            expected: vars,
            actual: String(error),
          };
        }
        break;
      case "updateSeries":
        try {
          mesh?.desc.onUpdateConfig({
            timeSeriesFlood: { series: { ...fitting } },
          });
        } catch {
          rejected++;
        }
        break;
      case "delete":
        mesh?.desc.onDestroy();
        break;
      default:
        throw new Error(`unknown action ${action}`);
    }
    // Lets the worker's result reach the descriptor.
    await new Promise((resolve) => setImmediate(resolve));
    Object.assign(model, vars);
    if (!mesh) throw new Error("the trace does not start with init");
    const actual = observe(mesh.desc, mesh.events, cores, rejected, progress);
    // The surface's colorBy and frame mean something only while it shows.
    const expected = { ...actual, ...model } as State;
    if (!expected.instance) {
      expected.shownColorBy = actual.shownColorBy;
      expected.shownFrame = actual.shownFrame;
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      return { step: i, action, picks, expected, actual };
    }
  }
  return undefined;
};

describe("the url-load lifecycle model", () => {
  const { header, traces } = readTraces();

  it("was generated from the model on disk by the pinned Quint", () => {
    const model = readFileSync(MODEL, "utf8").replace(/\r\n/g, "\n");
    const pinned = (
      JSON.parse(
        readFileSync(resolve(__dirname, "../../../package.json"), "utf8"),
      ) as { devDependencies: Record<string, string> }
    ).devDependencies["@informalsystems/quint"];
    expect({
      // Named in a failure, which a stale file causes.
      regenerate: REGENERATE,
      sha256: createHash("sha256").update(model).digest("hex"),
      quint: pinned,
      backend: "typescript",
      traces: header.traces,
    }).toEqual({
      regenerate: REGENERATE,
      sha256: header.sha256,
      quint: header.quint,
      backend: header.backend,
      traces: traces.length,
    });
  });

  it("reaches every observation it must", () => {
    expect(Object.keys(header.observations).sort()).toEqual(
      Object.keys(OBSERVATIONS).sort(),
    );
    const unreached = Object.entries(OBSERVATIONS)
      .filter(
        ([name, required]) => required && !(header.observations[name] > 0),
      )
      .map(([name]) => name);
    expect(unreached).toEqual([]);
  });

  it(
    "holds for the descriptor after every step of every trace",
    { timeout: 60_000 },
    async () => {
      const divergent = [];
      for (const [line, trace] of traces.entries()) {
        const difference = await replay(trace);
        if (difference) divergent.push({ line: line + 2, ...difference });
      }
      const shortest = divergent.sort((a, b) => a.step - b.step)[0];
      expect(
        shortest &&
          `${divergent.length} traces diverge; the shortest, line ${shortest.line} of ` +
            `${TRACES}, at step ${shortest.step} (${shortest.action} ` +
            `${JSON.stringify(shortest.picks)}): expected ${JSON.stringify(shortest.expected)}, ` +
            `got ${JSON.stringify(shortest.actual)}`,
      ).toBeUndefined();
    },
  );
});
