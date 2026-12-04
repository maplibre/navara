// Plan-time model of a 3D Tiles layer's lifecycle under a memory budget that
// keeps hidden tiles in a retention pool. The constants select the design.
// From this directory, with the Quint the root package.json pins; the
// typescript backend downloads nothing at run time:
//
//   pnpm exec quint run tiles3d_lifecycle.qnt --main=hideOnDelete --invariant=deleteReleasesResources --mbt --backend=typescript   (fails)
//   pnpm exec quint run tiles3d_lifecycle.qnt --main=freeOnDelete --invariant=deleteReleasesResources --max-steps=30 --max-samples=100000 --backend=typescript
//   pnpm exec quint run tiles3d_lifecycle.qnt --main=freeOnDelete --invariant=poolNeverUsed --backend=typescript   (must fail)
module lifecycle {
  // delete() frees the layer's tiles instead of hiding them for the cleanup.
  const FREE_ON_DELETE: bool
  // A completion for a deleted layer's tile is dropped (the frontend checks
  // the abort signal after every await).
  const DROP_LATE_COMPLETION: bool

  type TileState = Absent | Loading | Visible | Hidden | Retained
  pure val LAYERS = Set(1, 2)
  pure val TILES = Set(1, 2, 3, 4)
  pure val POOL = 2
  pure def owner(t: int): int = if (t <= 2) 1 else 2

  var alive: Set[int]
  // Layer ids are never reused.
  var used: Set[int]
  var tile: int -> TileState

  def retainedCount = TILES.filter(t => tile.get(t) == Retained).size()

  action init = all { alive' = Set(), used' = Set(), tile' = TILES.mapBy(_ => Absent) }

  action setTile(t: int, s: TileState): bool = all {
    tile' = tile.set(t, s), alive' = alive, used' = used,
  }

  action addLayer(l: int): bool = all {
    not(used.contains(l)),
    alive' = alive.union(Set(l)), used' = used.union(Set(l)), tile' = tile,
  }
  action request(t: int): bool = all {
    alive.contains(owner(t)), tile.get(t) == Absent, setTile(t, Loading),
  }
  // The asynchronous decode finishes, possibly after the layer was deleted.
  action complete(t: int): bool = all {
    tile.get(t) == Loading,
    setTile(t, if (DROP_LATE_COMPLETION and not(alive.contains(owner(t)))) Absent else Visible),
  }
  action traverseHides(t: int): bool = all { tile.get(t) == Visible, setTile(t, Hidden) }
  action reshow(t: int): bool = all {
    alive.contains(owner(t)), tile.get(t) == Retained, setTile(t, Visible),
  }
  // The cleanup keeps hidden tiles while the pool has room.
  action cleanup(t: int): bool = all {
    tile.get(t) == Hidden, setTile(t, if (retainedCount < POOL) Retained else Absent),
  }
  action evict(t: int): bool = all { tile.get(t) == Retained, setTile(t, Absent) }
  action deleteLayer(l: int): bool = all {
    alive.contains(l),
    alive' = alive.exclude(Set(l)),
    used' = used,
    tile' = TILES.mapBy(t =>
      if (owner(t) != l or tile.get(t) == Absent) tile.get(t)
      else if (FREE_ON_DELETE) (if (tile.get(t) == Loading) Loading else Absent)
      else if (tile.get(t) == Visible) Hidden
      else tile.get(t)),
  }

  action step = {
    nondet l = LAYERS.oneOf()
    nondet t = TILES.oneOf()
    any { addLayer(l), request(t), complete(t), traverseHides(t), reshow(t), cleanup(t), evict(t), deleteLayer(l) }
  }

  // layer.delete() releases the layer's resources. Hidden (until the
  // cleanup runs) and Loading (until the completion arrives) are transient.
  val deleteReleasesResources = TILES.forall(t =>
    alive.contains(owner(t)) or not(Set(Visible, Retained).contains(tile.get(t))))

  // Reachability probe: must fail, or the pool is never exercised.
  val poolNeverUsed = retainedCount == 0
}

module hideOnDelete { import lifecycle(FREE_ON_DELETE = false, DROP_LATE_COMPLETION = true).* }
module noAbortCheck { import lifecycle(FREE_ON_DELETE = true, DROP_LATE_COMPLETION = false).* }
module freeOnDelete { import lifecycle(FREE_ON_DELETE = true, DROP_LATE_COMPLETION = true).* }
