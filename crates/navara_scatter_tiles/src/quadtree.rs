//! The quadtree of an `ADD`-refined tileset: each node draws the instances of
//! lowest rank that its ancestors do not draw.

/// `[west, south, east, north]` in degrees.
pub type Bounds = [f64; 4];

#[derive(Clone, Debug)]
pub struct QuadNode {
    pub level: u32,
    pub x: u32,
    pub y: u32,
    pub bounds: Bounds,
    /// Instances drawn by this node: the lowest-ranked not drawn above it.
    pub content: Vec<usize>,
    /// Every instance of the subtree, content included.
    pub subtree: Vec<usize>,
    pub children: Vec<QuadNode>,
    /// The error in meters while the node's descendants are not drawn: the
    /// spacing of the instances drawn so far, and at least the extent of
    /// the largest one missing. 0 for a leaf.
    pub geometric_error: f64,
}

const METERS_PER_DEGREE: f64 = 111_320.0;
const MAX_LEVEL: u32 = 24;

pub fn area_meters([w, s, e, n]: Bounds) -> f64 {
    let cos_lat = ((s + n) / 2.0).to_radians().cos();
    (e - w) * cos_lat * METERS_PER_DEGREE * (n - s) * METERS_PER_DEGREE
}

/// A square (in meters) around every point, a little larger than they are.
pub fn root_bounds(lng: &[f64], lat: &[f64]) -> Bounds {
    let (mut w, mut s, mut e, mut n) = (
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    );
    for (&x, &y) in lng.iter().zip(lat) {
        (w, e) = (w.min(x), e.max(x));
        (s, n) = (s.min(y), n.max(y));
    }
    let cos_lat = ((s + n) / 2.0).to_radians().cos();
    let side = ((e - w) * cos_lat).max(n - s).max(1e-6) * 1.0001;
    let (cx, cy) = ((w + e) / 2.0, (s + n) / 2.0);
    [
        cx - side / cos_lat / 2.0,
        cy - side / 2.0,
        cx + side / cos_lat / 2.0,
        cy + side / 2.0,
    ]
}

/// Splits instances into a quadtree for `ADD` refinement: each node draws at
/// most `max_per_node` instances, the lowest `rank` of those not drawn by its
/// ancestors, and hands the rest to its quadrants. `extent` is each
/// instance's size in meters. A stable `rank` per
/// instance makes every level a uniform sample that its children only add to.
pub fn build_quadtree(
    lng: &[f64],
    lat: &[f64],
    rank: &[f64],
    extent: &[f64],
    bounds: Bounds,
    max_per_node: usize,
) -> QuadNode {
    let tree = Tree {
        lng,
        lat,
        rank,
        extent,
        max_per_node,
    };
    tree.build((0..lng.len()).collect(), bounds, 0, 0, 0, Vec::new())
}

struct Tree<'a> {
    lng: &'a [f64],
    lat: &'a [f64],
    rank: &'a [f64],
    extent: &'a [f64],
    max_per_node: usize,
}

impl Tree<'_> {
    fn inside(&self, [w, s, e, n]: Bounds, i: usize) -> bool {
        self.lng[i] >= w && self.lng[i] < e && self.lat[i] >= s && self.lat[i] < n
    }

    fn build(
        &self,
        items: Vec<usize>,
        bounds: Bounds,
        level: u32,
        x: u32,
        y: u32,
        drawn_above: Vec<usize>,
    ) -> QuadNode {
        let mut node = QuadNode {
            level,
            x,
            y,
            bounds,
            content: items.clone(),
            subtree: items,
            children: Vec::new(),
            geometric_error: 0.0,
        };
        if node.subtree.len() <= self.max_per_node || level >= MAX_LEVEL {
            return node;
        }
        let mut sorted = node.subtree.clone();
        sorted.sort_by(|&a, &b| self.rank[a].total_cmp(&self.rank[b]));
        let rest = sorted.split_off(self.max_per_node);
        let largest_missing = rest.iter().map(|&i| self.extent[i]).fold(0.0, f64::max);
        node.content = sorted;
        let mut drawn = drawn_above;
        drawn.extend_from_slice(&node.content);

        let [w, s, e, n] = bounds;
        let (mx, my) = ((w + e) / 2.0, (s + n) / 2.0);
        for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            let child: Bounds = [
                if dx == 1 { mx } else { w },
                if dy == 1 { my } else { s },
                if dx == 1 { e } else { mx },
                if dy == 1 { n } else { my },
            ];
            let child_items: Vec<usize> = rest
                .iter()
                .copied()
                .filter(|&i| self.inside(child, i))
                .collect();
            if child_items.is_empty() {
                continue;
            }
            let child_drawn = drawn
                .iter()
                .copied()
                .filter(|&i| self.inside(child, i))
                .collect();
            node.children.push(self.build(
                child_items,
                child,
                level + 1,
                2 * x + dx,
                2 * y + dy,
                child_drawn,
            ));
        }
        node.geometric_error = node.children.iter().map(|c| c.geometric_error).fold(
            (area_meters(bounds) / drawn.len() as f64)
                .sqrt()
                .max(largest_missing),
            f64::max,
        );
        node
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nodes(root: &QuadNode) -> Vec<&QuadNode> {
        let mut out = vec![root];
        for child in &root.children {
            out.extend(nodes(child));
        }
        out
    }

    /// 50 × 50 instances on a 10 m grid, 300 at most per node.
    fn grid() -> (Vec<f64>, Vec<f64>, Vec<f64>, QuadNode) {
        let (mut lng, mut lat) = (Vec::new(), Vec::new());
        for i in 0..50 {
            for j in 0..50 {
                lng.push(139.7 + f64::from(i) * 1.1e-4);
                lat.push(35.6 + f64::from(j) * 0.9e-4);
            }
        }
        let rank: Vec<f64> = (0..lng.len())
            .map(|i| ((i * 7919) % 2500) as f64 / 2500.0)
            .collect();
        let extent = vec![1.0; lng.len()];
        let root = build_quadtree(&lng, &lat, &rank, &extent, root_bounds(&lng, &lat), 300);
        (lng, lat, rank, root)
    }

    #[test]
    fn every_instance_is_drawn_once_at_most_300_a_node() {
        let (lng, _, _, root) = grid();
        let mut drawn: Vec<usize> = nodes(&root)
            .iter()
            .flat_map(|n| n.content.clone())
            .collect();
        drawn.sort_unstable();
        assert_eq!(drawn, (0..lng.len()).collect::<Vec<_>>());
        assert!(nodes(&root).iter().all(|n| n.content.len() <= 300));
    }

    #[test]
    fn the_lowest_ranks_draw_first_so_a_child_only_adds() {
        let (_, _, rank, root) = grid();
        for n in nodes(&root) {
            let top = n.content.iter().map(|&i| rank[i]).fold(f64::MIN, f64::max);
            for c in n.children.iter().flat_map(nodes) {
                assert!(c.content.iter().all(|&i| rank[i] > top));
            }
        }
    }

    #[test]
    fn a_child_holds_its_instances_and_a_smaller_error() {
        let (lng, lat, _, root) = grid();
        for n in nodes(&root) {
            let [w, s, e, nn] = n.bounds;
            assert!(
                n.subtree
                    .iter()
                    .all(|&i| lng[i] >= w && lng[i] < e && lat[i] >= s && lat[i] < nn)
            );
            assert!(
                n.children
                    .iter()
                    .all(|c| c.geometric_error <= n.geometric_error)
            );
            if n.children.is_empty() {
                assert_eq!(n.geometric_error, 0.0);
            }
        }
        // The root draws 300 of 2500 instances on ~0.5 × 0.5 km: ~29 m apart.
        assert!(root.geometric_error > 20.0 && root.geometric_error < 40.0);
    }

    #[test]
    fn a_node_misses_at_least_its_largest_undrawn_instance() {
        let (lng, lat, rank, _) = grid();
        let mut extent = vec![1.0; lng.len()];
        extent[lng.len() - 1] = 500.0;
        let root = build_quadtree(&lng, &lat, &rank, &extent, root_bounds(&lng, &lat), 300);
        for n in nodes(&root) {
            let undrawn = n.subtree.iter().filter(|i| !n.content.contains(i));
            let largest = undrawn.map(|&i| extent[i]).fold(0.0, f64::max);
            assert!(n.geometric_error >= largest, "level {}", n.level);
        }
    }
}
