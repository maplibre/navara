//! State exploration of the vector tile traversal: random sequences of
//! outside events ([`steps::Action`]: camera moves, max SSE changes, fetch answers
//! and failures, frontend builds and render reports, passes) drive the real
//! `update_tiles`, `clear_caches` and `enforce_memory_budget` systems
//! headlessly; only the source and the frontend are mocked. Each case also
//! picks a [`explorer::Variant`] of the source: a clamp-to-ground (texturized) layer,
//! a `min_zoom` with a small descent budget, tiles that parse to no
//! features, tiles the source has no data for (some with data under only
//! one child), a tight memory budget.
//!
//! # What it checks
//!
//! After every pass ([`explorer::Explorer::check_traversal`]) and once the view settled
//! ([`explorer::Explorer::check_settled`]); each failure message starts with the rule
//! it breaks:
//!
//! - `drawn-area-kept-until-replaced` (user-spec): no tile is drawn under a
//!   drawn ancestor; an area in view that was drawn stays drawn unless a
//!   finer tile there failed for good, or the selected tile there has no data
//!   at the source and no ancestor stands in; drawn tiles are replaced by a coarser
//!   one only when it meets the error (or, texturized, is selected outside
//!   the frustum). A texturized layer draws the area outside the frustum
//!   too, up to the horizon.
//! - `settled-no-hole-no-double` and `settled-selection-is-sse-rule`
//!   (user-spec): once settled, the drawn tiles are the selection of
//!   [`explorer::Explorer::select`], which knows only the camera, the config, the
//!   tiles that failed for good and the tiles the source has no data for,
//!   and they cover the view once (a tile with no features covers its area;
//!   an area the descent budget leaves out, or where neither the selected
//!   tile nor an ancestor has data, has none); where a selected tile failed
//!   for good, the tiles already drawn under it stay drawn until a selected
//!   tile above them is drawn. A tile the source has no data for counts as
//!   having no data for the finest-data rule, but nothing drawn under it is
//!   kept for it. For a texturized layer, a terrain tile where nothing is
//!   drawn under such a tile drapes no scene of it or of a tile under it;
//!   a built tile above it may be draped there (the rule's clamp-to-ground
//!   exception).
//! - `idle-means-settled` (user-spec): a settled view asks for no pass.
//! - `settled-drape-sources-stable` (user-spec): for a texturized layer, a
//!   pass over a settled view changes no drape source, so the drape is not
//!   resolved again.
//! - `within-budget-or-nothing-evictable` (user-spec): once settled over the
//!   memory budget, nothing pooled may be evicted and no tile is kept drawn
//!   only for an area outside the view (`drawn-area-kept-until-replaced`
//!   lets those go over the budget). It is also checked every pass: once
//!   eviction is needed (over the budget, or above its target while the load
//!   gate is closed) and no evictable pooled tile is left, the tiles kept
//!   only for an area outside the view go in that pass, unless usage is down
//!   to the target.
//! - `draws-only-selected` and `requests-only-selected` (proposed): a tile
//!   starts being drawn only when it or a tile above it is selected (and did
//!   not fail for good), and only selected tiles are fetched, never one the
//!   source has no data for; a texturized tile may also stand in for
//!   selected tiles under it.
//!
//! The tile errors and the culling come from the tile geometry
//! ([`explorer::Explorer::probe`]); the selection rule built on them is the
//! expectation's own.
//!
//! The exploration also fails when no case reaches one of the [`explorer::Reach`]
//! states, where the invariants would hold vacuously.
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
//! [`known_bugs::KnownBug`]s named, e.g. to check a fix.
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
