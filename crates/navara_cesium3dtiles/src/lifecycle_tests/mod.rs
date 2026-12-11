//! State exploration of the 3D Tiles layer lifecycle: random sequences of
//! outside events ([`steps::Step`]: layer add and delete, fetch answers and
//! failures, camera moves, budget changes, frontend render reports) drive the
//! real plugins headlessly ([`explorer::Explorer`]); only the server and the
//! frontend are mocked.
//!
//! # What it checks
//!
//! After every frame, and again once the view settled, it checks the
//! following; each failure message starts with a phrase naming the
//! behaviour it breaks:
//!
//! - `layer.delete()` releases everything the layer holds: a deleted layer
//!   holds no tile, model, fetch, pool entry, nested tileset, layer store
//!   entry or buffer.
//! - Once settled, every visible area is drawn by one level: no drawn tile
//!   under a drawn REPLACE ancestor. Frames before it settles may break it.
//! - After every frame, no model stays active over a hidden content for more
//!   than one frame.
//! - The settled drawn tiles equal the selection of [`expectation`], which
//!   knows only the tileset, the camera spot, the tiles whose request failed
//!   for good and the tiles loaded (their model reported rendered) under a
//!   selected tile when it became failed, which stand in for it (observed on
//!   the app, not computed by it). Not compared under memory pressure, which
//!   coarsens the selection: at the end, or, where a selected tile failed,
//!   at any time in the case. After every frame, no layer fetches a tile
//!   under one of its selected tiles that failed for good, as the
//!   expectation had them after the last step (a failure inside a
//!   multi-frame step counts from the next step on).
//! - A settled view fetches nothing.
//! - A view settled over the memory budget has nothing evictable left in
//!   the retention pool. Whether a tile is kept only for an area outside
//!   the view is not checked here.
//! - After every frame, the ledger's GPU and reserved totals equal the sums
//!   of the `TileCost` and `ReservedCost` components that exist, whatever
//!   their tile's state (drawn, hidden, pooled or awaiting its despawn).
//!   Which entities may still carry a cost is not part of the check.
//! - After every frame, every content of a live layer is linked from that
//!   layer's tree (nested tilesets included) exactly once, a pooled one at
//!   most once (that it stays linked is the next check), and every pool
//!   entry is an existing content, hidden and untouched by the frame's
//!   traversal.
//! - After every frame, a pooled content of a live layer is linked from that
//!   layer's tree, the link the traversal needs to draw it again without
//!   fetching it. Masked only for a content already outside it in its first
//!   frame in the pool ([`known_bugs::KnownBug::PooledOutsideTree`]).
//!
//! Not checked: that a drawn area stays drawn until the tiles replacing it
//! are drawn, and that a tile takes over from its ancestor only once its
//! features are constructed and reported rendered. Both are rules on what
//! each frame draws, and the per-frame checks here cover resources only:
//! the expectation models the settled selection, not which tiles may draw
//! while REPLACE and ADD tiles and nested tilesets hand over.
//!
//! The mock frontend answers every fetch it was asked for until an abort
//! (`data_requester_removed`) reaches it, also after the engine dropped the
//! requester: that is as late as the real one answers. It never answers
//! after the abort or twice, because the real one cannot: handlers skip
//! their writes once the abort signal is set
//! (`web/navara_three/src/event/dataRequester.ts`), and `JobDispatcher`
//! starts one job per requested entity, settles it once, and reports no
//! failure after a removal (`web/navara_core/src/event/JobDispatcher.test.ts`).
//!
//! A case explores one variant of the test tileset ([`scene::Scene`]): the
//! ADD tile at the root or under a REPLACE one, and every bounding volume a
//! sphere or a box ([`scene::Volume`]), the box turned off the east and
//! north axes so that the OBB distance and frustum paths decide the
//! selection.
//! A second exploration runs the same with one tile without content
//! (`it_should_keep_the_lifecycle_invariants_with_a_tile_without_content`),
//! and a third with `c1` the root of a sparse implicit quadtree whose
//! subtrees the mock server writes from the scene
//! (`it_should_keep_the_lifecycle_invariants_on_an_implicit_tileset`), so
//! that the first keeps the cases of its seed.
//!
//! A case starts cold or after earlier activity ([`exploration::Start`]).
//! Known bugs are masked by their exact symptom ([`known_bugs::KnownBug`]),
//! so the settled selection is compared in every other case; half the
//! cases fail no path, so that a known bug of failures cannot hide another.
//!
//! The exploration also fails when fewer than
//! [`exploration::MIN_CASES_PER_STATE`] of its cases reach one of the
//! [`explorer::Reach`] states, where the invariants would hold vacuously or
//! only for some seeds. Every run prints the count per state.
//!
//! The controls are tested to fail loudly: an unknown or empty name in
//! `NAVARA_UNMASK_KNOWN_BUGS` panics, each mask alone leaves the
//! reproduction of every other known bug failing (the masks come from the
//! [`known_bugs::KnownBug`] declaration), and each reach state below its
//! minimum fails the run.
//!
//! # Running
//!
//! `cargo test -p navara_cesium3dtiles lifecycle_tests` runs 128 cases from a
//! fixed seed. A deep run picks a new seed and prints it on failure:
//!
//! ```sh
//! PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test -p navara_cesium3dtiles lifecycle_tests
//! ```
//!
//! A failing seed is saved under `proptest-regressions/` and replayed first
//! by later runs; commit it with the fix. The failure prints the shrunk step
//! sequence after `steps:`.
//!
//! `NAVARA_UNMASK_KNOWN_BUGS=<Name>,…` (or `all`) stops masking the
//! [`known_bugs::KnownBug`]s named, e.g. to check a fix; spaces around a
//! name are ignored, and an unknown or empty name panics.
//!
//! `NAVARA_EXPLORATION_TRACE=<file.jsonl>` writes every step of every case
//! of the exploration (not of the deterministic tests) with an
//! [`explorer::Explorer::snapshot`] before and after, the input of
//! `skills/navara-change-explainer/scripts/statechart.mjs`.
//!
//! # Extending
//!
//! Steps, checks and the expectation name tiles; only [`scene`] knows the
//! URLs the tileset is served at ([`scene::Spec::url_of`],
//! [`scene::Spec::tile_at`], [`scene::Spec::tile_of_content`],
//! [`scene::Spec::payload`]). Serving the same
//! tree another way (implicit tiling: subtree files and template URIs)
//! changes those, and the expectation stays as it is.
//!
//! A new outside event is a [`steps::Step`] variant with a weight in
//! [`steps::generate_step`] and an arm in [`steps::apply_step`]; when it
//! changes what a settled view draws, also update [`expectation::Outside`].
//! A new invariant is a check in [`explorer::Explorer::frame`] or
//! [`explorer::Explorer::settle_and_check`] whose message starts with a
//! phrase naming the behaviour it breaks; add a [`explorer::Reach`] state
//! when it guards a state the cases might never reach.
//!
//! # Faults seen caught
//!
//! Each planted by hand on the harness, or on the engine where the row says
//! so, and run at the PR seed; "probe" means the reach check failed,
//! "unmask" a `NAVARA_UNMASK_KNOWN_BUGS` run. Adding box volumes changed
//! every case the PR seed draws; since then the unmask row and the
//! engine rows on `Obb` and `box` were run again, the other rows and the
//! list below them were seen on the cases before. The unmask row was run
//! again after tiles without content stopped refining by themselves.
//!
//! | Fault | Caught by |
//! | --- | --- |
//! | The expectation treats a failed selected tile as drawn | "settled off the selection" |
//! | Same, with every case that has a failure skipped (a mask by case instead of by symptom) | probe `compared_with_failure` |
//! | The expectation ignores the kept tiles | "settled off the selection" |
//! | Kept tiles are never released when their tile stops being selected | "settled off the selection" |
//! | Failures are not passed to the expectation | "settled off the selection" |
//! | The mock frontend answers fetches after their abort | "held after delete" (buffers) |
//! | No pressure skip | `it_should_not_compare_a_failed_selection_after_memory_pressure` |
//! | No warm starts / no `ZoomOutOverFailure` / a probe not recorded | probe of that state |
//! | The expectation counts a content whose model is not reported rendered as loaded | `it_should_keep_no_tile_whose_model_is_not_rendered_under_a_failed_selected_tile` |
//! | Every case may fail paths | unmask `AddChildRefetch` |
//! | Each known bug | unmask of that bug |
//! | The mock never answers `c2.glb` (hidden by a mask on every ADD child) | "not idle once settled" |
//! | The `MetadataFetchLeak` mask off for layers deleted before their tileset.json loaded | "held after delete" |
//! | The `LayerStoreReAdd` mask off for a model landing in the delete frame | "held after delete" |
//! | The fetch check keeps a layer's selected failed tiles once none is selected | "fetched under a failed tile" |
//! | A layer without a tree skipped whenever any tileset.json failed (a mask by case) | `explorer::it_should_skip_only_the_layer_whose_own_tileset_json_failed` |
//! | The `KeptNotRedrawnOnReselect` mask widened to every kept tile | `it_should_mask_nothing_in_a_case_without_the_bugs_symptom` |
//! | `NAVARA_UNMASK_KNOWN_BUGS` split without trimming, unknown and empty names ignored | `it_should_reject_an_unknown_name_to_unmask`, `it_should_reject_an_empty_name_to_unmask`, `it_should_unmask_the_names_given_with_spaces_around_them` |
//! | The reach check skips a state | `it_should_fail_when_a_reach_state_falls_below_its_minimum` |
//! | The runner prints the reach counts without failing | `it_should_fail_an_exploration_whose_cases_reach_too_few_states` |
//! | Engine: the eviction subtracts the evicted cost from `gpu_bytes_est` itself instead of crediting `pending_evicted_gpu_bytes` | "ledger off the costs: the ledger counts … gpu / … reserved bytes, the entities …" |
//! | Engine: the traversal spawns a content without linking it from its slot (`rendered_tile_id`) | "content not linked once: the content … is in no tree of its layer" |
//! | Engine: the pool purge keeps the entries the traversal revived | "content not linked once: the pool holds the visible or touched …" |
//! | Engine: the traversal prunes a subtree that holds only pooled contents | "pooled content not revivable: the pool holds …, which is in no tree of its layer" |
//! | Engine: `Obb::distance_to_point` skips the up axis | "settled off the selection" |
//! | Engine: `Obb::is_on_or_forward_plane` drops the third axis, or the first | "settled off the selection" |
//! | Engine: a `box` volume reads its y axis from the z fields, or swaps the center's y and z | "settled off the selection" |
//! | Engine: a tile without content refines whatever its error (the traversal before it selected by its error) | "settled off the selection", in the exploration with a tile without content |
//! | Engine: an implicit box takes its x from the y coordinate and its y from the x | "settled off the selection", in the implicit exploration |
//! | Engine: the bottom of a subtree is one level too deep | "settled off the selection", in the implicit exploration |
//! | Engine: a deleted layer keeps its subtrees | "held after delete", in the implicit exploration |
//!
//! Not caught at the PR seed: the mock frontend skipping fetches the engine
//! dropped (the engine aborts every drop in the frame it makes it), the
//! reach check failing only at zero (every state is above the minimum),
//! no `ReselectOverFailure` (`settled_kept_on_reselect` is still reached,
//! but the unmasked `KeptNotRedrawnOnReselect` is no longer found),
//! a refining ADD tile counted as a selected failed tile (it changes only
//! how far the masks reach), the three masks above widened back to every
//! case (equivalent at the PR seed, and no other known bug's reproduction
//! has their symptom), every pooled content counted as
//! evictable (no case settles over the budget with a young pool entry), and
//! an expectation that takes a box's reach toward a frustum plane to be the
//! sphere's radius (no camera spot puts a box between the two), and
//! implicit tiles that keep the root's geometric error (every camera spot
//! draws the same tiles either way; the unit test
//! `it_should_derive_a_tile_from_the_implicit_root` catches it).
//!
//! # Retiring a known bug
//!
//! Fix the bug, then in the same change remove its `#[ignore]` in
//! [`known_bugs`], its [`known_bugs::KnownBug`] variant and every mask that
//! reads it.

mod expectation;
mod exploration;
mod explorer;
mod known_bugs;
mod scene;
mod steps;
