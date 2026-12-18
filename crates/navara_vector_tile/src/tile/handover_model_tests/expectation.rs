//! The hand-over of drawn vector tiles as a model, written from its rules (a
//! drawn area stays drawn until the tiles replacing it are drawn, and a tile
//! takes over only once its features are constructed and reported rendered)
//! and the design, not from the traversal's branches. One exception: where
//! the rules leave a choice open, [`Model::joins_drawn_siblings`] fixes the
//! one the implementation makes. The replay compares `drawn` for equality,
//! so a change to that behaviour changes that function too.
//!
//! The view is fixed and sees one branch of a quadtree with max_zoom 2: the
//! root (0), one z1 tile (1) and two z2 tiles under it (2, 3). The selection
//! is a level cut (all tiles in view at `level`). Requests never fail and
//! the source has data for every tile; nothing is evicted.

use std::collections::BTreeSet;

pub(super) const TILE_COUNT: usize = 4;
const ROOT: usize = 0;
const LEAVES: [usize; 2] = [2, 3];
pub(super) const MAX_LEVEL: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Data {
    Idle,
    Requested,
    Loaded,
}

/// Asked: the traversal spawned the tile for the frontend to build.
/// Constructed: the frontend built its features. Reported: it reported them
/// rendered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Build {
    Unasked,
    Asked,
    Constructed,
    Reported,
}

/// An event the outside world causes. A tile is its model id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Action {
    /// The camera or the max SSE changes: another level is selected.
    SetView(usize),
    /// The data of a requested tile arrives.
    Deliver(usize),
    /// The frontend builds the features of a tile the traversal asked for...
    Construct(usize),
    /// ...and reports them rendered.
    Report(usize),
    /// One traversal: requests the selected tiles without data, asks the
    /// frontend to build the loaded ones, and hands over.
    Pass,
}

/// The kinds of [`Action`], in the order [`Model::enabled`] lists them.
pub(super) const ACTION_KINDS: usize = 5;

fn zoom_of(t: usize) -> usize {
    t.min(MAX_LEVEL)
}

/// Strict ancestors in the branch.
fn ancestors(t: usize) -> &'static [usize] {
    match t {
        0 => &[],
        1 => &[0],
        _ => &[0, 1],
    }
}

/// Strict descendants in the branch.
fn descendants(t: usize) -> &'static [usize] {
    match t {
        0 => &[1, 2, 3],
        1 => &[2, 3],
        _ => &[],
    }
}

fn siblings(t: usize) -> &'static [usize] {
    match t {
        2 => &[3],
        3 => &[2],
        _ => &[],
    }
}

fn path_to(leaf: usize) -> impl Iterator<Item = usize> {
    ancestors(leaf).iter().copied().chain([leaf])
}

#[derive(Clone, Debug)]
pub(super) struct Model {
    /// The coarsest level a view selects.
    min_level: usize,
    pub(super) level: usize,
    data: [Data; TILE_COUNT],
    build: [Build; TILE_COUNT],
    pub(super) drawn: BTreeSet<usize>,
    /// `drawn` before the last step: the rule compares a pass with the state
    /// it started from.
    prev_drawn: BTreeSet<usize>,
}

/// The reachability probes: each is reached by enough cases, or the rule
/// holds vacuously over that state.
pub(super) const OBSERVATIONS: [&str; 3] = ["rootHeldUnbuilt", "zoomOutHeld", "zoomInHeld"];

impl Model {
    pub(super) fn new(min_level: usize, level: usize) -> Self {
        assert!(min_level <= level && level <= MAX_LEVEL);
        Self {
            min_level,
            level,
            data: [Data::Idle; TILE_COUNT],
            build: [Build::Unasked; TILE_COUNT],
            drawn: BTreeSet::new(),
            prev_drawn: BTreeSet::new(),
        }
    }

    fn selected(&self) -> impl Iterator<Item = usize> + '_ {
        (0..TILE_COUNT).filter(|t| zoom_of(*t) == self.level)
    }

    fn is_selected(&self, t: usize) -> bool {
        zoom_of(t) == self.level
    }

    /// Constructed and reported rendered: the tile can be drawn.
    fn is_built(&self, t: usize) -> bool {
        self.data[t] == Data::Loaded && self.build[t] == Build::Reported
    }

    /// The actions enabled now, per kind of [`Action`] (an empty kind is
    /// disabled), so a generator picks a kind first, as each kind is one
    /// event of the outside world. `Pass` comes first: a generator shrinks
    /// toward the first kind, and a pass changes the least.
    pub(super) fn enabled(&self) -> [Vec<Action>; ACTION_KINDS] {
        let tiles = |want: &dyn Fn(usize) -> bool, make: fn(usize) -> Action| {
            (0..TILE_COUNT).filter(|t| want(*t)).map(make).collect()
        };
        [
            vec![Action::Pass],
            tiles(&|t| self.data[t] == Data::Requested, Action::Deliver),
            tiles(&|t| self.build[t] == Build::Asked, Action::Construct),
            tiles(&|t| self.build[t] == Build::Constructed, Action::Report),
            (self.min_level..=MAX_LEVEL)
                .filter(|l| *l != self.level)
                .map(Action::SetView)
                .collect(),
        ]
    }

    /// A drawn tile above selected tiles hands over once every selected tile
    /// under it is built: until then it holds the whole area.
    fn hands_down(&self, d: usize) -> bool {
        descendants(d)
            .iter()
            .filter(|s| self.is_selected(**s))
            .all(|s| self.is_built(*s))
    }

    /// Whether a selected tile is drawn after a pass: once built, unless a
    /// drawn tile above it still holds the area for its siblings.
    fn draws_selected(&self, s: usize) -> bool {
        self.is_built(s)
            && ancestors(s)
                .iter()
                .filter(|d| self.drawn.contains(d))
                .all(|d| self.hands_down(*d))
    }

    /// Whether a drawn tile that is not selected stays drawn: until a
    /// selected tile above it is drawn, or the selected tiles under it are.
    fn keeps_drawn(&self, t: usize) -> bool {
        !ancestors(t)
            .iter()
            .any(|s| self.is_selected(*s) && self.draws_selected(*s))
            && (!descendants(t).iter().any(|s| self.is_selected(*s)) || !self.hands_down(t))
    }

    /// A built tile completes the group of its drawn siblings while the
    /// selected tile above them is not drawn yet. Not fixed by the rule (it
    /// allows the area to stay empty); the implementation fills it.
    fn joins_drawn_siblings(&self, t: usize) -> bool {
        self.is_built(t)
            && siblings(t)
                .iter()
                .any(|s| self.drawn.contains(s) && self.keeps_drawn(*s))
    }

    /// Applies an enabled action; panics on a disabled one.
    pub(super) fn step(&mut self, action: Action) {
        assert!(
            self.enabled().iter().flatten().any(|a| *a == action),
            "{action:?} is not enabled"
        );
        self.prev_drawn = self.drawn.clone();
        match action {
            Action::SetView(l) => self.level = l,
            Action::Deliver(t) => self.data[t] = Data::Loaded,
            Action::Construct(t) => self.build[t] = Build::Constructed,
            Action::Report(t) => self.build[t] = Build::Reported,
            Action::Pass => {
                // Every part of the pass reads the state it started from.
                let drawn = (0..TILE_COUNT)
                    .filter(|t| {
                        if self.is_selected(*t) {
                            self.draws_selected(*t)
                        } else if self.drawn.contains(t) {
                            self.keeps_drawn(*t)
                        } else {
                            self.joins_drawn_siblings(*t)
                        }
                    })
                    .collect();
                for t in 0..TILE_COUNT {
                    if self.is_selected(t) {
                        if self.data[t] == Data::Idle {
                            self.data[t] = Data::Requested;
                        } else if self.data[t] == Data::Loaded && self.build[t] == Build::Unasked {
                            self.build[t] = Build::Asked;
                        }
                    }
                }
                self.drawn = drawn;
            }
        }
    }

    /// `drawnAreaKeptUntilReplaced`: in every pass, an area drawn before it
    /// stays drawn; a tile starts being drawn only when it or a tile above
    /// it is selected, and it is constructed and reported rendered; no tile
    /// is drawn with a drawn ancestor. Failed tiles and tiles without data,
    /// the rule's exceptions, are not in the model.
    pub(super) fn check(&self) -> Result<(), String> {
        let fail = |what: String| Err(format!("drawnAreaKeptUntilReplaced: {what}"));
        for t in &self.drawn {
            if ancestors(*t).iter().any(|a| self.drawn.contains(a)) {
                return fail(format!("{t} is drawn with a drawn ancestor"));
            }
        }
        for leaf in LEAVES {
            if path_to(leaf).any(|t| self.prev_drawn.contains(&t))
                && !path_to(leaf).any(|t| self.drawn.contains(&t))
            {
                return fail(format!("the area of {leaf} was drawn and no longer is"));
            }
        }
        for t in self.drawn.difference(&self.prev_drawn) {
            if self.build[*t] != Build::Reported || !path_to(*t).any(|s| self.is_selected(s)) {
                return fail(format!("{t} started being drawn unbuilt or unselected"));
            }
        }
        Ok(())
    }

    /// Which of [`OBSERVATIONS`] the state is in.
    pub(super) fn observe(&self) -> [bool; OBSERVATIONS.len()] {
        [
            // The root is selected and loaded but not built while finer
            // tiles are drawn.
            self.level == 0
                && self.data[ROOT] == Data::Loaded
                && self.build[ROOT] != Build::Reported
                && self.drawn.iter().any(|t| *t != ROOT),
            // A zoom-out selected a tile that is not drawn while tiles under
            // it are.
            self.selected().any(|s| {
                !self.drawn.contains(&s) && descendants(s).iter().any(|d| self.drawn.contains(d))
            }),
            // A drawn tile holds the area for selected tiles under it.
            self.drawn
                .iter()
                .any(|d| descendants(*d).iter().any(|s| self.is_selected(*s))),
        ]
    }

    /// The state as JSON for an exploration trace, with the tiles by id.
    pub(super) fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "level": self.level,
            "data": self.data.map(|d| format!("{d:?}")),
            "build": self.build.map(|b| format!("{b:?}")),
            "drawn": self.drawn,
        })
    }
}

/// The rule rejects each kind of state it forbids, so it reads the state it
/// names.
#[test]
fn the_rule_rejects_each_state_it_forbids() {
    assert_eq!(Model::new(0, 2).check(), Ok(()));
    let mut with_drawn_ancestor = Model::new(0, 2);
    with_drawn_ancestor.drawn = BTreeSet::from([1, 2]);
    with_drawn_ancestor.prev_drawn = BTreeSet::from([1, 2]);
    let mut area_lost = Model::new(0, 2);
    area_lost.prev_drawn = BTreeSet::from([2]);
    let mut drawn_unbuilt = Model::new(0, 2);
    drawn_unbuilt.drawn = BTreeSet::from([2]);
    let mut drawn_unselected = Model::new(0, 1);
    drawn_unselected.build[ROOT] = Build::Reported;
    drawn_unselected.drawn = BTreeSet::from([ROOT]);
    for (model, what) in [
        (with_drawn_ancestor, "with a drawn ancestor"),
        (area_lost, "no longer is"),
        (drawn_unbuilt, "unbuilt or unselected"),
        (drawn_unselected, "unbuilt or unselected"),
    ] {
        let e = model.check().unwrap_err();
        assert!(e.contains(what), "{e}");
    }
}
