//! The quadtrees of a tileset. With `ADD` refinement each node draws the
//! instances of lowest rank that its ancestors do not draw; with levels of
//! detail (`REPLACE`) its children draw its instances again, with more of them
//! or with a finer level.

/// `[west, south, east, north]` in degrees.
pub type Bounds = [f64; 4];

#[derive(Clone, Debug)]
pub struct QuadNode {
    pub level: u32,
    pub x: u64,
    pub y: u64,
    pub bounds: Bounds,
    /// Instances drawn by this node: the lowest-ranked, with `ADD` refinement
    /// of those not drawn above it.
    pub content: Vec<usize>,
    /// The level of detail it draws them with, 0 the finest.
    pub lod: usize,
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

/// The quadrants of `bounds`, each with its column and row.
fn quadrants([w, s, e, n]: Bounds) -> [(u64, u64, Bounds); 4] {
    let (mx, my) = ((w + e) / 2.0, (s + n) / 2.0);
    [
        (0, 0, [w, s, mx, my]),
        (1, 0, [mx, s, e, my]),
        (0, 1, [w, my, mx, n]),
        (1, 1, [mx, my, e, n]),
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
        x: u64,
        y: u64,
        drawn_above: Vec<usize>,
    ) -> QuadNode {
        let mut node = QuadNode {
            level,
            x,
            y,
            bounds,
            content: items.clone(),
            lod: 0,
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

        for (dx, dy, child) in quadrants(bounds) {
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

/// Screen-space error, in pixels, a `3d-tiles` layer refines at by default
/// (`maxSse`).
const DEFAULT_MAX_SSE: f64 = 8.0;

/// The rule of the `scatter` layer at its default `quality` (`levelEdges` in
/// `web/navara_three/src/mesh/scatterSort.ts`; `level_edge_cases.json` is run
/// against both): the triangles a level may have per square pixel of instance
/// height, the height in pixels the coarsest level starts at, and how many
/// times the next coarser level's height a level starts at, at least.
const TRIANGLES_PER_PIXEL: f64 = 0.25;
const COARSEST_EDGE: f64 = 64.0;
const EDGE_GAP: f64 = 1.6;

/// Triangles a tile past the coarsest level may draw: a tile with more splits
/// first, so a finer level is drawn only near the camera.
const MAX_TILE_TRIANGLES: usize = 1_000_000;

/// Side in meters of the smallest tile split for `MAX_TILE_TRIANGLES`, so
/// instances at one place do not split forever.
const MIN_SPLIT_SIDE: f64 = 1.0;

/// The height in pixels of an instance at which each level of detail takes
/// over from the next coarser one, finest first, from the levels' `triangles`.
fn level_edges(triangles: &[usize]) -> Vec<f64> {
    let mut edges = vec![COARSEST_EDGE; triangles.len()];
    for k in (0..triangles.len().saturating_sub(1)).rev() {
        let budget = (triangles[k] as f64 / TRIANGLES_PER_PIXEL).sqrt();
        edges[k] = budget.max(EDGE_GAP * edges[k + 1]);
    }
    edges
}

/// Instances to be split into a quadtree for `REPLACE` refinement with levels
/// of detail.
pub struct LodTree<'a> {
    pub lng: &'a [f64],
    pub lat: &'a [f64],
    pub rank: &'a [f64],
    /// Each instance's height in meters, and its larger side.
    pub size: &'a [f64],
    pub extent: &'a [f64],
    /// Triangles of each level of detail, finest first, each less than the one
    /// before.
    pub triangles: &'a [usize],
    pub max_per_node: usize,
}

impl LodTree<'_> {
    /// The tree: its first levels draw the coarsest level of detail, at most
    /// `max_per_node` instances a node, the lowest `rank` of the node's area, so
    /// a child draws the instances of its parent in its area and more. A node
    /// that draws all its instances is refined to finer levels of detail, down
    /// to leaves that draw the finest.
    pub fn build(&self, bounds: Bounds) -> QuadNode {
        let coarsest = self.triangles.len() - 1;
        self.node((0..self.lng.len()).collect(), bounds, 0, 0, 0, coarsest)
    }

    fn inside(&self, [w, s, e, n]: Bounds, i: usize) -> bool {
        self.lng[i] >= w && self.lng[i] < e && self.lat[i] >= s && self.lat[i] < n
    }

    /// Whether one tile over `bounds` draws `count` instances with the level
    /// `lod`, rather than tiles of its quadrants.
    fn fits(&self, count: usize, bounds: Bounds, lod: usize) -> bool {
        count <= 1
            || count.saturating_mul(self.triangles[lod]) <= MAX_TILE_TRIANGLES
            || area_meters(bounds).sqrt() <= MIN_SPLIT_SIDE
    }

    /// The error in meters of instances drawn with the level `lod`, the
    /// tallest `size` meters: it reaches the default `maxSse` when that one is
    /// as tall on screen as the next finer level takes over at.
    fn lod_error(&self, size: f64, lod: usize) -> f64 {
        size * DEFAULT_MAX_SSE / level_edges(self.triangles)[lod - 1]
    }

    fn node(
        &self,
        items: Vec<usize>,
        bounds: Bounds,
        level: u32,
        x: u64,
        y: u64,
        lod: usize,
    ) -> QuadNode {
        let can_split = level < MAX_LEVEL;
        let mut content = items.clone();
        let mut error = 0f64;
        let draws_all = items.len() <= self.max_per_node || !can_split;
        if !draws_all {
            content.sort_by(|&a, &b| self.rank[a].total_cmp(&self.rank[b]));
            let missing = content.split_off(self.max_per_node);
            error = missing.iter().map(|&i| self.extent[i]).fold(
                (area_meters(bounds) / content.len() as f64).sqrt(),
                f64::max,
            );
        }
        if lod > 0 {
            let tallest = items.iter().map(|&i| self.size[i]).fold(0.0, f64::max);
            error = error.max(self.lod_error(tallest, lod));
        }

        let finer = lod.checked_sub(1).filter(|_| draws_all);
        let children = match finer {
            None if draws_all => Vec::new(),
            Some(finer) if !can_split || self.fits(items.len(), bounds, finer) => {
                vec![self.node(items.clone(), bounds, level + 1, 2 * x, 2 * y, finer)]
            }
            _ => quadrants(bounds)
                .into_iter()
                .filter_map(|(dx, dy, child)| {
                    let inside: Vec<usize> = items
                        .iter()
                        .copied()
                        .filter(|&i| self.inside(child, i))
                        .collect();
                    let lod = finer
                        .filter(|&finer| self.fits(inside.len(), child, finer))
                        .unwrap_or(lod);
                    (!inside.is_empty())
                        .then(|| self.node(inside, child, level + 1, 2 * x + dx, 2 * y + dy, lod))
                })
                .collect(),
        };
        QuadNode {
            level,
            x,
            y,
            bounds,
            content,
            lod,
            subtree: items,
            geometric_error: children
                .iter()
                .map(|c| c.geometric_error)
                .fold(error, f64::max),
            children,
        }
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

    /// `grid` with three levels of detail, its instances 10 m tall.
    fn lod_grid(triangles: &[usize]) -> (Vec<f64>, Vec<f64>, Vec<f64>, QuadNode) {
        let (lng, lat, rank, _) = grid();
        let (size, extent) = (vec![10.0; lng.len()], vec![12.0; lng.len()]);
        let tree = LodTree {
            lng: &lng,
            lat: &lat,
            rank: &rank,
            size: &size,
            extent: &extent,
            triangles,
            max_per_node: 300,
        };
        let root = tree.build(root_bounds(&lng, &lat));
        (lng, lat, rank, root)
    }

    const TRIANGLES: [usize; 3] = [40_000, 8_000, 1_000];

    #[test]
    fn with_lods_the_leaves_draw_every_instance_once_with_the_finest_level() {
        let (lng, _, _, root) = lod_grid(&TRIANGLES);
        let mut drawn = Vec::new();
        for leaf in nodes(&root).iter().filter(|n| n.children.is_empty()) {
            assert_eq!((leaf.lod, leaf.geometric_error), (0, 0.0));
            drawn.extend(leaf.content.clone());
        }
        drawn.sort_unstable();
        assert_eq!(drawn, (0..lng.len()).collect::<Vec<_>>());
    }

    #[test]
    fn with_lods_the_children_of_a_node_draw_its_instances_again() {
        // `REPLACE` refinement: an instance the children left out would
        // vanish as the camera comes closer.
        let (_, _, _, root) = lod_grid(&TRIANGLES);
        for n in nodes(&root).iter().filter(|n| !n.children.is_empty()) {
            let below: Vec<usize> = n.children.iter().flat_map(|c| c.content.clone()).collect();
            assert!(
                n.content.iter().all(|i| below.contains(i)),
                "level {}",
                n.level
            );
        }
    }

    #[test]
    fn with_lods_a_model_gets_finer_only_once_every_instance_is_drawn() {
        let (_, _, _, root) = lod_grid(&TRIANGLES);
        assert_eq!(root.lod, 2, "the root draws the coarsest level");
        assert!(root.content.len() == 300 && root.subtree.len() == 2500);
        for n in nodes(&root) {
            if n.content.len() < n.subtree.len() {
                assert_eq!(n.lod, 2, "level {}", n.level);
            }
            for c in &n.children {
                assert!(c.lod == n.lod || c.lod + 1 == n.lod);
                assert!(c.geometric_error <= n.geometric_error);
            }
            assert!(
                n.lod == 2 || n.content.len() * TRIANGLES[n.lod] <= MAX_TILE_TRIANGLES,
                "{} instances at level of detail {}",
                n.content.len(),
                n.lod
            );
        }
    }

    #[test]
    fn a_level_of_detail_switches_where_the_scatter_layer_switches_it() {
        let (_, _, _, root) = lod_grid(&TRIANGLES);
        for n in nodes(&root)
            .iter()
            .filter(|n| n.lod > 0 && n.content.len() == n.subtree.len())
        {
            // Pixels per meter at which the tile's error reaches `maxSse` 8,
            // then the height of its 10 m instances in pixels.
            let pixels = 8.0 / n.geometric_error * 10.0;
            // 40,000 and 8,000 triangles at 0.25 a square pixel.
            let expected = if n.lod == 1 { 400.0 } else { 178.885 };
            assert!((pixels - expected).abs() < 0.01, "{pixels} px");
        }
    }

    #[test]
    fn levels_take_over_at_the_heights_of_the_scatter_layer() {
        // Run against `levelEdges` too (scatterSort.test.ts).
        let table: serde_json::Value =
            serde_json::from_str(include_str!("level_edge_cases.json")).unwrap();
        for case in table.as_array().unwrap() {
            let triangles: Vec<usize> = serde_json::from_value(case["triangles"].clone()).unwrap();
            let expected: Vec<f64> = serde_json::from_value(case["edges"].clone()).unwrap();
            let edges = level_edges(&triangles);
            assert_eq!(edges.len(), expected.len());
            for (edge, expected) in edges.iter().zip(&expected) {
                assert!((edge - expected).abs() < 1e-3, "{triangles:?}: {edges:?}");
            }
        }
    }

    #[test]
    fn with_lods_an_instance_on_the_border_of_two_tiles_is_drawn_once() {
        // 5 x 5 instances, on the borders of the quadrants and theirs.
        let lng: Vec<f64> = (0..25).map(|i| f64::from(i % 5) * 0.25).collect();
        let lat: Vec<f64> = (0..25).map(|i| f64::from(i / 5) * 0.25).collect();
        let rank: Vec<f64> = (0..25).map(f64::from).collect();
        let tree = LodTree {
            lng: &lng,
            lat: &lat,
            rank: &rank,
            size: &[1.0; 25],
            extent: &[1.0; 25],
            triangles: &[900_000, 1_000],
            max_per_node: 4,
        };
        let root = tree.build([0.0, 0.0, 2.0, 2.0]);
        let mut drawn: Vec<usize> = nodes(&root)
            .iter()
            .filter(|n| n.children.is_empty())
            .flat_map(|n| n.content.clone())
            .collect();
        drawn.sort_unstable();
        assert_eq!(drawn, (0..25).collect::<Vec<_>>());
    }

    #[test]
    fn with_lods_a_tile_that_leaves_instances_out_has_their_spacing_as_error() {
        let (lng, lat, rank, _) = grid();
        let bounds = root_bounds(&lng, &lat);
        let small = vec![0.001; lng.len()];
        let root = LodTree {
            lng: &lng,
            lat: &lat,
            rank: &rank,
            size: &small,
            extent: &small,
            triangles: &[900, 100],
            max_per_node: 300,
        }
        .build(bounds);
        // 300 instances on 500 x 500 m: one per 29 x 29 m.
        assert!(
            (28.0..30.0).contains(&root.geometric_error),
            "{}",
            root.geometric_error
        );
    }

    #[test]
    fn with_lods_one_tall_instance_does_not_keep_a_tile_whole() {
        // 900 shrubs on 60 x 60 m and one tree as wide as the area.
        let (mut lng, mut lat) = (Vec::new(), Vec::new());
        for i in 0..900 {
            lng.push(f64::from(i % 30) * 1.8e-5);
            lat.push(f64::from(i / 30) * 1.8e-5);
        }
        let mut extent = vec![1.0; 900];
        extent[450] = 60.0;
        let tree = LodTree {
            lng: &lng,
            lat: &lat,
            rank: &vec![0.0; 900],
            size: &extent,
            extent: &extent,
            triangles: &[150_000, 1_000],
            max_per_node: 4096,
        };
        let root = tree.build(root_bounds(&lng, &lat));
        for n in nodes(&root).iter().filter(|n| n.lod == 0) {
            assert!(n.content.len() * 150_000 <= MAX_TILE_TRIANGLES);
        }
    }

    #[test]
    fn with_lods_a_tile_that_cannot_get_lighter_is_not_split() {
        // One instance of a model past the budget, and two at one place.
        for count in [1, 2] {
            let (at, rank) = (vec![35.0; count], vec![0.0; count]);
            let tree = LodTree {
                lng: &at,
                lat: &at,
                rank: &rank,
                size: &vec![10.0; count],
                extent: &vec![12.0; count],
                triangles: &[5_000_000, 1_000],
                max_per_node: 300,
            };
            let root = tree.build([34.99, 34.99, 35.01, 35.01]);
            let depth = nodes(&root).iter().map(|n| n.level).max();
            assert!(
                depth <= Some(if count == 1 { 1 } else { 12 }),
                "{count} instances: {depth:?} levels"
            );
        }
    }
}
