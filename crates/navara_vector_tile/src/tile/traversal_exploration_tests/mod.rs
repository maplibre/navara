//! State exploration of the vector tile traversal: random sequences of
//! outside events ([`steps::Action`]: camera moves, max SSE changes, fetch answers
//! and failures, frontend builds and render reports, layers added to the
//! source and deleted, passes) drive the real `supplement_source_tiles`,
//! `advance_supplements`, `update_tiles`, `transfer_mesh`, `clear_caches` and
//! `enforce_memory_budget` systems headlessly; only the source and the
//! frontend are mocked. Each case also
//! picks a [`explorer::Variant`] of the source: a clamp-to-ground (texturized) layer,
//! a `min_zoom` with a small descent budget, tiles that parse to no
//! features, tiles the source has no data for (some with data under only
//! one child), a tight memory budget.
//!
//! # What it checks
//!
//! After every pass ([`explorer::Explorer::check_traversal`]) and once the view settled
//! ([`explorer::Explorer::check_settled`]); each failure message starts with a
//! phrase naming the behaviour it breaks:
//!
//! - In every pass, no tile is drawn
//!   under a drawn ancestor, and an area in view that was drawn stays drawn
//!   by its tiles until the tiles replacing them are drawn (built and
//!   reported rendered), unless a finer tile there failed for good, or the
//!   selected tile there has no data at the source and no ancestor stands
//!   in; drawn tiles are replaced by a
//!   coarser one only when it meets the error (or, texturized, is selected
//!   outside the frustum). A texturized layer draws the area outside the
//!   frustum too, up to the horizon, and the tiles it keeps only there may
//!   be evicted over the memory budget.
//! - Once settled, whatever loaded in between, the drawn tiles are the
//!   selection of [`explorer::Explorer::select`], which knows only the
//!   camera, the config, the tiles that failed for good, the tiles the
//!   source has no data for and, for the exception below, which failed
//!   tiles have a tile standing in for them still built and in view
//!   (observed on the app, not computed by it), and they cover the view
//!   once (a tile with no features covers its area; an area the descent
//!   budget leaves out keeps the tiles drawn there when it was left out,
//!   but those hidden as they left the view, and has nothing else; an area
//!   under a selected tile without data that no ancestor stands in for has
//!   none); where a selected tile failed for
//!   good, the uppermost tile on each path under it that was loaded (built
//!   and reported rendered) when it became so is drawn while it stays
//!   selected, and nothing else under it is (one with no features covers
//!   its area too); such tiles in view give it data, so its parent is not
//!   drawn as the finest data there. A tile the source has no data for
//!   counts as having no data for the finest-data rule, but nothing drawn
//!   under it is kept for it. For a texturized layer, a terrain tile where
//!   nothing is drawn under such a tile drapes no scene of it or of a tile
//!   under it; a built tile above it may be draped there (the
//!   clamp-to-ground exception).
//!
//!   As with MapLibre's `_retainLoadedChildren`, loaded tiles under a
//!   selected tile that failed for good stand in for it and none of them is
//!   requested. It differs in four ways:
//!   - A 404 from the server is a failure here, so the tiles standing in, or
//!     the parent as the finest data, can cover its area. MapLibre loads a
//!     404 vector tile empty and draws nothing there, unless the source sets
//!     `sparse` for a tileset that leaves tiles out: it then shows the
//!     nearest ancestor's part in each missing tile, whatever the siblings
//!     hold. Here a tile the source knows it has no data for, such as one
//!     missing from a PMTiles archive, is not fetched, and an ancestor is
//!     drawn only as the finest data, where no child in view has data, since
//!     it would draw the area of the tiles with data a second time.
//!   - Which tiles stand in: the uppermost loaded tile on each path, hidden
//!     and pooled ones included, since they hold the same data as drawn
//!     ones. MapLibre takes only the loaded tiles in `_inViewTiles`; the
//!     vector traversal still takes only those it drew in the pass before
//!     ([`known_bugs::KnownBug::KeptHiddenNotRedrawn`]).
//!   - Which depth: each path at its own level, however deep, so every path
//!     with loaded data shows it. MapLibre keeps one zoom, the shallowest
//!     with loaded tiles within `maxOverzooming` levels.
//!   - The parent: drawn and fetched in the failed tile's stead only as the
//!     finest data, where no child in view has data (tiles standing in count
//!     as data); any other part of the failed tile that nothing stands in
//!     for stays empty, since the parent would draw the area of the tiles
//!     with data a second time. MapLibre looks for a loaded ancestor up to
//!     `maxUnderzooming` levels up wherever what it keeps does not cover the
//!     tile (`_areDescendentsComplete`), and may request the parent,
//!     whatever the siblings hold. The vector traversal still draws and
//!     fetches the parent over the tiles standing in where its other
//!     children in view have no data
//!     ([`known_bugs::KnownBug::ParentDrawnOverKept`]).
//!
//!   ref: https://github.com/maplibre/maplibre-gl-js/blob/34c36daf1fbf56a8c2237c87e909eb810679c756/src/tile/tile_manager.ts#L384-L453
//!   ref: https://github.com/maplibre/maplibre-gl-js/blob/34c36daf1fbf56a8c2237c87e909eb810679c756/src/tile/tile_manager.ts#L693-L743
//!   ref: https://github.com/maplibre/maplibre-gl-js/blob/34c36daf1fbf56a8c2237c87e909eb810679c756/src/source/vector_tile_source.ts#L21-L30
//!   ref: https://github.com/maplibre/maplibre-gl-js/blob/34c36daf1fbf56a8c2237c87e909eb810679c756/src/source/vector_tile_source.ts#L283-L302
//! - A settled view asks for no pass, so the view's `idle` event, which
//!   waits for no event and no job in flight, can follow it.
//! - For a texturized layer, a pass over a settled view changes no drape
//!   source, so the drape is not resolved again.
//! - Once settled over the memory budget, nothing pooled may be evicted and
//!   no tile is kept drawn only for an area outside the view (the first
//!   check lets those go over the budget). It is also checked every pass:
//!   once eviction is needed (over the budget, or above its target while the
//!   load gate is closed) and no evictable pooled tile is left, the tiles
//!   kept only for an area outside the view go in that pass, unless usage is
//!   down to the target.
//! - After every pass, each pool entry is a cached tile, and a rendered tile
//!   is either visited since it was last pooled
//!   (`TileCacheManager::active_handles`, the tiles `clear_caches` walks) or
//!   pooled, never both or neither; the features of a visited tile are awake
//!   and those of a pooled tile are `Dormant`, so the feature systems skip
//!   exactly the features of pooled tiles. Features built while their tile
//!   was pooled (a parse that lands late) stay awake until the tile is
//!   pooled again.
//! - After a camera move, the tiles the SSE rule selects are requested and
//!   drawn directly, and no ancestor is loaded to fill in while they load;
//!   drawn tiles may stay. So a tile starts being drawn only when it or a
//!   tile above it is selected (and did not fail for good), or when it is
//!   the uppermost loaded tile on its path under a selected tile that failed
//!   for good, and only selected tiles are fetched, never one the source has
//!   no data for; a texturized tile may also stand in for selected tiles
//!   under it.
//!
//! - Whatever layers were added and deleted, after every pass
//!   ([`explorer::Explorer::check_layers`]): a tile has at most one feature
//!   of each layer of the source and none of a deleted one; a layer it was
//!   built without is on its way, or its data failed to load; its features
//!   are all drawn or none; a pooled tile waits for no layer; and no
//!   feature, request or rendered tile is left without its tile. That adding
//!   a layer keeps the drawn tiles is the rule on drawn areas above. Once
//!   settled, no tile waits for a layer but those whose data failed.
//!
//! The tile errors and the culling come from the tile geometry
//! ([`explorer::Explorer::probe`]); the selection rule built on them is the
//! expectation's own.
//!
//! The tiles standing in for a failed tile are taken once, when it starts
//! standing in ([`explorer::Explorer::kept_under_failed`]), and only those
//! still built and in view are required once settled. This assumes that a
//! kept tile drawn in view is not unloaded while the failed tile stays
//! selected (no case found unloads one); if one were, the next loaded tile
//! below it would stand in by the rule, and the check would not ask for it.
//!
//! The exploration also fails when no case reaches one of the [`explorer::Reach`]
//! states, where the invariants would hold vacuously, or when fewer than
//! `MIN_CASES_PER_STATE` cases reach `kept_hidden`. Every run prints the
//! count per state (`--nocapture`); several other states are reached by only
//! a few cases at the PR seed and are held to one case only.
//!
//! The controls are tested to fail loudly: an unknown or empty name in
//! `NAVARA_UNMASK_KNOWN_BUGS` panics, each mask alone leaves every
//! reproduction of every other known bug failing but those that show its
//! symptom too (the masks come from the [`known_bugs::KnownBug`]
//! declaration), and each reach state below its minimum fails the run.
//!
//! # Running
//!
//! `cargo test -p navara_vector_tile traversal_exploration` runs 128 cases
//! from a fixed seed. A deep run picks a new seed and prints it on failure:
//!
//! ```sh
//! PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test -p navara_vector_tile traversal_exploration
//! ```
//!
//! A failing seed is saved under `proptest-regressions/` and replayed first;
//! commit it with the fix. The failure prints the shrunk actions after
//! `actions:`, with the tiles each indexed action resolved to.
//!
//! `NAVARA_UNMASK_KNOWN_BUGS=<Name>,…` (or `all`) stops masking the
//! [`known_bugs::KnownBug`]s named, e.g. to check a fix; spaces around a
//! name are ignored, and an unknown or empty name panics.
//!
//! # Faults seen caught
//!
//! | Fault | Caught by |
//! | --- | --- |
//! | Tiles under a failed selected tile are not drawn again once loaded (observation planted in `traverse_and_check`) | `regressions::it_should_draw_the_loaded_tiles_under_a_selected_tile_that_failed` |
//! | Tiles under a tile the descent budget leaves out not queued (the `Culled` return of `traverse_tile` without `queue_drawn_descendants`) | "hole in the drawn area"; `regressions::it_should_keep_the_drawn_tiles_under_a_tile_the_descent_budget_leaves_out` |
//! | Such a tile returns `Culled` instead of `DescendantsKept`, so its parent is taken as the finest data | "hole in the drawn area"; `regressions::it_should_keep_the_drawn_tiles_under_a_tile_the_descent_budget_leaves_out_beside_tiles_without_data` |
//! | Tiles kept under such a tile not hidden once outside the frustum (no frustum test for `Kept::InView`) | `regressions::it_should_hide_a_tile_kept_under_one_the_descent_budget_leaves_out_outside_the_view` |
//! | The kept tiles of such a tile required again after one left the view | `regressions::it_should_hide_a_tile_kept_under_one_the_descent_budget_leaves_out_once_it_leaves_the_view` ("settled off the selection") |
//! | `KeptHiddenNotRedrawn` unmasked | the settled check that kept tiles are drawn ("settled off the selection"), alone: with that check removed the unmasked run passes; also `regressions::it_should_drape_nothing_under_a_tile_without_data_once_its_kept_tiles_leave_the_view` and the bug's known-bug tests |
//! | `ParentDrawnOverKept` unmasked | "requested off the selection" |
//! | A texturized tile reads whether a tile under it is on screen only from the tiles still queued and its children drawn (no count of the tiles on screen it reached), so it draws itself over drawn tiles under it | "coarser tile drawn too early"; the five `regressions::it_should_keep_the_drawn_tiles_under_a_texturized_tile_*` |
//! | That count also takes the tiles queued but not on screen yet, so a texturized tile never stands in where only those are under it | `regressions::it_should_draw_a_texturized_tile_over_a_loading_child_where_nothing_under_it_is_drawn` |
//! | An empty built tile standing in for a failed tile is not counted as covering its area | `regressions::it_should_count_an_empty_tile_kept_under_a_failed_tile_as_shown` |
//! | The `ParentDrawnOverKept` mask widened to every pass with a failed selected tile | `it_should_mask_nothing_in_a_case_without_the_bugs_symptom` |
//! | `NAVARA_UNMASK_KNOWN_BUGS` split without trimming, unknown and empty names ignored | `it_should_reject_an_unknown_name_to_unmask`, `it_should_reject_an_empty_name_to_unmask`, `it_should_unmask_the_names_given_with_spaces_around_them` |
//! | The reach check skips a state | `it_should_fail_when_a_reach_state_falls_below_its_minimum` |
//! | The runner prints the reach counts without failing | `it_should_fail_an_exploration_whose_cases_reach_too_few_states` |
//!
//! Not caught at the PR seed: no `ZoomOutAndFailAway` (`kept_hidden` is
//! still reached, but the unmasked `KeptHiddenNotRedrawn` is no longer
//! found), and the drape exemption and `ever_kept_under_failed` widened from
//! the tiles standing in for a failed tile to every tile under one (a tile
//! under a failed one that does not stand in is rejected first by
//! "drawn off the selection").
//!
//! # Retiring a known bug
//!
//! Fix the bug, then in the same change move its test from [`known_bugs`]
//! to [`regressions`] without the `#[ignore]`, and remove its
//! [`known_bugs::KnownBug`] variant and every mask that reads it.

mod expectation;
mod exploration;
mod explorer;
mod known_bugs;
mod regressions;
mod steps;
