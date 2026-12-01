//! The independent expectation model: what the traversal should select.

use std::collections::BTreeSet;

use rustc_hash::FxHashSet;

use crate::tile::system::keep_drawn_descendants_tests::Coords;

use super::explorer::{Explorer, MIN_ZOOM_BUDGET};

pub(super) const ROOT: Coords = (0, 0, 0);

/// The tiles the traversal should draw once settled.
pub(super) struct Target {
    pub(super) tiles: BTreeSet<Coords>,
    /// Selected tiles that failed for good: the tiles already drawn under
    /// them stay drawn until a selected tile above them is drawn, and no
    /// other tile under them starts being drawn.
    pub(super) failed: FxHashSet<Coords>,
    /// Tiles in view left out because the `min_zoom` descent budget ran out.
    pub(super) budget_culled: Vec<Coords>,
    /// Selected tiles, or the finest data, the source has no data for: no
    /// tile is drawn there unless an ancestor stands in.
    pub(super) absent: FxHashSet<Coords>,
}

impl Target {
    pub(super) fn is_under_failed(&self, c: Coords) -> bool {
        ancestors_and_self(c)
            .skip(1)
            .any(|a| self.failed.contains(&a))
    }

    /// Under a tile without data at the source, with no selected tile
    /// above it standing in.
    pub(super) fn is_under_absent_alone(&self, c: Coords) -> bool {
        ancestors_and_self(c).any(|a| self.absent.contains(&a))
            && !ancestors_and_self(c).any(|a| self.tiles.contains(&a))
    }
}

/// What the traversal should select under a tile, given the camera, the
/// config and the failed tiles, whatever has loaded.
pub(super) enum Selection {
    Culled,
    NoData,
    Tiles(Vec<Coords>),
}

impl Explorer {
    /// The reference selection: a tile meeting the error is drawn, else its
    /// children are, except where no child in view has data (each is past
    /// `max_zoom`, failed or absent at the source), where the tile is the
    /// finest data. A tile under `min_zoom` is never drawn; descending from
    /// one that meets the error takes one of the `budget` tiles, in traversal
    /// order, and once they are spent it is left out. A texturized tile outside the frustum is
    /// drawn without descending.
    pub(super) fn select(
        &self,
        c: Coords,
        failed: &FxHashSet<Coords>,
        absent: &FxHashSet<Coords>,
        budget: &mut usize,
        out: &mut Target,
    ) -> Selection {
        let (max_zoom, max_sse) = self.config();
        if c.2 > max_zoom {
            return Selection::NoData;
        }
        let probe = self.probe_full(c);
        let leaf = |out: &mut Target| {
            if failed.contains(&c) {
                out.failed.insert(c);
                Selection::NoData
            } else if absent.contains(&c) {
                out.absent.insert(c);
                Selection::NoData
            } else {
                Selection::Tiles(vec![c])
            }
        };
        if probe.occluded {
            return Selection::Culled;
        }
        if self.variant.texturized {
            if probe.outside_texturized {
                return leaf(out);
            }
        } else if probe.outside {
            return Selection::Culled;
        }
        let meets_error = probe.sse <= max_sse;
        if meets_error && c.2 >= self.min_zoom() {
            return leaf(out);
        }
        if meets_error {
            if *budget == 0 {
                if self.is_in_view(c) {
                    out.budget_culled.push(c);
                }
                return Selection::Culled;
            }
            *budget -= 1;
        }
        let (mut without_data, mut with_data) = (false, false);
        let mut tiles = vec![];
        for child in children(c) {
            match self.select(child, failed, absent, budget, out) {
                Selection::NoData => without_data = true,
                Selection::Culled => {}
                Selection::Tiles(t) => {
                    with_data = true;
                    tiles.extend(t);
                }
            }
        }
        if without_data && !with_data {
            if c.2 < self.min_zoom() {
                return Selection::Tiles(vec![]);
            }
            return leaf(out);
        }
        Selection::Tiles(tiles)
    }

    /// The selected tiles, and the selected tiles that failed for good.
    pub(super) fn selection(&mut self) -> Target {
        let failed = self.mock().failed.clone();
        let absent = self.mock().absent.clone();
        let mut budget = if self.variant.min_zoom_budget {
            MIN_ZOOM_BUDGET
        } else {
            usize::MAX
        };
        let mut target = Target {
            tiles: BTreeSet::new(),
            failed: FxHashSet::default(),
            budget_culled: vec![],
            absent: FxHashSet::default(),
        };
        if let Selection::Tiles(tiles) =
            self.select(ROOT, &failed, &absent, &mut budget, &mut target)
        {
            target.tiles = tiles.into_iter().collect();
        }
        target
    }
}

pub(super) fn children((x, y, z): Coords) -> [Coords; 4] {
    [
        (2 * x, 2 * y, z + 1),
        (2 * x + 1, 2 * y, z + 1),
        (2 * x, 2 * y + 1, z + 1),
        (2 * x + 1, 2 * y + 1, z + 1),
    ]
}

pub(super) fn ancestors_and_self(c: Coords) -> impl Iterator<Item = Coords> {
    std::iter::successors(Some(c), |&(x, y, z)| (z > 0).then(|| (x / 2, y / 2, z - 1)))
}

pub(super) fn all_tiles(max_zoom: usize) -> impl Iterator<Item = Coords> {
    (0..=max_zoom).flat_map(|z| (0..1 << z).flat_map(move |x| (0..1 << z).map(move |y| (x, y, z))))
}
