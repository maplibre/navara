//! The bugs the exploration masks so that it keeps looking for new ones,
//! each with a deterministic test that reproduces it, and the bugs of
//! tilesets it does not explore (tiles without content), each with a test.

use super::expectation::INITIAL_SPOT;
use super::exploration::{Start, run_case};
use super::explorer::{Reach, drawn_at};
use super::scene::{Scene, TWO_CONTENTS};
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
    /// A content enters the pool after its tree node was pruned, so the
    /// traversal cannot draw it again without fetching it.
    PooledOutsideTree,
    /// A failed child keeps its REPLACE parent drawn over the siblings,
    /// where the settled selection draws the parent as the finest data only
    /// when no child in view has data.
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
    /// A REPLACE tile that failed and is selected, since its children in
    /// view have no data, fetches under it: it preloads the tiles under its
    /// culled children, and fetches again a nested tileset or subtree that
    /// failed once its request was released.
    PreloadUnderFailed,
    /// A tile with a content built without a model is never reported
    /// rendered, so once it meets its error it never takes over from the
    /// loaded tiles under it: they stay drawn, under an ADD tile and in
    /// place of a REPLACE one.
    UnrenderedNeverTakesOver,
    /// A child with a content built without a model, never reported
    /// rendered, keeps its REPLACE parent drawn over the siblings, as a
    /// failed child does ([`KnownBug::FailedChildParent`]).
    UnrenderedChildParent,
    /// A selected tile that failed drops the loaded tiles under it when a
    /// sibling of theirs has a content built without a model, as when one
    /// failed ([`KnownBug::KeptBesideFailedDropped`]).
    KeptBesideUnrenderedDropped,
    /// A selected tile that failed and refines past its error fetches
    /// again, each time it is selected again, the tiles under it that never
    /// loaded: a content of theirs failed or built no model.
    RefetchFailedUnderFailed,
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

/// The case that reproduces `bug`: `(scene, budget, steps)`.
fn reproduction(bug: KnownBug) -> (Scene, usize, &'static [Step]) {
    match bug {
        KnownBug::MetadataFetchLeak => (Scene::spheres(false), 0, &[AddLayer(0), DeleteLayer(0)]),
        // `transfer_mesh` runs in another chain than the delete and re-adds
        // the entry for a model that lands in the frame of the delete.
        KnownBug::LayerStoreReAdd => (
            Scene::spheres(false),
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
        KnownBug::PooledOutsideTree => (
            Scene::spheres(false),
            0,
            &[AddLayer(0), Load, SetBudget(1), Look(6)],
        ),
        // A REPLACE tile hands over only once every child rendered, so a
        // child that failed for good keeps it drawn over the loaded
        // siblings.
        KnownBug::FailedChildParent => (
            Scene::spheres(false),
            0,
            &[Look(2), Fail("c1a"), AddLayer(0)],
        ),
        // The delete hides the layer's contents and the cleanup pools them
        // like any hidden tile; with the tree gone only byte pressure evicts
        // them.
        KnownBug::PoolOnDelete => (
            Scene::spheres(false),
            1,
            &[AddLayer(0), Load, DeleteLayer(0)],
        ),
        // The close-up draws `c1b` alone; zoomed out, `c1` is selected and
        // failed, so `c1b`, still loaded, stays drawn in its stead.
        KnownBug::KeptBesideFailedDropped => (
            Scene::spheres(false),
            0,
            &[Fail("c1"), Fail("c1a"), AddLayer(0), Look(2), Load, Look(1)],
        ),
        // The root `r` fails; from the initial spot its children are drawn,
        // and zoomed out `r` is selected, so they stay drawn in its stead. The
        // same happens under `n`, the root of the tileset nested in `c3`
        // (`Fail("n"), Look(4), Load, Look(1)`), while a failed `c1` keeps
        // its children.
        KnownBug::KeptUnderFailedRootDropped => (
            Scene::spheres(false),
            0,
            &[AddLayer(0), Fail("r"), Load, Look(0)],
        ),
        // `c2` fails and `c2a`, `c2b` drawn close up stand in for it at the
        // initial spot; zoomed out, `r` takes over and they are pooled; back
        // at the initial spot `c2` is selected again, and they are still
        // loaded but not drawn.
        KnownBug::KeptNotRedrawnOnReselect => (
            Scene::spheres(false),
            1,
            &[
                Fail("c2"),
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
            Scene::spheres(false),
            0,
            &[
                Fail("c2"),
                AddLayer(0),
                Look(3),
                Load,
                Look(1),
                Look(2),
                Load,
                Look(1),
            ],
        ),
        // `r` and the root subtree of the implicit `c1` fail; at `c1`'s
        // close-up nothing in view has data, so the failed `r` is selected,
        // and it preloads its culled children: `c3`'s nested tileset, and
        // then `n` under it, once the second layer's close-up is drawn
        // under the tight budget.
        // The second content of the ADD root `r` builds no model; zoomed
        // in and out twice, `r`'s children stay drawn under it.
        KnownBug::UnrenderedNeverTakesOver => (
            Scene {
                b3dm: true,
                two_contents: TWO_CONTENTS,
                ..Scene::spheres(false)
            },
            0,
            &[
                AddLayer(0),
                NoModel("rx"),
                Look(1),
                Load,
                Look(0),
                Load,
                Look(1),
                Load,
                Look(0),
            ],
        ),
        // `c1` and both its children fail; at `c1`'s close-up `c1` is
        // selected for want of data, and back there after `c2`'s close-up
        // it fetches `c1b` again.
        KnownBug::RefetchFailedUnderFailed => (
            Scene::spheres(false),
            0,
            &[
                Fail("c1"),
                Fail("c1a"),
                Fail("c1b"),
                AddLayer(0),
                Look(2),
                Load,
                Look(3),
                Load,
                Look(2),
                Load,
            ],
        ),
        // The second content of `c1a` builds no model; at `c1`'s close-up
        // `c1` waits for `c1a` and stays drawn over `c1b`.
        KnownBug::UnrenderedChildParent => (
            Scene {
                b3dm: true,
                two_contents: TWO_CONTENTS,
                ..Scene::spheres(false)
            },
            0,
            &[NoModel("c1ax"), AddLayer(0), Look(2), Load],
        ),
        // The first content of `c1a` builds no model; `c1` fails, and
        // zoomed out from its close-up it is selected and drops `c1b`.
        KnownBug::KeptBesideUnrenderedDropped => (
            Scene {
                b3dm: true,
                two_contents: TWO_CONTENTS,
                ..Scene::spheres(false)
            },
            0,
            &[NoModel("c1a"), AddLayer(0), ZoomOutOverFailure(0)],
        ),
        KnownBug::PreloadUnderFailed => (
            Scene {
                implicit: true,
                ..Scene::spheres(true)
            },
            2,
            &[
                ZoomOutOverFailure(0),
                ZoomOutOverFailure(2),
                ToggleLayer(0),
                ZoomOutOverFailure(0),
                ZoomOutOverFailure(0),
            ],
        ),
    }
}

fn reproduce(bug: KnownBug, masked: KnownBugs) -> Result<Reach, String> {
    let (scene, budget, steps) = reproduction(bug);
    run_case(scene, budget, masked, Start::Cold, steps)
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

/// A culled ADD child under a refined REPLACE tile stays loaded while the
/// tile waits for it, as CesiumJS touches it, so the view settles instead
/// of fetching it again and drawing the tile back.
#[test]
fn it_should_settle_with_a_culled_add_child_under_a_replace_parent() {
    run_case(
        Scene::spheres(true),
        0,
        KnownBugs::NONE,
        Start::Cold,
        &[Look(2), AddLayer(0)],
    )
    .unwrap();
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
#[ignore = "bug: a failed REPLACE 3D Tiles tile selected for want of data in view fetches the tiles under its culled children"]
fn it_should_preload_nothing_under_a_failed_selected_tile() {
    // The case deletes a layer under the tight budget, which shows
    // `PoolOnDelete` first.
    reproduce(
        KnownBug::PreloadUnderFailed,
        KnownBugs::only(KnownBug::PoolOnDelete),
    )
    .unwrap();
}

#[test]
#[ignore = "bug: a 3D Tiles tile with a content built without a model never takes over from the tiles under it once it meets its error"]
fn it_should_draw_a_tile_with_a_content_without_a_model_alone_once_it_meets_its_error() {
    reproduce(KnownBug::UnrenderedNeverTakesOver, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a child with a 3D Tiles content built without a model keeps its REPLACE parent drawn over the loaded siblings"]
fn it_should_not_draw_a_replace_parent_over_children_when_one_built_no_model() {
    reproduce(KnownBug::UnrenderedChildParent, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a failed selected 3D Tiles tile drops the drawn tiles under it when a sibling of theirs has a content built without a model"]
fn it_should_keep_the_drawn_tiles_under_a_failed_selected_tile_beside_a_tile_without_a_model() {
    reproduce(KnownBug::KeptBesideUnrenderedDropped, KnownBugs::NONE).unwrap();
}

#[test]
#[ignore = "bug: a failed selected 3D Tiles tile fetches again the tiles under it that never loaded"]
fn it_should_not_fetch_again_a_failed_tile_under_a_failed_selected_tile() {
    reproduce(KnownBug::RefetchFailedUnderFailed, KnownBugs::NONE).unwrap();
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

/// An empty tile holds back no refinement: a REPLACE parent with a child
/// without content or children gives way to its other children, as when
/// that child is drawn. As in CesiumJS, where an empty tile always lets its
/// parent refine:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L247-L289>
#[test]
fn it_should_refine_a_replace_parent_past_an_empty_child() {
    let full = drawn_at(Scene::spheres(false), 2);
    assert!(full.contains("c1b") && !full.contains("c1"), "{full:?}");
    let with_empty = Scene {
        empty: &["c1b"],
        ..Scene::spheres(false)
    };
    let mut expected = full;
    expected.remove("c1b");
    assert_eq!(drawn_at(with_empty, 2), expected);
}

/// An empty tile refines by its screen-space error like any other tile:
/// where it meets it, the tiles under it are not drawn. As in CesiumJS,
/// where only tileset and implicit content refine whatever their error:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetTraversal.js#L56-L66>
#[test]
fn it_should_not_refine_an_empty_tile_that_meets_its_error() {
    let full = drawn_at(Scene::spheres(false), INITIAL_SPOT);
    assert!(full.contains("c1") && !full.contains("c1a"), "{full:?}");
    let with_empty = Scene {
        empty: &["c1"],
        ..Scene::spheres(false)
    };
    let mut expected = full;
    expected.remove("c1");
    assert_eq!(drawn_at(with_empty, INITIAL_SPOT), expected);
}
