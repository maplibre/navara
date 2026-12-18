//! Model-based test of the vector tile hand-over: random action sequences
//! run on the model in `expectation.rs` and on the real `update_tiles` and
//! `clear_caches` systems, comparing after every step the tiles drawn
//! (features active and reported rendered) with the model's `drawn`.
//!
//! In every pass, an area drawn before stays drawn, and a tile takes over
//! drawing from its ancestor only once its features are constructed and
//! reported rendered. The model states this as its rule
//! `drawnAreaKeptUntilReplaced`, checked after every step of every case, so
//! a replay that matches the model's `drawn` keeps it too.
//!
//! The model's selection is a level cut. The scene realizes it with one fixed
//! camera that sees the root, `(1, 0, 1)`, `(2, 1, 2)` and `(3, 1, 2)` and
//! nothing else, and a max SSE per level, between the errors of that level
//! and the coarser one. Assumptions the model shares: requests never fail or
//! get cancelled, the source has data for every tile, and nothing is evicted
//! (the budget is never exceeded).
//!
//! A deep run takes another seed and more cases:
//!
//! ```sh
//! PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=3000 cargo test -p navara_vector_tile handover_model_tests
//! ```
//!
//! `NAVARA_EXPLORATION_TRACE=<file.jsonl>` writes every step of the model's
//! own cases (`the_model_keeps_its_rule_on_any_action_sequence`) for
//! navara-change-explainer's `statechart.mjs`.
//!
//! Faults planted by hand in `traverse.rs`, each caught by the replays of
//! both instances: a tile counted built without its report; the children
//! hidden as soon as the parent is selected; the children never drawn alone
//! while one is missing; the missing children always treated as empty. Two
//! more change nothing the model sees: a tile drawn last frame not kept
//! renderable (`is_renderable = is_tile_ready`), and the children marked
//! rendered before they are prepared.

// test-floor: the replays and the observation check are in replay.rs; the other removed cases checked the committed Quint trace files, which no longer exist
// test-floor: trace.rs read and checked the committed Quint trace files, which no longer exist
mod expectation;
mod replay;
mod scene;

use std::collections::BTreeSet;

use scene::{TILES, Tiles, level_max_sse, model_id};

#[test]
fn the_view_holds_the_model_tiles_and_each_level_selects_its_cut() {
    for (level, max_sse) in level_max_sse().iter().enumerate() {
        let mut tiles = Tiles::new();
        tiles.set_level(level);
        for _ in 0..4 {
            tiles.pass().unwrap();
            tiles.settle_frontend();
        }
        tiles.pass().unwrap();
        let expected: BTreeSet<i64> = TILES
            .into_iter()
            .filter(|c| c.2 == level)
            .map(model_id)
            .collect();
        assert_eq!(
            tiles.drawn().unwrap(),
            expected,
            "level {level} (max SSE {max_sse})"
        );
    }
}

/// The oracle counts a tile whose entity left the cache but whose features
/// are still active and reported.
#[test]
fn the_drawn_tiles_include_a_tile_no_longer_cached() {
    let mut tiles = Tiles::new();
    tiles.set_level(2);
    for _ in 0..4 {
        tiles.pass().unwrap();
        tiles.settle_frontend();
    }
    tiles.pass().unwrap();
    assert_eq!(tiles.drawn().unwrap(), BTreeSet::from([2, 3]));
    tiles.forget_rendered_tile(TILES[2]);
    assert_eq!(tiles.drawn().unwrap(), BTreeSet::from([2, 3]));
}
