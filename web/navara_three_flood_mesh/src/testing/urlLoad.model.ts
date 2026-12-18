/**
 * The lifecycle of a `TimeSeriesFloodMeshDesc` that loads its `url` in a
 * worker, as a model written from its rules, not from the descriptor's
 * branches:
 *
 * - nothing is created, and no `load` is emitted, once the mesh is deleted;
 * - the worker's core is released exactly once, when the worker ends;
 * - `load` is emitted only when the surface exists;
 * - the progress reaches 1 exactly when the surface is created, even after
 *   the worker reports its own 1, and `load` follows unless a listener of
 *   that 1 deleted the mesh;
 * - `error` is emitted exactly when no surface appears or a `colorBy` is
 *   dropped;
 * - every update given while the series loads applies once it shows;
 * - a series that loads and fits the GPU always shows: a `colorBy` naming a
 *   property it lacks never leaves the mesh blank.
 *
 * The worker's result arrives as `done` (fitting the GPU or too large for
 * it) or `workerFails`, or never once the mesh is deleted: `loadInWorker`
 * terminates the worker on abort and after its first result. Before it, the
 * worker reports rising fractions, the last of them possibly 1, after which
 * it reports none: its loader drops a fraction no greater than the last. A
 * `colorBy` is none, one naming a property of the series, or one naming a
 * property the series lacks; `frame` stands for every other appearance
 * property.
 *
 * `dropMissingColorBy` compares the two designs of such a `colorBy`: drop it
 * and emit `error` (the descriptor's), or throw while creating the surface.
 * Only the first keeps the rules.
 */

export type Phase = "Loading" | "Created" | "Failed" | "Deleted";
export type ColorBy = "NoColor" | "Valid" | "Missing";
type Cause = "NoCause" | "TooLarge" | "WorkerFailed" | "MissingColorBy";
/** The progress the mesh has emitted: none, below 1, or 1. */
export type Reported = "NoProgress" | "Partial" | "Complete";

export const COLOR_BYS: ColorBy[] = ["NoColor", "Valid", "Missing"];
export const FRAMES = [0, 1, 2];

/** An event the outside world causes. */
export type Action =
  /** The worker reports its progress, `last` its 1, after which it reports none. */
  | { kind: "progress"; last: boolean }
  /**
   * The series has loaded: the surface is created with the style. With
   * `deleteOnComplete`, a listener of the progress deletes the mesh on 1.
   */
  | { kind: "done"; fits: boolean; deleteOnComplete: boolean }
  /** The worker fails, such as on a missing array. */
  | { kind: "workerFails" }
  /**
   * `update({ timeSeriesFlood: { colorBy, frame } })`, also after `delete()`,
   * which the handle does not refuse.
   */
  | { kind: "update"; colorBy: ColorBy; frame: number }
  /**
   * `update({ timeSeriesFlood: { series } })` with another series: throws,
   * before and after the series loads and after `delete()`.
   */
  | { kind: "updateSeries" }
  /** `delete()`, at any point: aborts the worker, removes the surface. */
  | { kind: "delete" };

export type State = {
  phase: Phase;
  /** The worker runs and holds a core. */
  working: boolean;
  coreReleases: number;
  /** What the style holds, applied as the surface is created. */
  styleColorBy: ColorBy;
  styleFrame: number;
  /** What the surface shows; `instance` is whether it exists. */
  instance: boolean;
  shownColorBy: ColorBy;
  shownFrame: number;
  /** Events emitted. */
  loads: number;
  errors: number;
  /** Updates that threw. */
  rejected: number;
  reported: Reported;
  /** The worker has reported its 1. */
  workerReportedAll: boolean;
  /**
   * History: the surface was created, the colorBys dropped, why the surface
   * never appeared, a frame updated before the surface existed.
   */
  surfaceCreated: boolean;
  drops: number;
  cause: Cause;
  patchedBeforeLoad: boolean;
};

/** The rules, each true when it holds. */
const RULES = {
  /** The worker's core is released once, when it stops. */
  coreReleasedOnce: (s: State) =>
    s.coreReleases <= 1 && !s.working === (s.coreReleases === 1),
  /** Nothing shows once deleted. */
  nothingAfterDelete: (s: State) => s.phase !== "Deleted" || !s.instance,
  /** `load` is emitted once, with the surface. */
  loadOnlyWithInstance: (s: State) =>
    s.loads <= 1 &&
    (s.phase !== "Created" || s.loads === 1) &&
    ((s.phase !== "Failed" && s.phase !== "Loading") || s.loads === 0),
  /**
   * `error` is emitted for each dropped colorBy, and once more when no
   * surface appeared.
   */
  errorExactly: (s: State) =>
    s.errors === s.drops + (s.cause === "NoCause" ? 0 : 1),
  /** The progress reaches 1 when the surface is created, and `load` only after it. */
  completeWithSurface: (s: State) =>
    (s.reported === "Complete") === s.surfaceCreated &&
    (s.loads !== 1 || s.reported === "Complete"),
  /** The surface shows the style, every update included. */
  patchesApplied: (s: State) =>
    !s.instance ||
    (s.shownColorBy === s.styleColorBy && s.shownFrame === s.styleFrame),
  /** A series that loads and fits the GPU shows. */
  neverBlank: (s: State) => s.cause !== "MissingColorBy",
};

/**
 * The reachability probes: each is reached by enough cases, or the rules hold
 * vacuously over that state.
 */
export const OBSERVATIONS = {
  /** Deleted while the worker ran. */
  deletedWhileLoading: (s: State) =>
    s.phase === "Deleted" && s.loads === 0 && s.cause === "NoCause",
  /** A colorBy given while loading named a property the series lacks. */
  droppedAtCreation: (s: State) =>
    s.drops > 0 && s.loads === 1 && s.patchedBeforeLoad,
  /** An update given while loading shows on the surface. */
  appliedAtCreation: (s: State) =>
    s.instance && s.patchedBeforeLoad && s.shownFrame !== 0,
  /** The series did not fit the GPU. */
  tooLarge: (s: State) => s.cause === "TooLarge",
  /** Created, then deleted. */
  createdThenDeleted: (s: State) => s.phase === "Deleted" && s.loads === 1,
  /** The worker reported its 1 while the surface does not exist yet. */
  workerDoneBeforeSurface: (s: State) =>
    s.workerReportedAll && s.phase === "Loading",
  /** A listener of the progress deleted the mesh on 1, before `load`. */
  deletedOnComplete: (s: State) =>
    s.phase === "Deleted" && s.reported === "Complete" && s.loads === 0,
  /** The worker reported its 1, then the series did not fit the GPU. */
  workerDoneThenTooLarge: (s: State) =>
    s.workerReportedAll && s.cause === "TooLarge",
};

export type Observation = keyof typeof OBSERVATIONS;

export class UrlLoadModel {
  state: State = {
    phase: "Loading",
    working: true,
    coreReleases: 0,
    styleColorBy: "NoColor",
    styleFrame: 0,
    instance: false,
    shownColorBy: "NoColor",
    shownFrame: 0,
    loads: 0,
    errors: 0,
    rejected: 0,
    reported: "NoProgress",
    workerReportedAll: false,
    surfaceCreated: false,
    drops: 0,
    cause: "NoCause",
    patchedBeforeLoad: false,
  };

  constructor(readonly dropMissingColorBy: boolean) {}

  enabled(action: Action): boolean {
    const s = this.state;
    switch (action.kind) {
      case "progress":
        return s.working && !s.workerReportedAll;
      case "done":
      case "workerFails":
        return s.working && s.phase === "Loading";
      case "update":
      case "updateSeries":
        return true;
      case "delete":
        return s.phase !== "Deleted";
    }
  }

  /** Applies an enabled action; throws on a disabled one. */
  step(action: Action): void {
    if (!this.enabled(action))
      throw new Error(`${JSON.stringify(action)} is not enabled`);
    const s = this.state;
    switch (action.kind) {
      case "progress":
        s.reported = "Partial";
        s.workerReportedAll = action.last;
        return;
      case "done":
        s.working = false;
        s.coreReleases++;
        if (!action.fits) {
          this.fail("TooLarge");
        } else if (s.styleColorBy === "Missing" && !this.dropMissingColorBy) {
          this.fail("MissingColorBy");
        } else {
          const dropped = s.styleColorBy === "Missing" ? 1 : 0;
          const colorBy = dropped ? "NoColor" : s.styleColorBy;
          s.phase = action.deleteOnComplete ? "Deleted" : "Created";
          s.instance = !action.deleteOnComplete;
          s.styleColorBy = colorBy;
          s.shownColorBy = colorBy;
          s.shownFrame = s.styleFrame;
          if (!action.deleteOnComplete) s.loads++;
          s.errors += dropped;
          s.drops += dropped;
          // Once the surface exists, right before `load`.
          s.reported = "Complete";
          s.surfaceCreated = true;
        }
        return;
      case "workerFails":
        s.working = false;
        s.coreReleases++;
        this.fail("WorkerFailed");
        return;
      case "update":
        if (!s.instance) {
          // Stored; the property is checked once the series is known.
          s.styleColorBy = action.colorBy;
          s.styleFrame = action.frame;
          s.patchedBeforeLoad ||= s.phase === "Loading";
        } else if (action.colorBy !== "Missing" || this.dropMissingColorBy) {
          const dropped = action.colorBy === "Missing" ? 1 : 0;
          const colorBy = dropped ? "NoColor" : action.colorBy;
          s.styleColorBy = colorBy;
          s.styleFrame = action.frame;
          s.shownColorBy = colorBy;
          s.shownFrame = action.frame;
          s.errors += dropped;
          s.drops += dropped;
        }
        // Otherwise thrown before anything changes.
        return;
      case "updateSeries":
        s.rejected++;
        return;
      case "delete":
        if (s.working) s.coreReleases++;
        s.phase = "Deleted";
        s.working = false;
        s.instance = false;
        return;
    }
  }

  private fail(cause: Cause) {
    this.state.phase = "Failed";
    this.state.instance = false;
    this.state.errors++;
    this.state.cause = cause;
  }

  /** The first rule the state breaks, or `undefined`. */
  broken(): keyof typeof RULES | undefined {
    return (Object.keys(RULES) as (keyof typeof RULES)[]).find(
      (name) => !RULES[name](this.state),
    );
  }

  /** The observations the state is in. */
  observed(): Observation[] {
    return (Object.keys(OBSERVATIONS) as Observation[]).filter((name) =>
      OBSERVATIONS[name](this.state),
    );
  }
}
