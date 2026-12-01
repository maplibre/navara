//! The known bugs the exploration masks, each with an ignored test.

use super::exploration::{run, run_variant};
use super::explorer::Variant;
use super::steps::Action;

/// A bug the exploration found and still masks, each with an `#[ignore]`d
/// test below that reproduces it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KnownBug {
    /// `update_tiles` hands over to the root as soon as it loads, before its
    /// features are built (selected, or standing in for the selected tiles
    /// of a texturized layer): nothing is drawn until they are.
    RootTakesOverUnbuilt,
    /// A tile under a selected tile that failed for good starts being drawn.
    StartsUnderFailedTile,
    /// Once the `min_zoom` descent budget runs out, the tiles drawn under a
    /// tile it leaves out are dropped although they are in view.
    BudgetDropsDrawnTiles,
    /// A texturized tile falls back to drawing itself over drawn tiles under
    /// it while the selected tiles replacing them are not on screen yet.
    TexturizedFallbackOverDrawn,
    /// A tile under a selected tile the source has no data for, below a
    /// tile under `min_zoom` that failed for good, starts being drawn.
    StartsUnderAbsentBelowFailed,
}

impl KnownBug {
    pub(super) const ALL: [KnownBug; 5] = [
        KnownBug::RootTakesOverUnbuilt,
        KnownBug::StartsUnderFailedTile,
        KnownBug::BudgetDropsDrawnTiles,
        KnownBug::TexturizedFallbackOverDrawn,
        KnownBug::StartsUnderAbsentBelowFailed,
    ];
}

/// The set of masked [`KnownBug`]s.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KnownBugs(u8);

impl KnownBugs {
    pub(super) const NONE: KnownBugs = KnownBugs(0);

    /// Every known bug but those `NAVARA_UNMASK_KNOWN_BUGS` names (comma
    /// separated, or `all`).
    pub(super) fn masked_unless_env() -> Self {
        let unmasked = std::env::var("NAVARA_UNMASK_KNOWN_BUGS").unwrap_or_default();
        let mut bugs = KnownBugs::NONE;
        for bug in KnownBug::ALL {
            let name = format!("{bug:?}");
            if !unmasked.split(',').any(|n| n == "all" || n == name) {
                bugs.0 |= 1 << bug as u8;
            }
        }
        bugs
    }

    pub(super) fn all_masked() -> Self {
        KnownBugs(u8::MAX)
    }

    /// Every known bug but `bug`.
    pub(super) fn all_but(bug: KnownBug) -> Self {
        KnownBugs(!(1 << bug as u8))
    }

    pub(super) fn masks(self, bug: KnownBug) -> bool {
        self.0 & (1 << bug as u8) != 0
    }
}

#[test]
#[ignore = "bug: update_tiles hands over to the root before its features are built, leaving the view empty"]
fn it_should_keep_the_drawn_tiles_until_the_root_is_built() {
    use Action::*;
    run(
        2,
        false,
        KnownBugs::NONE,
        &[Load, Traverse, Traverse, SetMaxSse(4)],
    )
    .unwrap();
}

#[test]
#[ignore = "bug: a tile under a selected tile that failed for good starts being drawn"]
fn it_should_start_no_tile_under_a_selected_tile_that_failed() {
    use Action::*;
    let actions = [
        SetMaxSse(3),
        Traverse,
        Look {
            lng: 0,
            narrow: true,
        },
        Fail(108),
        Load,
        Look {
            lng: 3,
            narrow: true,
        },
        Load,
        Look {
            lng: 0,
            narrow: false,
        },
        Traverse,
    ];
    run(2, true, KnownBugs::NONE, &actions).unwrap();
}

#[test]
#[ignore = "bug: tiles drawn under a tile the min_zoom descent budget leaves out are dropped although they are in view"]
fn it_should_keep_the_drawn_tiles_under_a_tile_the_descent_budget_leaves_out() {
    use Action::*;
    let variant = Variant {
        min_zoom_budget: true,
        ..Variant::default()
    };
    let actions = [
        Load,
        SetMaxSse(3),
        Look {
            lng: 0,
            narrow: false,
        },
    ];
    run_variant(2, false, variant, KnownBugs::NONE, &actions).unwrap();
}

#[test]
#[ignore = "bug: a texturized tile falls back to drawing itself over drawn tiles under it while the selected tiles replacing them are not on screen yet"]
fn it_should_keep_the_drawn_tiles_under_a_texturized_tile_until_the_selected_ones_are_drawn() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        ..Variant::default()
    };
    let actions = [
        Look {
            lng: 6,
            narrow: false,
        },
        Load,
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        HoldAndGlance {
            steps: 0,
            deliver: false,
        },
        ZoomOutAndFail,
        Glance {
            steps: 0,
            deliver: false,
        },
    ];
    run_variant(3, false, variant, KnownBugs::NONE, &actions).unwrap();
}

#[test]
#[ignore = "bug: a tile under a selected tile without data at the source, below a tile under min_zoom that failed for good, starts being drawn"]
fn it_should_start_no_tile_under_a_selected_tile_without_data_below_a_failed_tile() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        min_zoom_budget: true,
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [
        Look {
            lng: 2,
            narrow: true,
        },
        FailUnderAbsentAndTurn(1),
        SetMaxSse(5),
    ];
    let masked = KnownBugs::all_but(KnownBug::StartsUnderAbsentBelowFailed);
    run_variant(3, true, variant, masked, &actions).unwrap();
}
