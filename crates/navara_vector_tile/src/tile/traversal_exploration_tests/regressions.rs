//! Counterexamples the exploration found, as deterministic tests.

use crate::tile::system::keep_drawn_descendants_tests::{
    Coords, look_with_fov, traversal_config, traverse,
};

use super::expectation::{ROOT, ancestors_and_self};
use super::exploration::{run, run_variant};
use super::explorer::{Explorer, Variant};
use super::known_bugs::{KnownBug, KnownBugs};
use super::steps::Action;
use crate::layer::tile_cache_manager::TileCacheManager;
use navara_tile_component::MinZoomDescentBudget;

/// The pass that first draws the tiles is followed by a zoom-out that
/// selects their unloaded parent.
#[test]
fn it_should_keep_the_drawn_tiles_on_a_zoom_out_right_after_they_are_drawn() {
    run(
        2,
        false,
        KnownBugs::NONE,
        &[Action::Load, Action::SetMaxSse(3)],
    )
    .unwrap();
}

/// With a memory budget, a zoom-out right after the tiles are first drawn
/// selects their parent, which is already loaded and built.
#[test]
fn it_should_hide_the_children_when_the_parent_takes_over_right_after_they_are_drawn() {
    use Action::*;
    let actions = [
        Traverse,
        Deliver(0),
        Look {
            lng: 7,
            narrow: false,
        },
        Deliver(0),
        Traverse,
        Construct(32),
        Deliver(152),
        Deliver(235),
        Report(0),
        Traverse,
        Traverse,
        SetMaxSse(3),
    ];
    run(2, true, KnownBugs::NONE, &actions).unwrap();
}

/// The tiles drawn last are kept drawn for a pass after they leave the view;
/// the view comes back with a zoom-out to their unloaded parent.
#[test]
fn it_should_keep_the_tiles_drawn_out_of_view_on_a_zoom_out_back_to_them() {
    use Action::*;
    let actions = [
        Traverse,
        Fail(108),
        Look {
            lng: 3,
            narrow: false,
        },
        Load,
        Look {
            lng: 0,
            narrow: false,
        },
        Traverse,
        Look {
            lng: 3,
            narrow: false,
        },
        SetMaxSse(2),
    ];
    run(2, true, KnownBugs::NONE, &actions).unwrap();
}

/// The tiles drawn under a tile stay drawn when a zoom-out selects it and it
/// has failed for good.
#[test]
fn it_should_keep_the_drawn_tiles_under_a_selected_tile_that_failed() {
    use Action::*;
    let actions = [
        SetMaxSse(3),
        Traverse,
        Look {
            lng: 0,
            narrow: false,
        },
        Fail(108),
        Look {
            lng: 3,
            narrow: true,
        },
        Load,
        Traverse,
        SetMaxSse(4),
    ];
    run(2, true, KnownBugs::NONE, &actions).unwrap();
}

/// Texturized (clamp-to-ground) tiles outside the frustum are drawn without
/// descending: one that takes over while finer tiles under it are drawn
/// hides them. Built z3 tiles are hidden under drawn z4 tiles, then the
/// camera narrows onto a sweep of longitudes.
#[test]
fn it_should_hide_the_drawn_tiles_under_a_texturized_tile_outside_the_frustum() {
    let mut explorer = Explorer::new(4, true, KnownBugs::NONE);
    let config = traversal_config(&mut explorer.app, &explorer.scene);
    config.has_clamp_to_ground = true;
    config.overscaled_max_zoom = 4;
    let (coarse, fine) = (explorer.max_sse_choices[3], explorer.max_sse_choices[2]);
    let settle_at = |explorer: &mut Explorer, max_sse: f64| {
        explorer
            .app
            .world_mut()
            .resource_mut::<navara_globe::Globe>()
            .max_sse = max_sse as f32;
        for _ in 0..6 {
            traverse(&mut explorer.app, &explorer.scene);
            explorer.answer_everything();
        }
        traverse(&mut explorer.app, &explorer.scene);
    };
    let check = |explorer: &Explorer, lng: f64| {
        let drawn = explorer.drawn_tiles();
        for &c in &drawn {
            if let Some(a) = ancestors_and_self(c).skip(1).find(|a| drawn.contains(a)) {
                panic!("looking at lng {lng}: {c:?} is drawn under the drawn {a:?}");
            }
        }
    };
    for i in 0..16 {
        look_with_fov(&mut explorer.app, &explorer.scene, 0., 90.);
        settle_at(&mut explorer, coarse);
        settle_at(&mut explorer, fine);
        let lng = i as f64 * 5.625;
        look_with_fov(&mut explorer.app, &explorer.scene, lng, 20.);
        for _ in 0..2 {
            traverse(&mut explorer.app, &explorer.scene);
            check(&explorer, lng);
        }
    }
}

/// A texturized tile drawn under one the source has no data for goes behind
/// the horizon and is pooled; back in view, the tile without data is
/// selected outside the frustum, and the pooled scene is not draped there.
#[test]
fn it_should_drape_nothing_under_a_selected_tile_without_data_after_a_glance() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        GlanceOverBudget(1),
    ];
    run_variant(4, true, variant, KnownBugs::NONE, &actions).unwrap();
}

/// A tile the `min_zoom` descent budget leaves out is in view: it is not
/// hidden with what is drawn under it as one that left the view.
#[test]
fn it_should_not_hide_the_tiles_under_one_the_descent_budget_leaves_out() {
    use Action::*;
    let variant = Variant {
        min_zoom_budget: true,
        ..Variant::default()
    };
    let mut explorer = Explorer::with_variant(2, true, variant, KnownBugs::all_masked());
    explorer.apply(&Load).unwrap();
    let drawn = explorer.drawn.clone();
    explorer.apply(&SetMaxSse(3)).unwrap();
    explorer.apply(&Traverse).unwrap();
    assert!(!explorer.selection().budget_culled.is_empty());
    assert_eq!(explorer.drawn, drawn);
}

/// Tiles drawn under a tile the `min_zoom` descent budget leaves out stay
/// drawn after the view moves, as nothing replaces them.
#[test]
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

/// Over a tight memory budget, the tiles kept drawn under a texturized tile
/// outside the frustum go to the pool and may be evicted.
#[test]
fn it_should_let_the_budget_evict_the_tiles_kept_outside_the_view() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        tight_budget: true,
        ..Variant::default()
    };
    let actions = [
        LoadSelected,
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// A pass evicts over a tight budget; on the next one the camera turns, the
/// eviction credit is gone and usage is still over the budget, so the tiles
/// kept outside the view go.
#[test]
fn it_should_let_the_budget_evict_the_tiles_kept_outside_the_view_right_after_another_eviction() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        tight_budget: true,
        ..Variant::default()
    };
    let glance = LoadSelectedAndGlance {
        steps: 1,
        deliver: false,
    };
    let actions = [
        glance,
        Turn(2),
        Turn(3),
        SetBudget(64),
        glance,
        ZoomOutAndFail,
        HoldAndGlance {
            steps: 1,
            deliver: false,
        },
        Traverse,
        glance,
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// The camera turns until tiles drawn under a texturized tile outside the
/// frustum fall behind the horizon: they are not kept.
#[test]
fn it_should_not_keep_the_tiles_behind_the_horizon_under_a_texturized_tile_outside_the_frustum() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        ..Variant::default()
    };
    let mut explorer = Explorer::with_variant(4, true, variant, KnownBugs::NONE);
    explorer
        .apply(&Look {
            lng: 0,
            narrow: true,
        })
        .unwrap();
    explorer.apply(&LoadSelected).unwrap();
    explorer.look(45., true);
    for _ in 0..2 {
        explorer.apply(&Traverse).unwrap();
        let behind_horizon: Vec<Coords> = explorer
            .drawn
            .iter()
            .copied()
            .filter(|c| ancestors_and_self(*c).any(|a| explorer.probe_full(a).occluded))
            .collect();
        assert_eq!(behind_horizon, vec![]);
    }
}

/// The camera turns away from tiles kept under a selected tile that failed
/// for good. Its parent is below `min_zoom` and has no data at the source:
/// it is not drawn, so it does not take over from them.
#[test]
fn it_should_keep_the_tiles_under_a_failed_tile_whose_parent_below_min_zoom_has_no_data() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        min_zoom_budget: true,
        empty_tiles: true,
        ..Variant::default()
    };
    let actions = [
        Look {
            lng: 4,
            narrow: false,
        },
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        ZoomOutAndFail,
        HoldAndGlance {
            steps: 1,
            deliver: false,
        },
        ZoomOutAndFail,
        ZoomOut,
        HoldAndGlance {
            steps: 0,
            deliver: false,
        },
    ];
    let mut explorer = Explorer::with_variant(3, false, variant, KnownBugs::NONE);
    explorer.mock().absent = [
        (1, 0, 1),
        (0, 0, 2),
        (0, 3, 2),
        (1, 0, 2),
        (1, 1, 2),
        (2, 1, 2),
        (2, 2, 2),
        (3, 2, 2),
        (3, 3, 2),
    ]
    .into_iter()
    .collect();
    for action in &actions {
        explorer.apply(action).unwrap();
    }
    explorer.check_settled().unwrap();
}

/// A clamp-to-ground layer whose source has no data for a tile at
/// `max_zoom` that does not meet the error: no finer tile has data either,
/// so it is selected, and the tile above it does not wait on it.
#[test]
fn it_should_not_wait_on_a_tile_without_data_at_max_zoom() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [
        HoldAndGlance {
            steps: 1,
            deliver: true,
        },
        Look {
            lng: 4,
            narrow: true,
        },
        Look {
            lng: 4,
            narrow: false,
        },
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// A zoom-out selects a tile the source has no data for, over drawn tiles
/// under a finer tile that failed for good: the failed tile is not the
/// selection, so nothing is kept for it.
#[test]
fn it_should_hide_the_drawn_tiles_under_a_failed_tile_below_a_selected_tile_without_data() {
    use Action::*;
    let variant = Variant {
        min_zoom_budget: true,
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [
        ZoomOut,
        HoldAndGlance {
            steps: 0,
            deliver: false,
        },
        GlanceOverBudget(1),
        ZoomOutAndFail,
        HoldAndGlance {
            steps: 1,
            deliver: false,
        },
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// An empty tile is never on screen, so it does not take over from the tiles
/// drawn under it as one already drawn.
#[test]
fn it_should_keep_the_drawn_tiles_under_an_empty_tile() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        empty_tiles: true,
        ..Variant::default()
    };
    let actions = [
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        SetMaxSse(10),
        ZoomOut,
        Look {
            lng: 1,
            narrow: false,
        },
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        GlanceOverBudget(1),
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// Settled with selected tiles the source has no data for and no tile
/// standing in, a pass changes no drape source.
#[test]
fn it_should_change_no_drape_source_on_a_pass_over_a_settled_view_without_data() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [
        ZoomOut,
        Look {
            lng: 0,
            narrow: false,
        },
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// Tiles kept drawn under a failed tile, under one the source has no data
/// for, leave the view while that tile stays selected: their scenes are
/// not draped where nothing is drawn. That they are not drawn again once
/// the failed tile is selected again is a known bug, masked here.
#[test]
fn it_should_drape_nothing_under_a_tile_without_data_once_its_kept_tiles_leave_the_view() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        lone_children: true,
        ..Variant::default()
    };
    let actions = [
        HoldAndGlance {
            steps: 1,
            deliver: true,
        },
        Look {
            lng: 4,
            narrow: false,
        },
        FailUnderAbsentAndTurn(4),
    ];
    let masked = KnownBugs::only(&[KnownBug::KeptHiddenNotRedrawn]);
    run_variant(3, true, variant, masked, &actions).unwrap();
}

/// The tiles under `Fail(108)`'s tile are drawn close up and left loaded
/// while the camera looks elsewhere; zoomed out, that tile is selected and
/// failed, so they stand in for it again.
#[test]
fn it_should_draw_the_loaded_tiles_under_a_selected_tile_that_failed() {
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

/// `(1, 0, 1)` fails for good on a zoom-out with built tiles under it, one
/// of them `(8, 7, 4)`, which parses to no features: it stands in for its
/// area like the others, though it draws nothing.
#[test]
fn it_should_count_an_empty_tile_kept_under_a_failed_tile_as_shown() {
    use Action::*;
    let variant = Variant {
        empty_tiles: true,
        ..Variant::default()
    };
    let actions = [FailUnderAbsentAndTurn(1), SetMaxSse(25), ZoomOutAndFail];
    run_variant(4, false, variant, KnownBugs::masked_unless_env(), &actions).unwrap();
}

/// The root fails for good; `(0, 0, 1)` is built over drawn tiles but its
/// features are not reported rendered when the root is selected: it is not
/// loaded, so it does not stand in for the root.
#[test]
fn it_should_keep_no_tile_whose_features_are_not_reported_under_a_failed_tile() {
    use Action::*;
    let actions = [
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
        Look {
            lng: 0,
            narrow: false,
        },
        Construct(4),
    ];
    let mut explorer = Explorer::new(2, false, KnownBugs::masked_unless_env());
    for action in &actions {
        explorer.apply(action).unwrap();
    }
    explorer.traverse_and_check().unwrap();
    assert!(explorer.built_tiles().contains(&(0, 0, 1)));
    assert!(!explorer.loaded_tiles().contains(&(0, 0, 1)));
    let kept = &explorer.kept_under_failed[&(0, 0, 0)];
    assert!(!kept.contains(&(0, 0, 1)), "{kept:?}");
    explorer.check_settled().unwrap();
}

/// The root loads under drawn tiles and is then selected: it takes over only
/// once its features are built.
#[test]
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

/// As above on a clamp-to-ground layer, whose root may stand in for the
/// selected tiles under it.
#[test]
fn it_should_keep_the_drawn_tiles_until_the_texturized_root_is_built() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        tight_budget: true,
        absent_tiles: true,
        lone_children: true,
        ..Variant::default()
    };
    let actions = [
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        GlanceOverBudget(3),
        Deliver(147),
        Turn(-2),
        FailUnderAbsentAndTurn(4),
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        ZoomOut,
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// The root is loaded under drawn tiles and selected, and its features are
/// constructed but not yet reported rendered: nothing of it is on screen, so
/// the tiles drawn under it stay until the report.
#[test]
fn it_should_keep_the_drawn_tiles_while_the_root_is_constructed_but_not_rendered() {
    let mut explorer = Explorer::with_variant(2, false, Variant::default(), KnownBugs::NONE);
    explorer.apply(&Action::Load).unwrap();
    let i = explorer.max_sse_choices.len() - 1;
    explorer.max_sse_choice = i;
    explorer.set_max_sse(explorer.max_sse_choices[i]);
    explorer.traverse_and_check().unwrap();
    assert!(explorer.outstanding().contains(&ROOT));
    explorer.deliver(ROOT);
    explorer.traverse_and_check().unwrap();
    let (_, root) = explorer
        .unbuilt()
        .into_iter()
        .find(|(c, _)| *c == ROOT)
        .unwrap();
    let drawn = explorer.drawn_tiles();
    assert!(!drawn.is_empty() && !drawn.contains(&ROOT));
    explorer.construct(root);
    explorer.traverse_and_check().unwrap();
    assert_eq!(explorer.drawn_tiles(), drawn);
    for (_, renderable) in explorer.unreported() {
        explorer.report(renderable);
    }
    explorer.traverse_and_check().unwrap();
    assert!(explorer.drawn_tiles().contains(&ROOT));
    explorer.check_settled().unwrap();
}

/// Two zoom-outs, each failing the coarser tile with the most drawn tiles
/// under it for good, then another zoom-out, over a source without data for
/// some tiles.
#[test]
fn it_should_keep_the_rules_on_zoom_outs_over_tiles_that_failed() {
    use Action::*;
    let variant = Variant {
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [Load, ZoomOutAndFail, ZoomOutAndFail, ZoomOut];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// Tiles fail for good under a tile without data, the view turns, and the
/// max SSE changes, on a clamp-to-ground layer with a memory budget. The
/// actions also reproduce `StartsUnderAbsentBelowFailed`, so it stays
/// masked.
#[test]
fn it_should_keep_the_rules_when_the_view_turns_over_tiles_failed_under_one_without_data() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        min_zoom_budget: true,
        empty_tiles: true,
        absent_tiles: true,
        ..Variant::default()
    };
    let actions = [
        Look {
            lng: 5,
            narrow: true,
        },
        Turn(3),
        FailUnderAbsentAndTurn(1),
        SetMaxSse(154),
    ];
    let masked = KnownBugs::only(&[KnownBug::StartsUnderAbsentBelowFailed]);
    run_variant(3, true, variant, masked, &actions).unwrap();
}

/// Tiles fail for good under a tile without data twice, with a zoom-out and
/// glances between, then the max SSE changes, on a clamp-to-ground layer over
/// a tight budget.
#[test]
fn it_should_keep_the_rules_when_tiles_fail_under_one_without_data_twice() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        tight_budget: true,
        ..Variant::default()
    };
    let actions = [
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        Look {
            lng: 2,
            narrow: true,
        },
        FailUnderAbsentAndTurn(1),
        ZoomOut,
        HoldAndGlance {
            steps: 1,
            deliver: false,
        },
        FailUnderAbsentAndTurn(1),
        SetMaxSse(237),
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// Tiles kept drawn under a tile the descent budget leaves out are data in
/// view, so their parent, whose other children have none, is not taken as
/// the finest data and does not take them back.
#[test]
fn it_should_keep_the_drawn_tiles_under_a_tile_the_descent_budget_leaves_out_beside_tiles_without_data()
 {
    use Action::*;
    let variant = Variant {
        min_zoom_budget: true,
        absent_tiles: true,
        tight_budget: true,
        lone_children: true,
        ..Variant::default()
    };
    run_variant(
        3,
        false,
        variant,
        KnownBugs::NONE,
        &[FailUnderAbsentAndTurn(1)],
    )
    .unwrap();
}

/// A tile kept drawn under one the descent budget leaves out is hidden as
/// it leaves the view, and is not drawn again when it comes back while that
/// tile stays left out: nothing descends there.
#[test]
fn it_should_hide_a_tile_kept_under_one_the_descent_budget_leaves_out_once_it_leaves_the_view() {
    use Action::*;
    let variant = Variant {
        min_zoom_budget: true,
        absent_tiles: true,
        tight_budget: true,
        lone_children: true,
        ..Variant::default()
    };
    let actions = [Turn(-2), Turn(-2), FailUnderAbsentAndTurn(1)];
    run_variant(3, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// A tile kept drawn under one the descent budget leaves out is hidden once
/// it leaves the view, while the tile it is kept under stays in view: the
/// view narrows, and tiles that leave it stay before the horizon. Once
/// everything is loaded, the budget is set to none and the max SSE so high
/// that the root meets the error, so that the root is left out.
#[test]
fn it_should_hide_a_tile_kept_under_one_the_descent_budget_leaves_out_outside_the_view() {
    use Action::*;
    let variant = Variant {
        min_zoom_budget: true,
        ..Variant::default()
    };
    let mut explorer = Explorer::with_variant(3, false, variant, KnownBugs::NONE);
    explorer.apply(&Load).unwrap();
    explorer
        .app
        .world_mut()
        .get_mut::<TileCacheManager>(explorer.scene.tile_cache_manager)
        .unwrap()
        .min_zoom_descent = MinZoomDescentBudget::with_limit(0);
    explorer.set_max_sse(1e9);
    traverse(&mut explorer.app, &explorer.scene);
    let kept = explorer.drawn_tiles();
    explorer.look(0., true);
    traverse(&mut explorer.app, &explorer.scene);
    let drawn = explorer.drawn_tiles();
    let left: Vec<Coords> = kept
        .iter()
        .copied()
        .filter(|c| !explorer.is_in_view(*c) && !explorer.probe_full(*c).occluded)
        .collect();
    assert!(
        !left.is_empty(),
        "kept tiles leave the view before the horizon"
    );
    assert!(
        drawn.iter().any(|c| explorer.is_in_view(*c)),
        "the kept tiles in view stay drawn"
    );
    let off: Vec<Coords> = drawn
        .into_iter()
        .filter(|c| !explorer.is_in_view(*c))
        .collect();
    assert!(off.is_empty(), "{off:?} stay drawn outside the view");
}

/// A texturized tile stands in for its children only where nothing under it
/// is drawn: `(0, 0, 1)` and `(0, 1, 1)` stay drawn while the camera looks
/// away, though every tile under them is behind the horizon, and the root
/// draws none of their area.
#[test]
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

/// `(1, 2, 2)` hands over from drawn level 4 tiles to its loaded children
/// while a sibling of theirs loads: they are not on screen yet, but they
/// replace drawn tiles, so `(0, 1, 1)` does not draw itself over them.
#[test]
fn it_should_keep_the_drawn_tiles_under_a_texturized_tile_while_a_child_takes_over_from_them() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        tight_budget: true,
        lone_children: true,
        ..Variant::default()
    };
    let actions = [
        Turn(2),
        ZoomOutAndFail,
        Load,
        SetBudget(0),
        HoldAndGlance {
            steps: 0,
            deliver: false,
        },
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// Each child of the root is selected and loading, keeping the tiles drawn
/// under it: the root does not draw itself over them.
#[test]
fn it_should_keep_the_drawn_tiles_under_a_texturized_tile_whose_children_load() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        lone_children: true,
        ..Variant::default()
    };
    let actions = [
        HoldAndGlance {
            steps: 1,
            deliver: true,
        },
        ZoomOutAndFail,
        ZoomOutAndFail,
        ZoomOutAndFail,
        LoadSelectedAndGlance {
            steps: 1,
            deliver: false,
        },
        SetMaxSse(3),
        GlanceOverBudget(1),
    ];
    run_variant(2, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// Tiles drawn under the children of `(1, 2, 2)` are kept without the
/// traversal visiting them (under a tile outside the frustum, or one that
/// loads): `(1, 2, 2)` does not draw itself over them.
#[test]
fn it_should_keep_the_drawn_tiles_under_a_texturized_tile_kept_without_a_visit() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        tight_budget: true,
        ..Variant::default()
    };
    let actions = [
        Glance {
            steps: 2,
            deliver: true,
        },
        GlanceOverBudget(1),
        Look {
            lng: 0,
            narrow: false,
        },
        ZoomOutAndFail,
    ];
    run_variant(4, false, variant, KnownBugs::NONE, &actions).unwrap();
}

/// A drawn tile under a child of `(0, 0, 1)` the source has no data for is
/// taken back, while another child loads: `(0, 0, 1)` does not draw itself
/// over the tile it had on screen.
#[test]
fn it_should_keep_the_drawn_tiles_under_a_texturized_tile_beside_a_child_without_data() {
    use Action::*;
    let variant = Variant {
        texturized: true,
        absent_tiles: true,
        lone_children: true,
        ..Variant::default()
    };
    let actions = [
        HoldAndGlance {
            steps: 0,
            deliver: true,
        },
        Load,
        ZoomOutAndFail,
        Turn(-3),
        ZoomOutAndFail,
    ];
    run_variant(4, true, variant, KnownBugs::NONE, &actions).unwrap();
}

/// A texturized tile still draws itself where no tile under it is on
/// screen: the tiles under one of its children are loaded and built, but not
/// on screen yet, while another child and the tiles under it load. The tiles
/// queued under the first child are not on screen, so a tile above them
/// covers the loading child's area.
#[test]
fn it_should_draw_a_texturized_tile_over_a_loading_child_where_nothing_under_it_is_drawn() {
    let variant = Variant {
        texturized: true,
        ..Variant::default()
    };
    let mut explorer = Explorer::with_variant(4, false, variant, KnownBugs::NONE);
    explorer.look(0., false);
    explorer.traverse_and_check().unwrap();
    // Two parents of selected tiles under one tile: the first loads.
    let parents: std::collections::BTreeSet<Coords> = explorer
        .selection()
        .tiles
        .iter()
        .map(|t| ancestors_and_self(*t).nth(1).unwrap())
        .collect();
    let loading = *parents
        .iter()
        .find(|d| {
            parents
                .iter()
                .any(|c| c != *d && ancestors_and_self(*c).nth(1) == ancestors_and_self(**d).nth(1))
        })
        .unwrap();
    for c in explorer.outstanding() {
        if !ancestors_and_self(c).any(|a| a == loading) {
            explorer.deliver(c);
        }
    }
    explorer.traverse_and_check().unwrap();
    explorer.build_everything();
    explorer.traverse_and_check().unwrap();
    let drawn = explorer.drawn_tiles();
    assert!(
        ancestors_and_self(loading).any(|a| drawn.contains(&a)),
        "nothing covers the loading {loading:?}: drawn {drawn:?}"
    );
}

/// A layer added while a tile builds may be built before the tile is: it waits
/// for the tile's own features and joins them.
#[test]
fn it_should_draw_an_added_layer_built_before_its_tile() {
    use Action::*;
    let actions = [
        DeliverAndAddLayer,
        Traverse,
        DeliverSupplement(0),
        Traverse,
        ConstructSupplement(0),
        ReportSupplement(0),
        Traverse,
        Traverse,
    ];
    run(2, false, KnownBugs::NONE, &actions).unwrap();
}
