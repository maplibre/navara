//! Which undrawn drapes the engine frees in an update, computed from the rule
//! alone: the oldest undrawn first, the farther first among tiles undrawn as
//! long (then the lower handle), a tile the update showed again last, until
//! `usage + undrawn` is within the budget; every one without a budget.

/// An undrawn drape the frontend reported: its tile handle, whether the
/// update showed the tile again (hidden before it, shown after), the frame it
/// was first reported undrawn, the tile's distance from the camera, and its
/// bytes.
#[derive(Clone, Copy, Debug)]
pub(super) struct Undrawn {
    pub handle: u64,
    pub shown_again: bool,
    pub since: usize,
    pub distance: f64,
    pub bytes: u64,
}

/// The handles freed, in the order freed.
pub(super) fn freed(mut undrawn: Vec<Undrawn>, usage: u64, budget: Option<u64>) -> Vec<u64> {
    undrawn.sort_by(|a, b| {
        a.shown_again
            .cmp(&b.shown_again)
            .then(a.since.cmp(&b.since))
            .then(b.distance.total_cmp(&a.distance))
            .then(a.handle.cmp(&b.handle))
    });
    let mut left: u64 = undrawn.iter().map(|u| u.bytes).sum();
    let mut freed = vec![];
    for u in undrawn {
        if budget.is_some_and(|budget| usage + left <= budget) {
            break;
        }
        left -= u.bytes;
        freed.push(u.handle);
    }
    freed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(handle: u64, since: usize, distance: f64, bytes: u64) -> Undrawn {
        Undrawn {
            handle,
            shown_again: false,
            since,
            distance,
            bytes,
        }
    }

    #[test]
    fn frees_the_oldest_then_the_farthest_until_the_budget_holds() {
        let undrawn = vec![u(1, 2, 5., 10), u(2, 1, 1., 10), u(3, 2, 9., 10)];
        assert_eq!(freed(undrawn.clone(), 70, Some(100)), Vec::<u64>::new());
        assert_eq!(freed(undrawn.clone(), 75, Some(100)), vec![2]);
        assert_eq!(freed(undrawn.clone(), 85, Some(100)), vec![2, 3]);
        assert_eq!(freed(undrawn.clone(), 200, Some(100)), vec![2, 3, 1]);
        assert_eq!(freed(undrawn.clone(), 0, None), vec![2, 3, 1]);

        // Tile 2, the oldest, shown again by the update: freed last.
        let mut again = undrawn;
        again[1].shown_again = true;
        assert_eq!(freed(again, 85, Some(100)), vec![3, 1]);
    }
}
