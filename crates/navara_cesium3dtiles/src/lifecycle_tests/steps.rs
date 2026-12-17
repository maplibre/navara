//! The outside events a case is made of, how often each is generated, and
//! what each does to the app and to the expectation's inputs.

use proptest::prelude::*;
use proptest::sample::select;

use super::expectation::{INITIAL_SPOT, Outside, SPOTS};
use super::explorer::{BUDGETS, Explorer};

/// Frames of a [`Step::Load`]; a layer added into an idle view draws after
/// six.
const LOAD_FRAMES: usize = 8;

/// Close-up camera spots, the content of the tile above the tiles they
/// draw, and a spot that selects that tile. The root `r` is there so that
/// the exploration finds `KnownBug::KeptUnderFailedRootDropped` when it is
/// unmasked; the nested root `n` above spot 4, which shares that bug, is
/// left out, since every case it reaches is masked.
const CLOSE_UPS: [(usize, &str, usize); 3] = [
    (2, "c1", INITIAL_SPOT),
    (3, "c2", INITIAL_SPOT),
    (INITIAL_SPOT, "r", 0),
];

#[derive(Clone, Copy, Debug)]
pub(super) enum Step {
    /// Adds a layer on the shared source into an empty slot.
    AddLayer(usize),
    /// `layer.delete()` on the layer of a slot.
    DeleteLayer(usize),
    /// Adds a layer into the slot when it is empty, else deletes its layer;
    /// generated instead of the two above so that every slot step acts.
    ToggleLayer(usize),
    Look(usize),
    /// The server answers an outstanding fetch, picked by index as the
    /// fetches belong to the app.
    Deliver(u8),
    /// The server answers every outstanding fetch in one burst.
    DeliverAll,
    /// The content of the tile, or the root tileset.json
    /// ([`super::scene::TILESET`]), fails for good: its outstanding fetches
    /// fail now, later ones when the server answers them.
    Fail(&'static str),
    /// The content named, a tile's or a second content's, is answered with
    /// bytes that build no model, for good: its outstanding fetches now,
    /// later ones when the server answers them.
    NoModel(&'static str),
    /// The frontend renders a model it was told about, picked by index.
    Report(u8),
    ReportAll,
    SetBudget(usize),
    Frame,
    /// Frames pass with nothing else happening, long enough for retained
    /// tiles to become evictable.
    Idle,
    /// The frontend keeps up for a few frames, which is what it takes for a
    /// layer to draw; without it few cases ever draw, pool or delete a
    /// pooled tile.
    Load,
    /// Fails the tile above a close-up ([`CLOSE_UPS`]), draws the close-up
    /// and zooms out onto that tile, adding a layer first when there is
    /// none: the tiles loaded under a selected tile that failed, which
    /// single steps rarely line up.
    ZoomOutOverFailure(usize),
    /// [`Step::ZoomOutOverFailure`] with the last content of the tile above
    /// the close-up built without a model in place of the failure, or every
    /// content of it where `every`: the tiles loaded under a tile that is
    /// drawn with a content that draws nothing, or that draws nothing.
    ZoomOutWithoutModel(usize, bool),
    /// Every content of the tile above a close-up under a child of the root
    /// builds no model and that tile's first child fails, then the camera
    /// looks at the close-up: the tile waits for its children and draws
    /// nothing, so the loaded ones are drawn in its place.
    WaitWithoutModel(usize),
    /// [`Step::WaitWithoutModel`] with the tile's first content failing in
    /// place of the contents without a model: the tile waits for its
    /// children and draws nothing, also where another content of it loaded.
    WaitOverFailure(usize),
    /// Every layer is deleted, the server answers every URL again, and a
    /// new layer is added in slot 0, which fetches what it draws anew: the
    /// steps after it act on a layer that nothing failed for yet.
    FreshLayer,
    /// [`Step::ZoomOutOverFailure`] on a close-up under a child of the root,
    /// then the camera zooms out until the root takes over and comes back:
    /// the failed tile leaves the selection and is selected again while the
    /// tiles under it are still loaded.
    ReselectOverFailure(usize),
}

/// The steps of a case; only some cases fail paths, since a failure hides
/// a bug that leaves the same settled state as a known bug of failures.
/// `names` are the contents a failure may name:
/// [`super::scene::Spec::names`]; `b3dm` those that may build no model:
/// [`super::scene::Spec::b3dm_names`], none in a tileset of glb.
pub(super) fn generate_step(
    with_failures: bool,
    names: Vec<&'static str>,
    b3dm: Vec<&'static str>,
) -> BoxedStrategy<Step> {
    let steps = prop_oneof![
        2 => (0..2usize).prop_map(Step::ToggleLayer),
        2 => (0..SPOTS.len()).prop_map(Step::Look),
        3 => any::<u8>().prop_map(Step::Deliver),
        1 => Just(Step::DeliverAll),
        2 => any::<u8>().prop_map(Step::Report),
        1 => Just(Step::ReportAll),
        1 => (0..BUDGETS.len()).prop_map(Step::SetBudget),
        5 => Just(Step::Frame),
        1 => Just(Step::Idle),
        2 => Just(Step::Load),
    ];
    if !with_failures {
        return steps.boxed();
    }
    let failures = prop_oneof![
        27 => steps,
        1 => select(names).prop_map(Step::Fail),
        12 => (0..CLOSE_UPS.len()).prop_map(Step::ZoomOutOverFailure),
        // Close-ups under a child of the root again: the kept tiles of a
        // failed root are masked, so only these reach a compared selection
        // with kept tiles drawn (`compared_kept_under_failed`).
        4 => (0..CLOSE_UPS.len() - 1).prop_map(Step::ZoomOutOverFailure),
        3 => (0..CLOSE_UPS.len() - 1).prop_map(Step::ReselectOverFailure),
    ];
    if b3dm.is_empty() {
        return failures.boxed();
    }
    prop_oneof![
        40 => failures,
        2 => select(b3dm).prop_map(Step::NoModel),
        2 => (0..CLOSE_UPS.len()).prop_map(|i| Step::ZoomOutWithoutModel(i, false)),
        1 => (0..CLOSE_UPS.len()).prop_map(|i| Step::ZoomOutWithoutModel(i, true)),
        2 => (0..CLOSE_UPS.len() - 1).prop_map(Step::WaitWithoutModel),
    ]
    .boxed()
}

/// The steps that end a case with failures on a tileset of b3dm contents:
/// a macro on a fresh layer ([`Step::FreshLayer`]) under a budget that
/// does not coarsen the selection, which leaves a state the reach probes
/// of contents without a model and of tiles with two contents count only
/// when the case settles there, compared; steps after it would undo it,
/// and a content loaded before it would not take its answers.
pub(super) fn generate_last_b3dm_steps() -> BoxedStrategy<[Step; 3]> {
    prop_oneof![
        3 => Just(Step::ZoomOutOverFailure(0)),
        3 => (0..CLOSE_UPS.len() - 1).prop_map(Step::ReselectOverFailure),
        3 => (0..CLOSE_UPS.len() - 1).prop_map(Step::WaitWithoutModel),
        // `c1`, whose second content loads (`compared_past_partly_failed`).
        3 => Just(Step::WaitOverFailure(0)),
        // The root drawn beside its second content without a model
        // (`drawn_beside_no_model`); `c1`'s is not drawn, as it never takes
        // over from its children (`UnrenderedNeverTakesOver`).
        2 => Just(Step::ZoomOutWithoutModel(2, false)),
        1 => (0..CLOSE_UPS.len()).prop_map(|i| Step::ZoomOutWithoutModel(i, true)),
    ]
    .prop_flat_map(|last| {
        (0..BUDGETS.len() - 1)
            .prop_map(move |budget| [Step::FreshLayer, Step::SetBudget(budget), last])
    })
    .boxed()
}

/// Applies `step` to the app and to `outside`; returns the step it resolved
/// to, which differs for [`Step::ToggleLayer`].
pub(super) fn apply_step(
    explorer: &mut Explorer,
    outside: &mut Outside,
    step: Step,
) -> Result<Step, String> {
    match step {
        Step::AddLayer(slot) => explorer.add_layer(slot),
        Step::DeleteLayer(slot) => explorer.delete_layer(slot),
        Step::ToggleLayer(slot) => {
            let resolved = if explorer.is_slot_taken(slot) {
                Step::DeleteLayer(slot)
            } else {
                Step::AddLayer(slot)
            };
            return apply_step(explorer, outside, resolved);
        }
        Step::Look(spot) => {
            explorer.look(spot);
            outside.look(spot, &explorer.loaded_by_layer());
        }
        Step::Deliver(i) => {
            let outstanding = explorer.outstanding();
            if !outstanding.is_empty() {
                let (e, url) = &outstanding[i as usize % outstanding.len()];
                explorer.respond(*e, url);
            }
        }
        Step::DeliverAll => {
            for (e, url) in explorer.outstanding() {
                explorer.respond(e, &url);
            }
        }
        Step::Fail(name) => explorer.fail(name),
        Step::NoModel(name) => explorer.no_model(name),
        Step::Report(i) => {
            let unreported = explorer.unreported();
            if !unreported.is_empty() {
                explorer.report(unreported[i as usize % unreported.len()]);
            }
        }
        Step::ReportAll => {
            for feature in explorer.unreported() {
                explorer.report(feature);
            }
        }
        Step::SetBudget(budget) => explorer.set_budget(budget),
        Step::Frame => explorer.frame()?,
        Step::Idle => explorer.idle()?,
        Step::Load => explorer.keep_up(LOAD_FRAMES)?,
        Step::ZoomOutOverFailure(i) => {
            let (spot, parent, far) = CLOSE_UPS[i];
            if !explorer.is_slot_taken(0) && !explorer.is_slot_taken(1) {
                apply_step(explorer, outside, Step::AddLayer(0))?;
            }
            for step in [
                Step::Fail(parent),
                Step::Look(spot),
                Step::Load,
                Step::Look(far),
            ] {
                apply_step(explorer, outside, step)?;
            }
        }
        Step::ZoomOutWithoutModel(i, every) => {
            let (spot, parent, far) = CLOSE_UPS[i];
            if !explorer.is_slot_taken(0) && !explorer.is_slot_taken(1) {
                apply_step(explorer, outside, Step::AddLayer(0))?;
            }
            let contents = explorer.spec.find(parent).unwrap().content_names();
            let skip = if every { 0 } else { contents.len() - 1 };
            for &content in &contents[skip..] {
                apply_step(explorer, outside, Step::NoModel(content))?;
            }
            for step in [Step::Look(spot), Step::Load, Step::Look(far)] {
                apply_step(explorer, outside, step)?;
            }
        }
        Step::WaitWithoutModel(i) => {
            let (spot, parent, _) = CLOSE_UPS[i];
            if !explorer.is_slot_taken(0) && !explorer.is_slot_taken(1) {
                apply_step(explorer, outside, Step::AddLayer(0))?;
            }
            let tile = explorer.spec.find(parent).unwrap();
            let (contents, child) = (tile.content_names(), tile.children[0].name);
            for content in contents {
                apply_step(explorer, outside, Step::NoModel(content))?;
            }
            for step in [Step::Fail(child), Step::Look(spot), Step::Load] {
                apply_step(explorer, outside, step)?;
            }
        }
        Step::WaitOverFailure(i) => {
            let (spot, parent, _) = CLOSE_UPS[i];
            if !explorer.is_slot_taken(0) && !explorer.is_slot_taken(1) {
                apply_step(explorer, outside, Step::AddLayer(0))?;
            }
            let child = explorer.spec.find(parent).unwrap().children[0].name;
            for step in [
                Step::Fail(parent),
                Step::Fail(child),
                Step::Look(spot),
                Step::Load,
            ] {
                apply_step(explorer, outside, step)?;
            }
        }
        Step::FreshLayer => {
            for slot in 0..2 {
                if explorer.is_slot_taken(slot) {
                    apply_step(explorer, outside, Step::DeleteLayer(slot))?;
                }
            }
            explorer.recover();
            apply_step(explorer, outside, Step::AddLayer(0))?;
        }
        Step::ReselectOverFailure(i) => {
            let (_, _, far) = CLOSE_UPS[i];
            for step in [
                Step::ZoomOutOverFailure(i),
                Step::Load,
                Step::Look(0),
                Step::Load,
                Step::Look(far),
            ] {
                apply_step(explorer, outside, step)?;
            }
        }
    }
    for failure in explorer.take_failures() {
        outside.fail(failure);
    }
    explorer.track_selected_failed(outside);
    Ok(step)
}
