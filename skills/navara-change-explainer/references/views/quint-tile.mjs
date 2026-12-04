// View of skills/navara-verify/references/examples/tiles3d_lifecycle.qnt:
// the lifecycle of tile 1 (owned by layer 1) as the app author sees it.
// From the repository root:
//
//   node skills/navara-change-explainer/scripts/statechart.mjs \
//     skills/navara-verify/references/examples/tiles3d_lifecycle.qnt \
//     --main=hideOnDelete \
//     --view=skills/navara-change-explainer/references/views/quint-tile.mjs \
//     --invariant='tileReleased=alive.contains(1) or not(Set(Visible, Retained).contains(tile.get(1)))' \
//     --out=<dir>
//
// The model's own invariant covers every tile; a one-tile chart checks its
// one-tile form, or chart states would merge states that break it for
// another tile.
//
// test: none, it runs only inside statechart.mjs, which exits 2 on a state
// it cannot draw and checks the chart's rules; check it with the command
// above.

const TILE = 1;
const LAYER = 1;

const WHILE_DELETED = {
  Absent: "Released",
  Loading: "Still loading",
  Visible: "Still drawn",
  Hidden: "Hidden, waiting for the cleanup",
  Retained: "Kept in the pool",
};
const WHILE_ALIVE = {
  Absent: "Not loaded",
  Loading: "Loading",
  Visible: "Drawn",
  Hidden: "Hidden, waiting for the cleanup",
  Retained: "Kept in the pool",
};

// A compound state: the parent says whether the layer exists.
export function state({ alive, used, tile }) {
  if (!used.has(LAYER)) return "Layer not added yet";
  const s = tile.get(TILE);
  return alive.has(LAYER)
    ? ["The layer exists", WHILE_ALIVE[s]]
    : ["After layer.delete()", WHILE_DELETED[s]];
}

// Arrow labels; null hides a step, which here is any step on another tile
// or layer (it leaves tile 1's chart state as it is).
export function step(action, from, to, { l, t }) {
  const mine = ["addLayer", "deleteLayer"].includes(action) ? l === LAYER : t === TILE;
  if (!mine) return null;
  switch (action) {
    case "addLayer":
      return "you add the layer";
    case "deleteLayer":
      return "you delete the layer";
    case "request":
      return "the tile comes into view";
    case "complete":
      return to.tile.get(TILE) === "Absent"
        ? "its data arrives [late, dropped]"
        : "its data arrives";
    case "traverseHides":
      return "the camera leaves it";
    case "reshow":
      return "the camera comes back";
    case "cleanup":
      return to.tile.get(TILE) === "Retained"
        ? "the cleanup runs [the pool has room]"
        : "the cleanup runs [the pool is full]";
    case "evict":
      return "memory runs short";
  }
  throw new Error(`unknown action ${action}`);
}

// Fill colors: drawn or not.
export function group({ tile }) {
  return tile.get(TILE) === "Visible" ? "drawn" : null;
}

// Reader words for the invariant, shown as a note on the states that break it.
export const invariants = {
  tileReleased: "a deleted layer still holds this tile",
};
