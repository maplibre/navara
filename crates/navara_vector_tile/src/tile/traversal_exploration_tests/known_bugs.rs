//! The known bugs the exploration masks, each with an ignored test.

// test-floor: the case of the removed StartsUnderFailedTile is now
// regressions::it_should_draw_the_loaded_tiles_under_a_selected_tile_that_failed,
// since the rule keeps loaded tiles under a failed selected tile.
// test-floor: the case of the fixed BudgetDropsDrawnTiles is now
// regressions::it_should_keep_the_drawn_tiles_under_a_tile_the_descent_budget_leaves_out.

use super::exploration::run_variant;
use super::explorer::{Explorer, Reach, Variant};
use super::steps::Action;

/// Declares [`KnownBug`] and derives [`KnownBug::ALL`] from it, so that no
/// variant is left out of the masks the controls test.
macro_rules! known_bugs {
    ($($(#[$doc:meta])* $bug:ident,)*) => {
        /// A bug the exploration found and still masks, each with an
        /// `#[ignore]`d test below that reproduces it.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub(super) enum KnownBug {
            $($(#[$doc])* $bug,)*
        }

        impl KnownBug {
            pub(super) const ALL: &[KnownBug] = &[$(KnownBug::$bug,)*];
        }
    };
}

known_bugs! {
    /// A texturized tile falls back to drawing itself over drawn tiles under
    /// it while the selected tiles replacing them are not on screen yet.
    /// user: drawn-area-kept-until-replaced
    TexturizedFallbackOverDrawn,
    /// A tile under a selected tile the source has no data for, below a
    /// tile under `min_zoom` that failed for good, starts being drawn, or
    /// stays drawn when a tile the descent budget left out kept it there.
    /// user: settled-selection-is-sse-rule
    StartsUnderAbsentBelowFailed,
    /// A selected tile that failed for good is stood in for only by the
    /// tiles under it drawn in the pass before (`were_children_rendered`),
    /// not by hidden or pooled ones: not when it is selected again, when it
    /// fails while the tiles under it are hidden, or when they come back
    /// into view while it stays selected. Where tiles under such a hidden
    /// tile were drawn, they are drawn in its stead.
    /// user: settled-selection-is-sse-rule
    KeptHiddenNotRedrawn,
    /// A tile whose children in view have no data but the loaded tiles
    /// standing in for a failed one is drawn as the finest data instead of
    /// those tiles, and fetched: the traversal counts a failed child as
    /// having no data.
    /// user: settled-selection-is-sse-rule, and `requests-only-selected`
    ParentDrawnOverKept,
}

/// The set of masked [`KnownBug`]s.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KnownBugs(u8);

impl KnownBugs {
    pub(super) const NONE: KnownBugs = KnownBugs(0);

    /// Every known bug but those `NAVARA_UNMASK_KNOWN_BUGS` names.
    pub(super) fn masked_unless_env() -> Self {
        let unmasked = std::env::var("NAVARA_UNMASK_KNOWN_BUGS").unwrap_or_default();
        Self::masked_unless(&unmasked)
    }

    /// Every known bug but those `unmasked` names: [`KnownBug`] names or
    /// `all`, comma separated, spaces around them ignored. Panics on an
    /// unknown or empty name, which would otherwise leave every bug masked.
    pub(super) fn masked_unless(unmasked: &str) -> Self {
        let mut bugs = KnownBugs::NONE;
        for bug in KnownBug::ALL {
            bugs.0 |= 1 << *bug as u8;
        }
        if unmasked.trim().is_empty() {
            return bugs;
        }
        let mut all = false;
        for name in unmasked.split(',').map(str::trim) {
            if name == "all" {
                all = true;
                continue;
            }
            let Some(bug) = KnownBug::ALL.iter().find(|b| format!("{b:?}") == name) else {
                panic!(
                    "NAVARA_UNMASK_KNOWN_BUGS={unmasked:?}: {name:?} is no known bug; known: all, {:?}",
                    KnownBug::ALL
                );
            };
            bugs.0 &= !(1 << *bug as u8);
        }
        if all { KnownBugs::NONE } else { bugs }
    }

    /// Only the known bugs listed.
    pub(super) fn only(bugs: &[KnownBug]) -> Self {
        let mut masked = KnownBugs::NONE;
        for bug in bugs {
            masked.0 |= 1 << *bug as u8;
        }
        masked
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

/// A case that reproduces a known bug.
struct Case {
    max_zoom: usize,
    budget: bool,
    variant: Variant,
    actions: Vec<Action>,
}

impl Case {
    fn run(&self, masked: KnownBugs) -> Result<Reach, String> {
        run_variant(
            self.max_zoom,
            self.budget,
            self.variant,
            masked,
            &self.actions,
        )
    }
}

/// The cases that reproduce `bug`.
fn reproductions(bug: KnownBug) -> Vec<Case> {
    use Action::*;
    let case = |max_zoom, budget, variant, actions: &[Action]| Case {
        max_zoom,
        budget,
        variant,
        actions: actions.to_vec(),
    };
    match bug {
        KnownBug::TexturizedFallbackOverDrawn => vec![case(
            3,
            false,
            Variant {
                texturized: true,
                ..Variant::default()
            },
            &[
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
            ],
        )],
        KnownBug::StartsUnderAbsentBelowFailed => vec![
            case(
                3,
                true,
                Variant {
                    texturized: true,
                    min_zoom_budget: true,
                    absent_tiles: true,
                    ..Variant::default()
                },
                &[
                    Look {
                        lng: 2,
                        narrow: true,
                    },
                    FailUnderAbsentAndTurn(1),
                    SetMaxSse(5),
                ],
            ),
            // `(7, 4, 3)` stays drawn under `(1, 1, 1)`, which the descent
            // budget leaves out; the max SSE then selects `(3, 2, 2)` above
            // it, which the source has no data for, under `(1, 1, 1)`,
            // which failed for good.
            case(
                3,
                true,
                Variant {
                    texturized: true,
                    min_zoom_budget: true,
                    empty_tiles: true,
                    absent_tiles: true,
                    ..Variant::default()
                },
                &[
                    Look {
                        lng: 5,
                        narrow: true,
                    },
                    Turn(3),
                    FailUnderAbsentAndTurn(1),
                    SetMaxSse(154),
                ],
            ),
        ],
        KnownBug::KeptHiddenNotRedrawn => vec![
            // `(0, 2, 2)` fails for good with tiles drawn under it; the
            // camera turns so that `(0, 0, 1)` is selected over them, and
            // back, selecting `(0, 2, 2)` again: its tiles are still loaded
            // but not drawn.
            case(
                3,
                true,
                Variant {
                    texturized: true,
                    absent_tiles: true,
                    lone_children: true,
                    ..Variant::default()
                },
                &[
                    HoldAndGlance {
                        steps: 1,
                        deliver: true,
                    },
                    Look {
                        lng: 4,
                        narrow: false,
                    },
                    FailUnderAbsentAndTurn(4),
                ],
            ),
            // The tiles drawn are hidden by a glance behind the horizon;
            // zoomed out, `(2, 2, 2)` is selected and fails while they are
            // still built, and the camera turns so that a sibling of it has
            // data: they are not drawn again.
            case(
                4,
                false,
                Variant {
                    texturized: true,
                    tight_budget: true,
                    ..Variant::default()
                },
                &[
                    LoadSelectedAndGlance {
                        steps: 3,
                        deliver: false,
                    },
                    SetMaxSse(5),
                    Glance {
                        steps: 0,
                        deliver: false,
                    },
                    ZoomOutAndFail,
                    Turn(2),
                ],
            ),
            // The root fails; `(0, 0, 1)` is loaded but hidden while the
            // tiles under it are drawn. Once the root is selected, `(0, 0,
            // 1)` is the uppermost loaded tile on its paths, but the tiles
            // under it stay drawn instead.
            case(
                2,
                false,
                Variant::default(),
                &[
                    SetMaxSse(133),
                    ZoomOutAndFail,
                    LoadSelectedAndGlance {
                        steps: 2,
                        deliver: true,
                    },
                    Glance {
                        steps: 2,
                        deliver: false,
                    },
                    FailUnderAbsentAndTurn(1),
                    Look {
                        lng: 0,
                        narrow: false,
                    },
                ],
            ),
        ],
        // `(5, 5, 3)` fails, then `(2, 2, 2)` does, with `(5, 4, 3)` loaded
        // under it; zoomed out, `(2, 2, 2)` is selected and `(5, 4, 3)`
        // stands in for it, so `(1, 1, 1)`, whose other children in view
        // have no data, is not the finest data; the traversal draws and
        // fetches `(1, 1, 1)` instead.
        KnownBug::ParentDrawnOverKept => vec![case(
            3,
            false,
            Variant {
                tight_budget: true,
                lone_children: true,
                ..Variant::default()
            },
            &[
                Look {
                    lng: 0,
                    narrow: false,
                },
                ZoomOutAndFail,
                HoldAndGlance {
                    steps: 0,
                    deliver: false,
                },
                Turn(-1),
                ZoomOutAndFail,
                Look {
                    lng: 2,
                    narrow: true,
                },
                ZoomOut,
                LoadSelectedAndGlance {
                    steps: 1,
                    deliver: false,
                },
                ZoomOutAndFail,
            ],
        )],
    }
}

#[test]
#[ignore = "bug: a texturized tile falls back to drawing itself over drawn tiles under it while the selected tiles replacing them are not on screen yet"]
fn it_should_keep_the_drawn_tiles_under_a_texturized_tile_until_the_selected_ones_are_drawn() {
    reproductions(KnownBug::TexturizedFallbackOverDrawn)[0]
        .run(KnownBugs::NONE)
        .unwrap();
}

#[test]
#[ignore = "bug: a tile under a selected tile without data at the source, below a tile under min_zoom that failed for good, starts being drawn"]
fn it_should_start_no_tile_under_a_selected_tile_without_data_below_a_failed_tile() {
    let masked = KnownBugs::all_but(KnownBug::StartsUnderAbsentBelowFailed);
    reproductions(KnownBug::StartsUnderAbsentBelowFailed)[0]
        .run(masked)
        .unwrap();
}

#[test]
#[ignore = "bug: a tile kept drawn under one the min_zoom descent budget leaves out stays drawn under a selected tile without data at the source, below a tile under min_zoom that failed for good"]
fn it_should_hide_a_tile_kept_by_the_descent_budget_under_a_selected_tile_without_data_below_a_failed_tile()
 {
    let masked = KnownBugs::all_but(KnownBug::StartsUnderAbsentBelowFailed);
    reproductions(KnownBug::StartsUnderAbsentBelowFailed)[1]
        .run(masked)
        .unwrap();
}

#[test]
#[ignore = "bug: a vector tile that failed for good and is selected again is not stood in for by the loaded tiles under it"]
fn it_should_draw_the_loaded_tiles_under_a_failed_tile_selected_again() {
    reproductions(KnownBug::KeptHiddenNotRedrawn)[0]
        .run(KnownBugs::NONE)
        .unwrap();
}

/// The loaded tiles under a failed child are drawn, and their parent is
/// neither drawn as the finest data nor fetched: masked, the settled view
/// draws `(1, 1, 1)` over the kept `(5, 4, 3)`; unmasked, the pass that
/// selects `(2, 2, 2)` fetches `(1, 1, 1)`.
/// user: settled-selection-is-sse-rule, and `requests-only-selected`
#[test]
#[ignore = "bug: a vector tile is drawn as the finest data over the loaded tiles standing in for its failed child"]
fn it_should_draw_the_loaded_tiles_under_a_failed_child_instead_of_its_parent() {
    let case = &reproductions(KnownBug::ParentDrawnOverKept)[0];
    let masked = KnownBugs::only(&[KnownBug::ParentDrawnOverKept]);
    let mut explorer = Explorer::with_variant(case.max_zoom, case.budget, case.variant, masked);
    for action in &case.actions {
        explorer.apply(action).unwrap();
    }
    explorer.check_settled().unwrap();
    assert!(
        explorer.drawn.contains(&(5, 4, 3)) && !explorer.drawn.contains(&(1, 1, 1)),
        "settled-selection-is-sse-rule: settled on {:?}",
        explorer.drawn
    );
    case.run(KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a vector tile that fails for good while the tiles under it are hidden is not stood in for by them"]
fn it_should_draw_the_hidden_tiles_under_a_tile_that_fails_once_selected() {
    reproductions(KnownBug::KeptHiddenNotRedrawn)[1]
        .run(KnownBugs::NONE)
        .unwrap();
}

#[test]
#[ignore = "bug: a vector tile that failed for good keeps the drawn tiles under a hidden loaded tile instead of that tile"]
fn it_should_draw_the_uppermost_loaded_tile_under_a_failed_tile() {
    reproductions(KnownBug::KeptHiddenNotRedrawn)[2]
        .run(KnownBugs::NONE)
        .unwrap();
}

#[test]
#[should_panic = "is no known bug"]
fn it_should_reject_an_unknown_name_to_unmask() {
    KnownBugs::masked_unless("ParentDrawnOverKept,ParentDrawnOverKep");
}

#[test]
#[should_panic = "is no known bug"]
fn it_should_reject_an_empty_name_to_unmask() {
    KnownBugs::masked_unless("ParentDrawnOverKept,,all");
}

#[test]
fn it_should_unmask_the_names_given_with_spaces_around_them() {
    let masked = KnownBugs::masked_unless(" ParentDrawnOverKept , TexturizedFallbackOverDrawn");
    for bug in KnownBug::ALL {
        let unmasked = matches!(
            bug,
            KnownBug::ParentDrawnOverKept | KnownBug::TexturizedFallbackOverDrawn
        );
        assert_eq!(masked.masks(*bug), !unmasked, "{bug:?}");
    }
    assert_eq!(KnownBugs::masked_unless(" all "), KnownBugs::NONE);
}

/// Reproductions that also show another known bug's symptom, so that its
/// mask alone passes them: `(mask, bug, reproduction)`.
const SHARED_SYMPTOMS: [(KnownBug, KnownBug, usize); 1] = [
    // Without `(0, 2, 2)`'s kept tiles, `(0, 1, 1)`, which the source has no
    // data for, is the finest data: drawn as such, it draws nothing, as when
    // the kept tiles are not drawn once `(0, 2, 2)` is selected again.
    (
        KnownBug::ParentDrawnOverKept,
        KnownBug::KeptHiddenNotRedrawn,
        0,
    ),
];

/// A mask hides only its own bug's symptom: alone, it leaves every
/// reproduction of every other known bug failing, but those listed in
/// [`SHARED_SYMPTOMS`]. Each reproduction fails unmasked, or the bug is
/// fixed and is retired.
#[test]
fn it_should_mask_nothing_in_a_case_without_the_bugs_symptom() {
    let mut hiding = vec![];
    for &bug in KnownBug::ALL {
        for (i, case) in reproductions(bug).iter().enumerate() {
            assert!(
                case.run(KnownBugs::NONE).is_err(),
                "reproduction {i} of {bug:?} passes: retire it"
            );
            for &mask in KnownBug::ALL {
                if mask != bug && case.run(KnownBugs::only(&[mask])).is_ok() {
                    hiding.push((mask, bug, i));
                }
            }
        }
    }
    assert_eq!(
        hiding, SHARED_SYMPTOMS,
        "(mask, bug, reproduction) whose mask hides the other bug's reproduction"
    );
}
