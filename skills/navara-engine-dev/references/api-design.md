# Public API design

The criteria for choosing the shape of a public API: the options and
recommendation a plan lists as an open decision (navara-verify stage 1), and
what a review checks before asking the user (navara-code-review, "Ask the
user"). The user still decides; these rules decide what to recommend.

## Core and extension points

- **A firm core, extended through plugins and descriptors.** As in Vite,
  Hono or Bevy, the core (view, sources, layers, traversal, render
  pipeline) is complete on its own, and features beyond it are `Plugin`s
  and custom mesh/effect/light descriptors (`MeshDesc`, `EffectDesc`,
  `LightDesc`). A feature that fits an extension point is built as one,
  not added to the core.
- **Official extensions use only the public API.** Navara's own plugins
  and descriptors (`@navaramap/three-default-plugin`, `three-plugins`,
  `three-default-descs`, `maplibre-style`) are built on the same `Plugin`,
  `ViewContext` and descriptor base classes a user's extension gets. When
  one needs something the public API lacks, add it as an extension point
  a user's extension could call the same way (stability Tier 1 while it
  may change), not an `@internal` shortcut. A feature only an official
  package can build is a missing extension point.

## API style by role

Each kind of API has one style; a new API takes the style of what it does.

- **Describing state is declarative.** Sources, layers, materials and
  descriptor options are plain config objects for the wanted state; the
  engine applies the difference on update or delete. A new setting is a
  key in that config, not a setter method.
- **Deriving a value per feature is a pure callback.** A feature
  evaluator receives the feature and the application's state and returns
  the values (next rule).
- **Doing or computing something now is imperative.** Camera moves,
  picking and spatial queries, terrain sampling and geodetic math are calls
  that act or return a result at once, so applications can compose the
  map-domain work they need.

## Shape of options and callbacks

- **Callbacks return every value every time; the engine makes repeats
  cheap.** An evaluator is a function of the feature and the application's
  state, never of what it returned before. The engine keeps the per-feature
  state and skips what did not change: an equal write marks nothing dirty,
  and an unchanged target leaves a running transition alone. An API that
  asks the caller to return only differences moves the engine's state into
  every application.
- **One general mechanism, not two overlapping ones.** When a new API
  covers what an existing or planned one does, keep the general one and
  drop the other while it has no users. A faster special path is added when
  a measured case needs it; until then the case and its measured cost stay
  an open question in the design doc.
- **Take semantics and names from prior art.** Look up how CSS, MapLibre,
  deck.gl, glTF or three.js define the same concept and follow it unless
  there is a stated reason not to (a CSS transition with a negative
  `delay` starts part-way through; a hidden element takes its new value at
  once). Reject a name the docs already use with another meaning, and a
  verb that reads as a different action.
- **Public names follow the user's concepts, not the storage layout.** Two
  values packed in one slot are still two keys in the API, each with its
  own options.
- **A default is the value the user already sees.** When an option starts
  from "the current value", that is the value drawn now (the layer's
  material), not a storage backfill.
- **Package roots export by name.** No `export *` from a module that also
  holds internals. `@internal` is for code used inside its own package; a
  helper another official package needs is public, as an extension point
  (above). Adding a public symbol is an open decision of the plan.
