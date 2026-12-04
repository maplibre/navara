//! The bugs the exploration masks so that it keeps looking for new ones,
//! each with a deterministic test that reproduces it.

use super::exploration::{Start, run_case};
use super::explorer::Reach;
use super::steps::Step::{self, *};

/// Declares [`KnownBug`] and derives [`KnownBug::ALL`] from it, so that no
/// variant is left out of the masks the controls test.
macro_rules! known_bugs {
    ($($(#[$doc:meta])* $bug:ident,)*) => {
        /// A bug the exploration found and still masks.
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
    /// A layer deleted before its tileset.json loads keeps the fetch.
    MetadataFetchLeak,
    /// A model landing in the frame of the delete re-adds the layer
    /// store entry.
    LayerStoreReAdd,
    /// A content enters the pool after its tree node was pruned (rule
    /// `pool-entry-stays-revivable`).
    PooledOutsideTree,
    /// A culled ADD child under a REPLACE parent is refetched forever
    /// and the parent stays drawn.
    AddChildRefetch,
    /// A failed child keeps its REPLACE parent drawn over the siblings,
    /// where `settled-selection-is-sse-rule` draws the parent as the finest
    /// data only when no child in view has data.
    FailedChildParent,
    /// A layer deleted under a memory budget parks its tiles in the
    /// retention pool.
    PoolOnDelete,
    /// A selected tile that failed drops the loaded tiles under it when a
    /// sibling of theirs failed too.
    KeptBesideFailedDropped,
    /// The root of a tileset or a nested one that failed drops, once
    /// selected, the loaded tiles under it.
    KeptUnderFailedRootDropped,
    /// A selected tile that failed, left the selection and is selected
    /// again is not stood in for by the loaded tiles under it.
    KeptNotRedrawnOnReselect,
    /// A selected tile that failed fetches again the tiles under it that
    /// were loaded before and are not any more.
    RefetchUnderFailed,
}

/// The set of masked [`KnownBug`]s.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KnownBugs(u16);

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
        let mut bugs = KnownBugs(0);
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

    /// Only `bug`.
    pub(super) fn only(bug: KnownBug) -> Self {
        KnownBugs(1 << bug as u8)
    }

    pub(super) fn masks(self, bug: KnownBug) -> bool {
        self.0 & (1 << bug as u8) != 0
    }
}

/// The case that reproduces `bug`: `(add_under_replace, budget, steps)`.
fn reproduction(bug: KnownBug) -> (bool, usize, &'static [Step]) {
    match bug {
        KnownBug::MetadataFetchLeak => (false, 0, &[AddLayer(0), DeleteLayer(0)]),
        // `transfer_mesh` runs in another chain than the delete and re-adds
        // the entry for a model that lands in the frame of the delete.
        KnownBug::LayerStoreReAdd => (
            false,
            0,
            &[
                AddLayer(0),
                Frame,
                Deliver(0),
                Frame,
                Frame,
                Deliver(1),
                Frame,
                DeleteLayer(0),
            ],
        ),
        // `mark_rendered_tiles` reads the pool before the frame's cleanup
        // fills it, so a content can enter the pool in the pass that prunes
        // its node.
        KnownBug::PooledOutsideTree => (false, 0, &[AddLayer(0), Load, SetBudget(1), Look(6)]),
        // A culled ADD child under a refined REPLACE tile loses `touched`
        // once it rendered, is destroyed, and is fetched again: the view
        // never settles.
        KnownBug::AddChildRefetch => (true, 0, &[Look(2), AddLayer(0)]),
        // A REPLACE tile hands over only once every child rendered, so a
        // child that failed for good keeps it drawn over the loaded
        // siblings.
        KnownBug::FailedChildParent => (false, 0, &[Look(2), Fail("c1a.glb"), AddLayer(0)]),
        // The delete hides the layer's contents and the cleanup pools them
        // like any hidden tile; with the tree gone only byte pressure evicts
        // them.
        KnownBug::PoolOnDelete => (false, 1, &[AddLayer(0), Load, DeleteLayer(0)]),
        // The close-up draws `c1b` alone; zoomed out, `c1` is selected and
        // failed, so `c1b` stays drawn under `settled-selection-is-sse-rule`'s
        // exception.
        KnownBug::KeptBesideFailedDropped => (
            false,
            0,
            &[
                Fail("c1.glb"),
                Fail("c1a.glb"),
                AddLayer(0),
                Look(2),
                Load,
                Look(1),
            ],
        ),
        // The root `r` fails; from the initial spot its children are drawn,
        // and zoomed out `r` is selected, so they stay drawn under
        // `settled-selection-is-sse-rule`'s exception. The same happens under
        // `n`, the root of the tileset nested in `c3` (`Fail("n.glb"),
        // Look(4), Load, Look(1)`), while a failed `c1` keeps its children.
        KnownBug::KeptUnderFailedRootDropped => {
            (false, 0, &[AddLayer(0), Fail("r.glb"), Load, Look(0)])
        }
        // `c2` fails and `c2a`, `c2b` drawn close up stand in for it at the
        // initial spot; zoomed out, `r` takes over and they are pooled; back
        // at the initial spot `c2` is selected again, and they are still
        // loaded but not drawn.
        KnownBug::KeptNotRedrawnOnReselect => (
            false,
            1,
            &[
                Fail("c2.glb"),
                AddLayer(0),
                Look(3),
                Load,
                Look(1),
                Load,
                Look(0),
                Load,
                Look(1),
            ],
        ),
        // `c2` fails at the close-up, where `c2a` and `c2b` are drawn; at the
        // initial spot they stand in for it; at `c1`'s close-up they are
        // dropped; back at the initial spot, `c2` is selected again and
        // fetches them.
        KnownBug::RefetchUnderFailed => (
            false,
            0,
            &[
                Fail("c2.glb"),
                AddLayer(0),
                Look(3),
                Load,
                Look(1),
                Look(2),
                Load,
                Look(1),
            ],
        ),
    }
}

fn reproduce(bug: KnownBug, masked: KnownBugs) -> Result<Reach, String> {
    let (add_under_replace, budget, steps) = reproduction(bug);
    run_case(add_under_replace, budget, masked, Start::Cold, steps)
}

#[test]
#[ignore = "bug: deleting a 3D Tiles layer before its tileset.json loads leaks the metadata fetch"]
fn it_should_release_the_metadata_fetch_of_a_layer_deleted_while_loading() {
    reproduce(KnownBug::MetadataFetchLeak, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a model that lands in the frame of a 3D Tiles layer delete re-adds its layer store entry"]
fn it_should_drop_the_layer_store_entry_of_a_layer_deleted_while_building() {
    reproduce(KnownBug::LayerStoreReAdd, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a 3D Tiles content can enter the retention pool after its tree node was pruned"]
fn it_should_keep_a_pooled_content_in_its_tree() {
    reproduce(KnownBug::PooledOutsideTree, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a culled ADD child under a REPLACE parent is refetched forever and the parent stays drawn"]
fn it_should_settle_with_a_culled_add_child_under_a_replace_parent() {
    reproduce(KnownBug::AddChildRefetch, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a failed child keeps its REPLACE parent drawn over the loaded siblings"]
fn it_should_not_draw_a_replace_parent_over_children_when_one_failed() {
    reproduce(KnownBug::FailedChildParent, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: deleting a 3D Tiles layer under a memory budget parks its tiles in the retention pool"]
fn it_should_release_the_tiles_of_a_layer_deleted_under_a_budget() {
    reproduce(KnownBug::PoolOnDelete, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a failed selected 3D Tiles tile drops the drawn tiles under it when one of their siblings failed"]
fn it_should_keep_the_drawn_tiles_under_a_failed_selected_tile() {
    reproduce(KnownBug::KeptBesideFailedDropped, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a 3D Tiles tile that failed for good and is selected again is not stood in for by the loaded tiles under it"]
fn it_should_draw_the_loaded_tiles_under_a_failed_tile_selected_again() {
    reproduce(KnownBug::KeptNotRedrawnOnReselect, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a failed 3D Tiles root tile drops the drawn tiles under it once selected"]
fn it_should_keep_the_drawn_tiles_under_a_failed_root() {
    reproduce(KnownBug::KeptUnderFailedRootDropped, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a failed selected 3D Tiles tile fetches again the tiles under it that were loaded before"]
fn it_should_fetch_nothing_under_a_failed_selected_tile() {
    reproduce(KnownBug::RefetchUnderFailed, KnownBugs::NONE).unwrap();
}

#[test]
#[should_panic = "is no known bug"]
fn it_should_reject_an_unknown_name_to_unmask() {
    KnownBugs::masked_unless("PoolOnDelete,PoolOnDelet");
}

#[test]
#[should_panic = "is no known bug"]
fn it_should_reject_an_empty_name_to_unmask() {
    KnownBugs::masked_unless("PoolOnDelete,,all");
}

#[test]
fn it_should_unmask_the_names_given_with_spaces_around_them() {
    let masked = KnownBugs::masked_unless(" PoolOnDelete , FailedChildParent");
    for bug in KnownBug::ALL {
        let unmasked = matches!(bug, KnownBug::PoolOnDelete | KnownBug::FailedChildParent);
        assert_eq!(masked.masks(*bug), !unmasked, "{bug:?}");
    }
    assert_eq!(KnownBugs::masked_unless(" all "), KnownBugs::NONE);
}

/// A mask hides only its own bug's symptom: alone, it leaves the
/// reproduction of every other known bug failing. Each reproduction fails
/// unmasked, or the bug is fixed and is retired.
#[test]
fn it_should_mask_nothing_in_a_case_without_the_bugs_symptom() {
    let mut hiding = vec![];
    for &bug in KnownBug::ALL {
        assert!(
            reproduce(bug, KnownBugs::NONE).is_err(),
            "the reproduction of {bug:?} passes: retire the bug"
        );
        for &mask in KnownBug::ALL {
            if mask != bug && reproduce(bug, KnownBugs::only(mask)).is_ok() {
                hiding.push((mask, bug));
            }
        }
    }
    assert!(
        hiding.is_empty(),
        "(mask, bug) pairs whose mask hides the other bug's reproduction: {hiding:?}"
    );
}
