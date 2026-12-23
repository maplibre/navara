//! The outside events ([`Action`]), their weights and how they apply.

use bevy_ecs::prelude::*;
use proptest::prelude::*;

use crate::tile::system::keep_drawn_descendants_tests::Coords;

use super::expectation::{ROOT, all_tiles, ancestors_and_self, children};
use super::explorer::Explorer;

#[derive(Clone, Copy, Debug)]
pub(super) enum Action {
    /// Moves the camera above the equator at `lng * 45°`, through a 20° or
    /// 90° wide view.
    Look {
        lng: u8,
        narrow: bool,
    },
    /// Turns the camera by `steps * 5.625°` of longitude, keeping its view.
    Turn(i8),
    /// Picks a max SSE between the errors of two zoom levels.
    SetMaxSse(u8),
    /// The data of an outstanding request arrives.
    Deliver(u8),
    /// An outstanding request fails, for good.
    Fail(u8),
    /// The frontend builds the features of a selected tile...
    Construct(u8),
    /// ...and reports them rendered.
    Report(u8),
    Traverse,
    /// Passes with every request answered and every selected tile built and
    /// reported in between: the tiles of the view get drawn.
    Load,
    /// Like [`Action::Load`], but only the selected tiles arrive: the tiles a
    /// texturized layer requests to stand in for them keep loading.
    LoadSelected,
    /// Picks the next coarser max SSE and runs a pass: the tiles drawn hold
    /// the area while the coarser ones load.
    ZoomOut,
    /// Turns the camera away (by `steps * 11.25°`, or behind the horizon for
    /// 0), runs a pass, optionally answers every request, and turns back:
    /// the tiles holding drawn tiles leave the view and come back with their
    /// data in another state.
    Glance {
        steps: u8,
        deliver: bool,
    },
    /// [`Action::ZoomOut`], then [`Action::Glance`]: the coarser tiles leave
    /// and come back while they load.
    HoldAndGlance {
        steps: u8,
        deliver: bool,
    },
    /// Narrows the view, then [`Action::LoadSelected`] and
    /// [`Action::Glance`]: the tiles a texturized layer requests to stand in
    /// leave the frustum and come back while they load.
    LoadSelectedAndGlance {
        steps: u8,
        deliver: bool,
    },
    /// [`Action::ZoomOut`], then the coarser tile with the most drawn tiles
    /// under it fails for good.
    ZoomOutAndFail,
    /// [`Action::ZoomOut`], then the camera turns away (by `steps * 11.25°`,
    /// or behind the horizon for 0) for a pass, the coarser tile with the
    /// most drawn tiles under it fails for good, and the camera turns back:
    /// that tile is selected once the tiles under it are hidden or pooled.
    ZoomOutAndFailAway(u8),
    /// [`Action::LoadSelected`], then the children of the coarsest tile in
    /// view the source has no data for, with drawn tiles under them and none
    /// of them loaded, are selected, and those the source has data for fail
    /// for good; then the camera turns east by 5.625° `steps` times, with a
    /// pass each, then west likewise, and turns back: the tiles kept drawn
    /// under the failed tiles leave the view one by one and are not drawn
    /// again, while the tile without data stays selected.
    FailUnderAbsentAndTurn(u8),
    /// [`Action::LoadSelected`] through a 90° wide view, then a pass through
    /// a 20° wide view turned by `steps * 11.25°`, and the view turns back.
    /// With a tight budget, the budget is twice the memory usage for that
    /// pass and 3/4 of it for another one: a texturized layer keeps the tiles
    /// that left the frustum drawn, then eviction is needed.
    GlanceOverBudget(u8),
    /// [`Action::Load`], then the coarsest max SSE, so that the root is
    /// selected over the drawn tiles. When the root is not loaded yet and the
    /// load gate is open, a pass follows with its data delivered and its
    /// features not built, then one with them built; otherwise the step is a
    /// plain zoom-out followed by two passes.
    ZoomOutToRoot,
    /// A layer joins the source.
    AddLayer,
    /// A layer of the source is deleted, unless it is the only one.
    DeleteLayer(u8),
    /// The data an added layer needs for a built tile arrives, or the
    /// request fails...
    DeliverSupplement(u8),
    FailSupplement(u8),
    /// ...the features are built, and reported rendered.
    ConstructSupplement(u8),
    ReportSupplement(u8),
    /// [`Action::Load`], then a layer joins the source over drawn tiles and
    /// its features take one of the steps on their way per bit: a pass that
    /// asks for the data, its arrival, a pass that starts the builds, the
    /// builds. With `again`, another layer joins then.
    LoadAndAddLayer {
        steps: u8,
        again: bool,
    },
    /// The data of every request arrives, and a layer joins the source while
    /// the tiles build.
    DeliverAndAddLayer,
    /// With a tight budget, the application sets the budget to
    /// `(6 + n % 5) / 8` of the memory the tiles in use take (outside the
    /// retention pool), then a pass runs: lowering and raising it closes the
    /// load gate and holds it closed between the eviction target and the
    /// budget.
    SetBudget(u8),
}

pub(super) fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        2 => (0..8u8, any::<bool>()).prop_map(|(lng, narrow)| Action::Look { lng, narrow }),
        2 => (-3..=3i8).prop_map(Action::Turn),
        2 => any::<u8>().prop_map(Action::SetMaxSse),
        3 => any::<u8>().prop_map(Action::Deliver),
        1 => any::<u8>().prop_map(Action::Fail),
        2 => any::<u8>().prop_map(Action::Construct),
        2 => any::<u8>().prop_map(Action::Report),
        4 => Just(Action::Traverse),
        1 => Just(Action::Load),
        1 => Just(Action::LoadSelected),
        1 => Just(Action::ZoomOut),
        1 => (0..4u8, any::<bool>()).prop_map(|(steps, deliver)| Action::Glance { steps, deliver }),
        2 => (0..4u8, any::<bool>())
            .prop_map(|(steps, deliver)| Action::HoldAndGlance { steps, deliver }),
        3 => (1..4u8, any::<bool>())
            .prop_map(|(steps, deliver)| Action::LoadSelectedAndGlance { steps, deliver }),
        1 => Just(Action::ZoomOutAndFail),
        2 => (0..4u8).prop_map(Action::ZoomOutAndFailAway),
        6 => (1..8u8).prop_map(Action::FailUnderAbsentAndTurn),
        2 => (1..4u8).prop_map(Action::GlanceOverBudget),
        2 => any::<u8>().prop_map(Action::SetBudget),
        1 => Just(Action::ZoomOutToRoot),
        2 => Just(Action::AddLayer),
        1 => any::<u8>().prop_map(Action::DeleteLayer),
        2 => any::<u8>().prop_map(Action::DeliverSupplement),
        1 => any::<u8>().prop_map(Action::FailSupplement),
        2 => any::<u8>().prop_map(Action::ConstructSupplement),
        2 => any::<u8>().prop_map(Action::ReportSupplement),
        2 => (0..5u8, any::<bool>())
            .prop_map(|(steps, again)| Action::LoadAndAddLayer { steps, again }),
        1 => Just(Action::DeliverAndAddLayer),
    ]
}

impl Explorer {
    /// Applies the action and returns it with the tile an index picked.
    pub(super) fn apply(&mut self, action: &Action) -> Result<String, String> {
        let pick = |items: usize, i: u8| (items > 0).then(|| i as usize % items);
        let picked = |c: Option<Coords>| match c {
            Some(c) => format!("({c:?})"),
            None => "(none)".to_string(),
        };
        let resolved = match *action {
            Action::Look { lng, narrow } => {
                self.look(lng as f64 * 45., narrow);
                format!("{action:?}")
            }
            Action::Turn(steps) => {
                let (lng, narrow) = self.camera;
                self.look(lng + steps as f64 * 5.625, narrow);
                format!("{action:?}")
            }
            Action::SetMaxSse(i) => {
                let i = i as usize % self.max_sse_choices.len();
                self.max_sse_choice = i;
                self.set_max_sse(self.max_sse_choices[i]);
                format!("SetMaxSse({i})")
            }
            Action::LoadSelected => {
                self.load_selected()?;
                "LoadSelected".to_string()
            }
            Action::LoadSelectedAndGlance { steps, deliver } => {
                self.look(self.camera.0, true);
                self.load_selected()?;
                self.glance(steps, deliver)?;
                format!("{action:?}")
            }
            Action::ZoomOut => format!("ZoomOut(to {})", self.zoom_out()?),
            Action::GlanceOverBudget(steps) => {
                let (lng, narrow) = self.camera;
                self.look(lng, false);
                self.load_selected()?;
                self.look(lng + steps as f64 * 11.25, true);
                if self.variant.tight_budget {
                    self.set_budget(self.usage() * 2);
                }
                self.traverse_and_check()?;
                if self.variant.tight_budget {
                    self.set_budget(self.usage() * 3 / 4);
                    self.traverse_and_check()?;
                }
                self.look(lng, narrow);
                format!("{action:?}")
            }
            Action::SetBudget(n) => {
                if self.variant.tight_budget {
                    let budget = self.set_budget(self.hard_usage() * (6 + n as u64 % 5) / 8);
                    self.traverse_and_check()?;
                    format!("SetBudget(to {budget})")
                } else {
                    "SetBudget(none)".to_string()
                }
            }
            Action::ZoomOutAndFail => {
                let i = self.zoom_out()?;
                let c = self.outstanding_over_most_drawn();
                if let Some(c) = c {
                    self.reach.failed_in_view |= self.is_in_view(c);
                    self.mock().failed.insert(c);
                }
                format!("ZoomOutAndFail(to {i}, {})", picked(c))
            }
            Action::ZoomOutAndFailAway(steps) => {
                let i = self.zoom_out()?;
                let c = self.outstanding_over_most_drawn();
                let (lng, narrow) = self.camera;
                let turn = if steps == 0 {
                    180.
                } else {
                    steps as f64 * 11.25
                };
                self.look(lng + turn, narrow);
                self.traverse_and_check()?;
                if let Some(c) = c {
                    self.mock().failed.insert(c);
                }
                self.look(lng, narrow);
                self.traverse_and_check()?;
                format!("ZoomOutAndFailAway({steps}, to {i}, {})", picked(c))
            }
            Action::FailUnderAbsentAndTurn(steps) => {
                self.load_selected()?;
                let x = self.absent_over_unloaded();
                if let Some(x) = x {
                    // Between the errors of `x` and of its children.
                    let children_sse = children(x)
                        .iter()
                        .map(|c| self.probe_full(*c).sse)
                        .fold(0., f64::max);
                    self.set_max_sse((children_sse * self.probe_full(x).sse).sqrt());
                    self.traverse_and_check()?;
                    let absent = self.mock().absent.clone();
                    for c in children(x) {
                        if !absent.contains(&c) {
                            self.reach.failed_in_view |= self.is_in_view(c);
                            self.mock().failed.insert(c);
                        }
                    }
                    self.traverse_and_check()?;
                    let (lng, narrow) = self.camera;
                    for direction in [1., -1.] {
                        for step in 1..=steps {
                            self.look(lng + direction * step as f64 * 5.625, narrow);
                            self.traverse_and_check()?;
                        }
                    }
                    self.look(lng, narrow);
                }
                format!("FailUnderAbsentAndTurn({steps}, under {})", picked(x))
            }
            Action::Glance { steps, deliver } => {
                self.glance(steps, deliver)?;
                format!("{action:?}")
            }
            Action::HoldAndGlance { steps, deliver } => {
                let i = self.zoom_out()?;
                self.glance(steps, deliver)?;
                format!("{action:?}(to {i})")
            }
            Action::Deliver(i) => {
                let outstanding = self.outstanding();
                let c = pick(outstanding.len(), i).map(|i| outstanding[i]);
                if let Some(c) = c {
                    self.deliver(c);
                }
                format!("Deliver{}", picked(c))
            }
            Action::Fail(i) => {
                let outstanding = self.outstanding();
                let c = pick(outstanding.len(), i).map(|i| outstanding[i]);
                if let Some(c) = c {
                    self.reach.failed_in_view |= self.is_in_view(c);
                    self.mock().failed.insert(c);
                }
                format!("Fail{}", picked(c))
            }
            Action::Construct(i) => {
                let unbuilt = self.unbuilt();
                let tile = pick(unbuilt.len(), i).map(|i| unbuilt[i]);
                if let Some((_, e)) = tile {
                    self.construct(e);
                }
                format!("Construct{}", picked(tile.map(|(c, _)| c)))
            }
            Action::Report(i) => {
                let unreported = self.unreported();
                let renderable = pick(unreported.len(), i).map(|i| unreported[i]);
                if let Some((_, r)) = renderable {
                    self.report(r);
                }
                format!("Report{}", picked(renderable.map(|(c, _)| c)))
            }
            Action::AddLayer => format!("AddLayer({})", self.add_layer()),
            Action::DeleteLayer(i) => format!("DeleteLayer({:?})", self.delete_layer(i)),
            Action::DeliverSupplement(i) => {
                let requests = self.supplement_requests();
                let request = pick(requests.len(), i).map(|i| requests[i]);
                if let Some((_, e)) = request {
                    self.deliver_supplement(e);
                }
                format!("DeliverSupplement{}", picked(request.map(|(c, _)| c)))
            }
            Action::FailSupplement(i) => {
                let requests = self.supplement_requests();
                let request = pick(requests.len(), i).map(|i| requests[i]);
                if let Some((_, e)) = request {
                    self.fail_supplement(e);
                }
                format!("FailSupplement{}", picked(request.map(|(c, _)| c)))
            }
            Action::ConstructSupplement(i) => {
                let unbuilt = self.unbuilt_supplements();
                let held = pick(unbuilt.len(), i).map(|i| unbuilt[i]);
                if let Some((c, e)) = held {
                    self.construct_supplement(c, e);
                }
                format!("ConstructSupplement{}", picked(held.map(|(c, _)| c)))
            }
            Action::ReportSupplement(i) => {
                let unreported = self.unreported_supplements();
                let renderable = pick(unreported.len(), i).map(|i| unreported[i]);
                if let Some((_, r)) = renderable {
                    self.report(r);
                }
                format!("ReportSupplement{}", picked(renderable.map(|(c, _)| c)))
            }
            Action::DeliverAndAddLayer => {
                self.traverse_and_check()?;
                self.deliver_everything();
                self.traverse_and_check()?;
                format!("DeliverAndAddLayer({})", self.add_layer())
            }
            Action::LoadAndAddLayer { steps, again } => {
                self.load_selected()?;
                let id = self.add_layer();
                if steps > 0 {
                    self.traverse_and_check()?;
                }
                if steps > 1 {
                    self.deliver_everything();
                }
                if steps > 2 {
                    self.traverse_and_check()?;
                }
                if steps > 3 {
                    self.build_everything();
                }
                let second = again.then(|| self.add_layer());
                format!("LoadAndAddLayer({id}, {steps}, {second:?})")
            }
            Action::Traverse => {
                self.traverse_and_check()?;
                "Traverse".to_string()
            }
            Action::Load => {
                self.traverse_and_check()?;
                self.deliver_everything();
                self.traverse_and_check()?;
                self.build_everything();
                self.traverse_and_check()?;
                "Load".to_string()
            }
            Action::ZoomOutToRoot => {
                self.traverse_and_check()?;
                self.deliver_everything();
                self.traverse_and_check()?;
                self.build_everything();
                self.traverse_and_check()?;
                let i = self.max_sse_choices.len() - 1;
                self.max_sse_choice = i;
                self.set_max_sse(self.max_sse_choices[i]);
                self.traverse_and_check()?;
                if self.outstanding().contains(&ROOT) {
                    self.deliver(ROOT);
                }
                self.traverse_and_check()?;
                self.build_everything();
                self.traverse_and_check()?;
                "ZoomOutToRoot".to_string()
            }
        };
        Ok(resolved)
    }

    pub(super) fn load_selected(&mut self) -> Result<(), String> {
        self.traverse_and_check()?;
        let target = self.selection().tiles;
        for c in self.outstanding() {
            if target.contains(&c) {
                self.deliver(c);
            }
        }
        self.traverse_and_check()?;
        self.build_everything();
        self.traverse_and_check()
    }

    /// The outstanding request with the most drawn tiles under it.
    pub(super) fn outstanding_over_most_drawn(&mut self) -> Option<Coords> {
        let drawn = self.drawn.clone();
        self.outstanding().into_iter().max_by_key(|c| {
            drawn
                .iter()
                .filter(|d| ancestors_and_self(**d).skip(1).any(|a| a == *c))
                .count()
        })
    }

    pub(super) fn zoom_out(&mut self) -> Result<usize, String> {
        let i = (self.max_sse_choice + 1).min(self.max_sse_choices.len() - 1);
        self.max_sse_choice = i;
        self.set_max_sse(self.max_sse_choices[i]);
        self.traverse_and_check()?;
        Ok(i)
    }

    pub(super) fn glance(&mut self, steps: u8, deliver: bool) -> Result<(), String> {
        let (lng, narrow) = self.camera;
        let turn = if steps == 0 {
            180.
        } else {
            steps as f64 * 11.25
        };
        self.look(lng + turn, narrow);
        self.traverse_and_check()?;
        if deliver {
            self.deliver_everything();
        }
        self.look(lng, narrow);
        Ok(())
    }

    /// The coarsest tile in view the source has no data for, with drawn
    /// tiles under its children and none of them loaded.
    pub(super) fn absent_over_unloaded(&mut self) -> Option<Coords> {
        let (max_zoom, _) = self.config();
        let absent = self.mock().absent.clone();
        let loaded = self.mock().loaded.clone().unwrap();
        let drawn = self.drawn.clone();
        all_tiles(max_zoom - 1).find(|&x| {
            absent.contains(&x)
                && self.is_in_view(x)
                && children(x).iter().all(|c| !loaded.contains(c))
                && drawn
                    .iter()
                    .any(|d| d.2 > x.2 + 1 && ancestors_and_self(*d).any(|a| a == x))
        })
    }
}
