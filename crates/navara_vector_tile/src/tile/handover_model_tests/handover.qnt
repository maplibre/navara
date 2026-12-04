// Hand-over of drawn vector tiles, written from its rules (a drawn area stays
// drawn until the tiles replacing it are drawn, and a tile takes over only
// once its features are constructed and reported rendered) and the design,
// not from the traversal's branches. One exception: where the rules leave a
// choice open, `joinsDrawnSiblings` fixes the one the implementation
// makes. The replay compares `drawn` for equality, so a change to that
// behaviour changes that definition too.
//
// The view is fixed and sees one branch of a quadtree with max_zoom 2: the
// root, one z1 tile and two z2 tiles under it. The selection is a level cut
// (all tiles in view at `level`). Requests never fail and the source has data
// for every tile; nothing is evicted.
//
// `mod.rs` replays the traces of `handover.<instance>.jsonl` against the real
// systems. After changing this file, regenerate them (this also checks the
// declared invariant and counts the observations):
//
//   node scripts/quint-traces.mjs crates/navara_vector_tile/src/tile/handover_model_tests/handover.qnt \
//     --main allLevels,belowRoot --vars level,drawn --seed 7 --traces 300 --steps 30
module vector_tile_handover {
  // The coarsest level a view selects.
  const MIN_LEVEL: int

  type Data = Idle | Requested | Loaded
  // Asked: the traversal spawned the tile for the frontend to build.
  // Constructed: the frontend built its features. Reported: it reported
  // them rendered.
  type Build = Unasked | Asked | Constructed | Reported

  pure val ROOT = 0
  pure val TILES = Set(0, 1, 2, 3)
  pure val LEAVES = Set(2, 3)
  val LEVELS = MIN_LEVEL.to(2)
  pure def zoomOf(t: int): int = if (t == 0) 0 else if (t == 1) 1 else 2
  // Strict ancestors and descendants in the branch.
  pure def ancestors(t: int): Set[int] = if (t == 0) Set() else if (t == 1) Set(0) else Set(0, 1)
  pure def descendants(t: int): Set[int] = if (t == 0) Set(1, 2, 3) else if (t == 1) Set(2, 3) else Set()
  pure def selectedAt(l: int): Set[int] = TILES.filter(t => zoomOf(t) == l)
  pure def siblings(t: int): Set[int] = if (t == 2) Set(3) else if (t == 3) Set(2) else Set()

  var level: int
  var data: int -> Data
  var build: int -> Build
  var drawn: Set[int]
  // `drawn` before the last step: the rule compares a pass with the state
  // it started from.
  var prevDrawn: Set[int]

  def selected: Set[int] = selectedAt(level)
  // Constructed and reported rendered: the tile can be drawn.
  def isBuilt(t: int): bool = data.get(t) == Loaded and build.get(t) == Reported

  action init = {
    nondet l = LEVELS.oneOf()
    all {
      level' = l,
      data' = TILES.mapBy(_ => Idle),
      build' = TILES.mapBy(_ => Unasked),
      drawn' = Set(),
      prevDrawn' = Set(),
    }
  }

  // The camera or the max SSE changes: another level is selected.
  action setView(l: int): bool = all {
    l != level,
    level' = l,
    data' = data, build' = build, drawn' = drawn, prevDrawn' = drawn,
  }

  // The data of a requested tile arrives.
  action deliver(t: int): bool = all {
    data.get(t) == Requested,
    data' = data.set(t, Loaded),
    level' = level, build' = build, drawn' = drawn, prevDrawn' = drawn,
  }

  // The frontend builds the features of a tile the traversal asked for...
  action construct(t: int): bool = all {
    build.get(t) == Asked,
    build' = build.set(t, Constructed),
    level' = level, data' = data, drawn' = drawn, prevDrawn' = drawn,
  }

  // ...and reports them rendered.
  action report(t: int): bool = all {
    build.get(t) == Constructed,
    build' = build.set(t, Reported),
    level' = level, data' = data, drawn' = drawn, prevDrawn' = drawn,
  }

  // A drawn tile above selected tiles hands over once every selected tile
  // under it is built: until then it holds the whole area.
  def handsDown(d: int): bool = selected.intersect(descendants(d)).forall(s => isBuilt(s))

  // Whether a selected tile is drawn after a pass: once built, unless a
  // drawn tile above it still holds the area for its siblings.
  def drawsSelected(s: int): bool =
    isBuilt(s) and ancestors(s).intersect(drawn).forall(d => handsDown(d))

  // Whether a drawn tile that is not selected stays drawn: until a selected
  // tile above it is drawn, or the selected tiles under it are.
  def keepsDrawn(t: int): bool = and {
    not(ancestors(t).intersect(selected).exists(s => drawsSelected(s))),
    selected.intersect(descendants(t)) == Set() or not(handsDown(t)),
  }

  // A built tile completes the group of its drawn siblings while the
  // selected tile above them is not drawn yet. Not fixed by the rule (it
  // allows the area to stay empty); the implementation fills it.
  def joinsDrawnSiblings(t: int): bool = and {
    isBuilt(t),
    siblings(t).exists(s => drawn.contains(s) and keepsDrawn(s)),
  }

  // One traversal: requests the selected tiles without data, asks the
  // frontend to build the loaded ones, and hands over.
  action pass = all {
    data' = TILES.mapBy(t =>
      if (selected.contains(t) and data.get(t) == Idle) Requested else data.get(t)),
    build' = TILES.mapBy(t =>
      if (selected.contains(t) and data.get(t) == Loaded and build.get(t) == Unasked) Asked
      else build.get(t)),
    drawn' = TILES.filter(t =>
      if (selected.contains(t)) drawsSelected(t)
      else if (drawn.contains(t)) keepsDrawn(t)
      else joinsDrawnSiblings(t)),
    prevDrawn' = drawn,
    level' = level,
  }

  action step = any {
    { nondet l = LEVELS.oneOf() setView(l) },
    { nondet t = TILES.oneOf() deliver(t) },
    { nondet t = TILES.oneOf() construct(t) },
    { nondet t = TILES.oneOf() report(t) },
    pass,
  }

  pure def pathTo(leaf: int): Set[int] = ancestors(leaf).union(Set(leaf))

  // In every pass, an area drawn before it stays drawn; a tile starts being
  // drawn only when it or a tile above it is selected, and it is constructed
  // and reported rendered; no tile is drawn with a drawn ancestor. Failed
  // tiles and tiles without data, the rule's exceptions, are not in the model.
  invariant drawnAreaKeptUntilReplaced = and {
    drawn.forall(t => ancestors(t).intersect(drawn) == Set()),
    LEAVES.forall(leaf =>
      pathTo(leaf).intersect(prevDrawn) != Set() implies pathTo(leaf).intersect(drawn) != Set()),
    drawn.exclude(prevDrawn).forall(t =>
      build.get(t) == Reported and pathTo(t).intersect(selected) != Set()),
  }

  // Reachability probes: each must be observed, or the invariant holds
  // vacuously over that state.
  // The root is selected and loaded but not built while finer tiles are drawn.
  observation rootHeldUnbuilt = and {
    level == 0,
    data.get(ROOT) == Loaded,
    build.get(ROOT) != Reported,
    drawn.exists(t => t != ROOT),
  }
  // A zoom-out selected a tile that is not drawn while tiles under it are.
  observation zoomOutHeld =
    selected.exists(s => not(drawn.contains(s)) and descendants(s).intersect(drawn) != Set())
  // A drawn tile holds the area for selected tiles under it.
  observation zoomInHeld =
    drawn.exists(d => selected.intersect(descendants(d)) != Set())
}

module allLevels { import vector_tile_handover(MIN_LEVEL = 0).* }
// The root is never selected: what the root's hand-over does stays out.
module belowRoot { import vector_tile_handover(MIN_LEVEL = 1).* }
