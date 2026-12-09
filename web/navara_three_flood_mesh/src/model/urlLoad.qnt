// The lifecycle of a `TimeSeriesFloodMeshDesc` that loads its `url` in a
// worker, written from its rules, not from the descriptor's branches:
//
// - nothing is created, and no `load` is emitted, once the mesh is deleted;
// - the worker's core is released exactly once, when the worker ends;
// - `load` is emitted only when the surface exists;
// - the progress reaches 1 exactly when the surface is created, even after
//   the worker reports its own 1, and `load` follows unless a listener of
//   that 1 deleted the mesh;
// - `error` is emitted exactly when no surface appears or a `colorBy` is
//   dropped;
// - every update given while the series loads applies once it shows;
// - a series that loads and fits the GPU always shows: a `colorBy` naming a
//   property it lacks never leaves the mesh blank.
//
// The worker's result arrives as `done` (fitting the GPU or too large for
// it) or `workerFails`, or never once the mesh is deleted: `loadInWorker`
// terminates the worker on abort and after its first result. Before it, the
// worker reports rising fractions, the last of them possibly 1, after which
// it reports none: its loader drops a fraction no greater than the last. A `colorBy` is
// none, one naming a property of the series, or one naming a property the
// series lacks; `frame` stands for every other appearance property.
//
// `DROP_MISSING_COLORBY` compares the two designs of such a `colorBy`: drop
// it and emit `error` (the descriptor's), or throw while creating the
// surface. Only `dropMissing` holds the rules.
//
// `TimeSeriesFloodMeshDesc.replay.test.ts` replays the traces of
// `urlLoad.dropMissing.jsonl` against the descriptor. After changing this
// file, regenerate them (this also checks the invariant and counts the
// observations), from the repository root:
//
//   node scripts/quint-traces.mjs web/navara_three_flood_mesh/src/model/urlLoad.qnt \
//     --main dropMissing --vars phase,instance,shownColorBy,shownFrame,loads,errors,coreReleases,rejected,reported \
//     --seed 7 --traces 300 --steps 15
module urlLoad {
  const DROP_MISSING_COLORBY: bool

  type Phase = Loading | Created | Failed | Deleted
  type ColorBy = NoColor | Valid | Missing
  type Cause = NoCause | TooLarge | WorkerFailed | MissingColorBy
  // The progress the mesh has emitted: none, below 1, or 1.
  type Reported = NoProgress | Partial | Complete

  pure val COLORBYS = Set(NoColor, Valid, Missing)
  pure val FRAMES = Set(0, 1, 2)

  var phase: Phase
  // The worker runs and holds a core.
  var working: bool
  var coreReleases: int
  // What the style holds, applied as the surface is created.
  var styleColorBy: ColorBy
  var styleFrame: int
  // What the surface shows; `instance` is whether it exists.
  var instance: bool
  var shownColorBy: ColorBy
  var shownFrame: int
  // Events emitted.
  var loads: int
  var errors: int
  // Updates that threw.
  var rejected: int
  var reported: Reported
  // The worker has reported its 1.
  var workerReportedAll: bool
  // History: the surface was created.
  var surfaceCreated: bool
  // History: the colorBys dropped, why the surface never appeared, a load
  // emitted after the delete or without a surface, a frame updated before
  // the surface existed.
  var drops: int
  var cause: Cause
  var badLoad: bool
  var patchedBeforeLoad: bool

  action init = all {
    phase' = Loading,
    working' = true,
    coreReleases' = 0,
    styleColorBy' = NoColor,
    styleFrame' = 0,
    instance' = false,
    shownColorBy' = NoColor,
    shownFrame' = 0,
    loads' = 0,
    errors' = 0,
    rejected' = 0,
    reported' = NoProgress,
    workerReportedAll' = false,
    surfaceCreated' = false,
    drops' = 0,
    cause' = NoCause,
    badLoad' = false,
    patchedBeforeLoad' = false,
  }

  action unchangedStyle = all {
    styleColorBy' = styleColorBy, styleFrame' = styleFrame,
    shownColorBy' = shownColorBy, shownFrame' = shownFrame,
  }

  action unchangedProgress = all {
    reported' = reported, workerReportedAll' = workerReportedAll,
    surfaceCreated' = surfaceCreated,
  }

  // The worker reports its progress, `last` its 1, after which it reports
  // none: the mesh reports a progress below 1.
  action progress(last: bool): bool = all {
    working,
    not(workerReportedAll),
    reported' = Partial,
    workerReportedAll' = last,
    surfaceCreated' = surfaceCreated,
    phase' = phase, working' = working, coreReleases' = coreReleases,
    unchangedStyle,
    instance' = instance, loads' = loads, errors' = errors, rejected' = rejected,
    drops' = drops, cause' = cause, badLoad' = badLoad,
    patchedBeforeLoad' = patchedBeforeLoad,
  }

  // The series has loaded: the surface is created with the style. With
  // `deleteOnComplete`, a listener of the progress deletes the mesh on 1.
  action done(fits: bool, deleteOnComplete: bool): bool = all {
    working,
    phase == Loading,
    working' = false,
    coreReleases' = coreReleases + 1,
    rejected' = rejected,
    patchedBeforeLoad' = patchedBeforeLoad,
    workerReportedAll' = workerReportedAll,
    if (not(fits)) all {
      phase' = Failed, instance' = false, unchangedStyle,
      loads' = loads, errors' = errors + 1, drops' = drops,
      cause' = TooLarge, badLoad' = badLoad, reported' = reported,
      surfaceCreated' = surfaceCreated,
    } else if (styleColorBy == Missing and not(DROP_MISSING_COLORBY)) all {
      phase' = Failed, instance' = false, unchangedStyle,
      loads' = loads, errors' = errors + 1, drops' = drops,
      cause' = MissingColorBy, badLoad' = badLoad, reported' = reported,
      surfaceCreated' = surfaceCreated,
    } else {
      val colorBy = if (styleColorBy == Missing) NoColor else styleColorBy
      val dropped = if (styleColorBy == Missing) 1 else 0
      all {
        phase' = if (deleteOnComplete) Deleted else Created,
        instance' = not(deleteOnComplete),
        styleColorBy' = colorBy, styleFrame' = styleFrame,
        shownColorBy' = colorBy, shownFrame' = styleFrame,
        loads' = if (deleteOnComplete) loads else loads + 1,
        errors' = errors + dropped, drops' = drops + dropped,
        cause' = cause, badLoad' = badLoad,
        // Once the surface exists, right before `load`.
        reported' = Complete,
        surfaceCreated' = true,
      }
    },
  }

  // The worker fails, such as on a missing array.
  action workerFails = all {
    working,
    phase == Loading,
    phase' = Failed,
    working' = false,
    coreReleases' = coreReleases + 1,
    unchangedStyle,
    instance' = false, loads' = loads, errors' = errors + 1, rejected' = rejected,
    drops' = drops, cause' = WorkerFailed, badLoad' = badLoad,
    patchedBeforeLoad' = patchedBeforeLoad,
    unchangedProgress,
  }

  // `update({ timeSeriesFlood: { colorBy, frame } })`, also after `delete()`,
  // which the handle does not refuse.
  action update(c: ColorBy, f: int): bool = all {
    phase' = phase, working' = working, coreReleases' = coreReleases,
    loads' = loads, rejected' = rejected, cause' = cause, badLoad' = badLoad,
    instance' = instance,
    unchangedProgress,
    if (instance) {
      if (c == Missing and not(DROP_MISSING_COLORBY)) all {
        // Thrown before anything changes.
        styleColorBy' = styleColorBy, styleFrame' = styleFrame,
        shownColorBy' = shownColorBy,
        shownFrame' = shownFrame, errors' = errors, drops' = drops,
        patchedBeforeLoad' = patchedBeforeLoad,
      } else {
        val colorBy = if (c == Missing) NoColor else c
        val dropped = if (c == Missing) 1 else 0
        all {
          styleColorBy' = colorBy, styleFrame' = f,
          shownColorBy' = colorBy, shownFrame' = f,
          errors' = errors + dropped, drops' = drops + dropped,
          patchedBeforeLoad' = patchedBeforeLoad,
        }
      }
    } else all {
      // Stored; the property is checked once the series is known.
      styleColorBy' = c, styleFrame' = f,
      shownColorBy' = shownColorBy, shownFrame' = shownFrame,
      errors' = errors, drops' = drops,
      patchedBeforeLoad' = (patchedBeforeLoad or phase == Loading),
    },
  }

  // `update({ timeSeriesFlood: { series } })` with another series: throws,
  // before and after the series loads and after `delete()`.
  action updateSeries = all {
    phase' = phase, working' = working, coreReleases' = coreReleases,
    unchangedStyle,
    instance' = instance, loads' = loads, errors' = errors,
    rejected' = rejected + 1,
    drops' = drops, cause' = cause, badLoad' = badLoad,
    patchedBeforeLoad' = patchedBeforeLoad,
    unchangedProgress,
  }

  // `delete()`, at any point: aborts the worker, removes the surface.
  action delete = all {
    phase != Deleted,
    phase' = Deleted,
    working' = false,
    coreReleases' = if (working) coreReleases + 1 else coreReleases,
    unchangedStyle,
    instance' = false, loads' = loads, errors' = errors, rejected' = rejected,
    drops' = drops, cause' = cause, badLoad' = badLoad,
    patchedBeforeLoad' = patchedBeforeLoad,
    unchangedProgress,
  }

  action step = any {
    { nondet last = Set(true, false).oneOf() progress(last) },
    {
      nondet fits = Set(true, false).oneOf()
      nondet deleteOnComplete = Set(true, false).oneOf()
      done(fits, deleteOnComplete)
    },
    workerFails,
    { nondet c = COLORBYS.oneOf() nondet f = FRAMES.oneOf() update(c, f) },
    updateSeries,
    delete,
  }

  // The worker's core is released once, when it stops.
  val coreReleasedOnce =
    coreReleases <= 1 and (not(working) iff coreReleases == 1)
  // Nothing shows once deleted.
  val nothingAfterDelete = phase == Deleted implies not(instance)
  // `load` is emitted once, with the surface.
  val loadOnlyWithInstance =
    loads <= 1 and (phase == Created implies loads == 1) and
    (phase == Failed or phase == Loading implies loads == 0)
  // `error` is emitted for each dropped colorBy, and once more when no
  // surface appeared.
  val errorExactly =
    errors == drops + (if (cause == NoCause) 0 else 1)
  // The progress reaches 1 when the surface is created, and `load` only
  // after it.
  val completeWithSurface =
    ((reported == Complete) iff surfaceCreated) and
    (loads == 1 implies reported == Complete)
  // The surface shows the style, every update included.
  val patchesApplied =
    instance implies (shownColorBy == styleColorBy and shownFrame == styleFrame)
  // A series that loads and fits the GPU shows.
  val neverBlank = cause != MissingColorBy
  invariant rules = and {
    coreReleasedOnce, nothingAfterDelete, loadOnlyWithInstance,
    errorExactly, patchesApplied, neverBlank, completeWithSurface,
  }

  // Reachability probes: each must be observed, or the rules hold
  // vacuously over that state.
  // Deleted while the worker ran.
  observation deletedWhileLoading =
    phase == Deleted and loads == 0 and cause == NoCause
  // A colorBy given while loading named a property the series lacks.
  observation droppedAtCreation = drops > 0 and loads == 1 and patchedBeforeLoad
  // An update given while loading shows on the surface.
  observation appliedAtCreation = instance and patchedBeforeLoad and shownFrame != 0
  // The series did not fit the GPU.
  observation tooLarge = cause == TooLarge
  // Created, then deleted.
  observation createdThenDeleted = phase == Deleted and loads == 1
  // The worker reported its 1 while the surface does not exist yet.
  observation workerDoneBeforeSurface = workerReportedAll and phase == Loading
  // A listener of the progress deleted the mesh on 1, before `load`.
  observation deletedOnComplete =
    phase == Deleted and reported == Complete and loads == 0
  // The worker reported its 1, then the series did not fit the GPU.
  observation workerDoneThenTooLarge = workerReportedAll and cause == TooLarge
}

module dropMissing { import urlLoad(DROP_MISSING_COLORBY = true).* }
// The rejected design: a missing property throws while creating the surface.
module throwMissing { import urlLoad(DROP_MISSING_COLORBY = false).* }
