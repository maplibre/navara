// View of the 3D Tiles lifecycle exploration
// (crates/navara_cesium3dtiles/src/lifecycle_tests): the layer in slot 0 as
// the app author sees it. Each state is an `Explorer::snapshot()`. From the
// repository root, with <dir> an absolute path to an existing directory
// (cargo runs the test in the crate's directory):
//
//   NAVARA_EXPLORATION_TRACE=<dir>/steps.jsonl \
//     cargo test -p navara_cesium3dtiles lifecycle_tests
//   node skills/navara-change-explainer/scripts/statechart.mjs \
//     <dir>/steps.jsonl \
//     --view=skills/navara-change-explainer/references/views/exploration-layer.mjs \
//     --out=<dir>
//
// test: none, it runs only inside statechart.mjs, which exits 2 on a state
// it cannot draw and checks the chart's rules; check it with the commands
// above.

const SLOT = 0;

export function state({ slots }) {
  const slot = slots[SLOT];
  switch (slot.layer) {
    case "none":
      return "No layer";
    case "live":
      if (!slot.tree) return ["The layer exists", "Loading its tileset"];
      return ["The layer exists", slot.drawn > 0 ? "Drawing tiles" : "No tile drawn"];
    case "deleted":
      if (!slot.holds) return ["After layer.delete()", "Released"];
      return [
        "After layer.delete()",
        slot.cleanup_ran ? "Still holding after its cleanup" : "Releasing",
      ];
  }
  throw new Error(`unknown slot ${JSON.stringify(slot)}`);
}

// Steps that leave slot 0's chart state as it is draw no arrow.
export function step(action, from, to, { args }) {
  if (JSON.stringify(state(from)) === JSON.stringify(state(to))) return null;
  switch (action) {
    case "AddLayer":
      return args === String(SLOT) ? "you add a layer" : null;
    case "DeleteLayer":
      return args === String(SLOT) ? "you delete the layer" : null;
    case "Frame":
    case "Idle":
    case "Load":
    case "Settle":
      return "frames pass";
    // The macros add a layer when neither slot has one, then let frames
    // pass; slot 0 shows the add only when it ends up live from not live.
    case "ZoomOutOverFailure":
    case "ReselectOverFailure":
      return from.slots[SLOT].layer !== "live" && to.slots[SLOT].layer === "live"
        ? "you add a layer"
        : "frames pass";
  }
  // Any other step that changes the chart state is a hidden step the rule
  // checks report.
  return null;
}

export function group({ slots }) {
  const slot = slots[SLOT];
  if (slot.layer === "live" && slot.drawn > 0) return "drawn";
  if (slot.layer === "deleted" && slot.holds && slot.cleanup_ran) return "leak";
  return null;
}

// Mermaid styles per group; groups not listed take the tool's palette.
export const groupStyles = {
  leak: "fill:#fef3c7,stroke:#d97706,stroke-width:2px,color:#78350f",
};
