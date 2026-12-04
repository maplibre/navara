//! Shared helpers for polygon-ring closing.
//!
//! Every pipeline that derives boundary polylines or per-vertex points from
//! polygon rings needs the same two questions answered: "does this ring already
//! repeat its first vertex at the end?" and "close it if not". Keeping the
//! answers here (with a single tolerance) prevents the per-pipeline copies from
//! drifting apart.

use navara_math::EPSILON10;

/// Tolerance for deciding whether a ring's closing vertex coincides with its
/// first vertex. Matches the epsilon the geojson-vt clipper uses when closing
/// clipped rings, so a ring considered closed by the clipper is also considered
/// closed here.
pub const RING_CLOSE_EPSILON: f64 = EPSILON10;

/// Whether two ring endpoints coincide on x/y within [`RING_CLOSE_EPSILON`].
pub fn ring_endpoints_coincide(a: (f64, f64), b: (f64, f64)) -> bool {
    (a.0 - b.0).abs() <= RING_CLOSE_EPSILON && (a.1 - b.1).abs() <= RING_CLOSE_EPSILON
}

/// Whether a flat `[x, y, z, ...]` ring repeats its first vertex at the end
/// (compared on x/y within [`RING_CLOSE_EPSILON`]).
pub fn is_closed_flat_ring(ring: &[f64]) -> bool {
    if ring.len() < 6 {
        return false;
    }
    let last = ring.len() - 3;
    ring_endpoints_coincide((ring[0], ring[1]), (ring[last], ring[last + 1]))
}

/// Close an open flat `[x, y, z, ...]` ring in place by repeating its first
/// vertex. Sources like MVT `ClosePath` and clipped rings may omit the closing
/// duplicate; already-closed (or degenerate, < 2 vertex) rings are untouched.
pub fn close_flat_ring(ring: &mut Vec<f64>) {
    if ring.len() >= 6 && !is_closed_flat_ring(ring) {
        let (x, y, z) = (ring[0], ring[1], ring[2]);
        ring.extend([x, y, z]);
    }
}

/// Vertex count of a ring once its closing duplicate (the first vertex
/// repeated at the end, compared on x/y within [`RING_CLOSE_EPSILON`] via
/// `xy`) is stripped. Open, empty and degenerate (single-vertex) rings keep
/// their full length. Shared by every pipeline that needs run indices or
/// derived points over unique ring vertices, so the guard cannot drift
/// between them.
pub fn open_ring_len<T>(ring: &[T], xy: impl Fn(&T) -> (f64, f64)) -> usize {
    match (ring.first(), ring.last()) {
        (Some(first), Some(last))
            if ring.len() > 1 && ring_endpoints_coincide(xy(first), xy(last)) =>
        {
            ring.len() - 1
        }
        _ => ring.len(),
    }
}

/// Split a tile-space polygon ring into the vertex-index runs worth rendering
/// as boundary polylines, dropping edges introduced by tile clipping.
pub fn tile_ring_boundary_runs<I>(ring: I, extent: f64) -> Vec<Vec<usize>>
where
    I: IntoIterator<Item = (f64, f64)>,
{
    ring_runs_without(ring, |a, b| {
        (a.0 <= 0. && b.0 <= 0.)
            || (a.0 >= extent && b.0 >= extent)
            || (a.1 <= 0. && b.1 <= 0.)
            || (a.1 >= extent && b.1 >= extent)
    })
}

/// Split a tile-space polygon ring of a draped layer into the vertex-index
/// runs worth drawing as boundary polylines, dropping only the edges the
/// tile clip cut along its clip rectangle: edges parallel to an axis at or
/// past `lo` or `hi` on the other one (`-buffer` and `extent + buffer` when
/// the buffer is known). Unlike [`tile_ring_boundary_runs`], a real edge in
/// the buffer stays: the bake of a terrain tile draws only the vector tiles
/// over it, so the part of its stroke reaching into the tile must come from
/// this tile's copy.
pub fn draped_ring_boundary_runs<I>(ring: I, lo: f64, hi: f64) -> Vec<Vec<usize>>
where
    I: IntoIterator<Item = (f64, f64)>,
{
    let on_clip = |v: f64| v <= lo || v >= hi;
    ring_runs_without(ring, |a, b| {
        (a.0 == b.0 && on_clip(a.0)) || (a.1 == b.1 && on_clip(a.1))
    })
}

/// The vertex-index runs of a ring without the edges `cut` drops: one closed
/// run (its first index repeated at the end) when it drops none, else the
/// open runs between dropped edges.
fn ring_runs_without<I>(ring: I, cut: impl Fn((f64, f64), (f64, f64)) -> bool) -> Vec<Vec<usize>>
where
    I: IntoIterator<Item = (f64, f64)>,
{
    let clip_edge = cut;
    // Single pass over the vertices: kept[i] records whether edge i
    // (vertex i → i + 1, the last edge wrapping back to vertex 0) survives.
    let mut vertices = ring.into_iter();
    let Some(first) = vertices.next() else {
        return Vec::new();
    };
    let mut kept = Vec::with_capacity(vertices.size_hint().0 + 1);
    let mut prev = first;
    for v in vertices {
        kept.push(!clip_edge(prev, v));
        prev = v;
    }
    if kept.is_empty() {
        // A single vertex has no edges.
        return Vec::new();
    }
    kept.push(!clip_edge(prev, first));
    let n = kept.len();

    let Some(first_dropped) = kept.iter().position(|&k| !k) else {
        let mut run: Vec<usize> = (0..n).collect();
        run.push(0);
        return vec![run];
    };

    // Walk the edges starting right after a dropped edge so a kept run that
    // wraps around the ring start stays contiguous.
    let mut runs = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    for offset in 0..n {
        let e = (first_dropped + 1 + offset) % n;
        if kept[e] {
            if current.is_empty() {
                current.push(e);
            }
            current.push((e + 1) % n);
        } else if !current.is_empty() {
            runs.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        runs.push(current);
    }
    runs
}

#[cfg(test)]
mod test {
    use super::*;

    /// A draped ring loses only the edges along its clip rectangle, not a
    /// real edge in the buffer, which may reach into the tile.
    #[test]
    fn draped_runs_drop_only_the_edges_along_the_clip_rectangle() {
        // A square clipped at x = -64 (the clip line of a 64 buffer), with a
        // real slanted edge in the buffer between (-64, 20) and (-30, 10).
        let ring = [
            (-30., 10.),
            (100., 10.),
            (100., 100.),
            (-64., 100.),
            (-64., 20.),
        ];
        let runs = draped_ring_boundary_runs(ring, -64., 4096. + 64.);
        assert_eq!(runs, vec![vec![4, 0, 1, 2, 3]]);
        // The same edges for a 3D layer: everything left of the tile goes.
        assert_eq!(tile_ring_boundary_runs(ring, 4096.), vec![vec![0, 1, 2, 3]]);

        // A ring inside the clip rectangle is one closed run.
        let inside = [(0., 0.), (100., 0.), (100., 100.), (0., 100.)];
        let runs = draped_ring_boundary_runs(inside, -64., 4096. + 64.);
        assert_eq!(runs, vec![vec![0, 1, 2, 3, 0]]);

        // Clip edges past the far sides, on both axes.
        let corner = [
            (4000., 4000.),
            (4160., 4000.),
            (4160., 4160.),
            (4000., 4160.),
        ];
        let runs = draped_ring_boundary_runs(corner, -64., 4096. + 64.);
        assert_eq!(runs, vec![vec![3, 0, 1]]);
    }

    /// A 3D layer's ring loses every edge past one side of the tile; an
    /// edge reaching past it from inside stays.
    #[test]
    fn tile_runs_drop_the_edges_past_the_far_sides() {
        let east = [(4000., 10.), (4160., 10.), (4160., 100.), (4000., 100.)];
        assert_eq!(tile_ring_boundary_runs(east, 4096.), vec![vec![2, 3, 0, 1]]);
        let south = [(10., 4000.), (100., 4000.), (100., 4160.), (10., 4160.)];
        assert_eq!(
            tile_ring_boundary_runs(south, 4096.),
            vec![vec![3, 0, 1, 2]]
        );
    }

    #[test]
    fn open_ring_is_closed_in_place() {
        let mut ring = vec![0., 0., 0., 1., 0., 0., 1., 1., 0.];
        close_flat_ring(&mut ring);
        assert_eq!(ring.len(), 12);
        assert_eq!(&ring[9..], &[0., 0., 0.]);
    }

    #[test]
    fn closed_ring_is_untouched() {
        let mut ring = vec![0., 0., 0., 1., 0., 0., 1., 1., 0., 0., 0., 0.];
        close_flat_ring(&mut ring);
        assert_eq!(ring.len(), 12);
    }

    #[test]
    fn near_closed_ring_within_epsilon_counts_as_closed() {
        // A clipper-produced closing vertex may differ below the epsilon.
        let mut ring = vec![0., 0., 0., 1., 0., 0., 1., 1., 0., 1e-12, -1e-12, 0.];
        assert!(is_closed_flat_ring(&ring));
        close_flat_ring(&mut ring);
        assert_eq!(ring.len(), 12);
    }

    #[test]
    fn degenerate_ring_is_untouched() {
        let mut ring = vec![0., 0., 0.];
        close_flat_ring(&mut ring);
        assert_eq!(ring.len(), 3);
        assert!(!is_closed_flat_ring(&ring));
    }

    #[test]
    fn open_ring_len_strips_only_the_closing_duplicate() {
        let closed = [(0., 0.), (1., 0.), (1., 1.), (0., 0.)];
        assert_eq!(open_ring_len(&closed, |p| *p), 3);
        let open = [(0., 0.), (1., 0.), (1., 1.)];
        assert_eq!(open_ring_len(&open, |p| *p), 3);
        let empty: [(f64, f64); 0] = [];
        assert_eq!(open_ring_len(&empty, |p| *p), 0);
        let single = [(0., 0.)];
        assert_eq!(open_ring_len(&single, |p| *p), 1);
    }

    #[test]
    fn fully_inside_ring_keeps_one_closed_run() {
        let ring = [(10., 10.), (100., 10.), (100., 100.), (10., 100.)];
        let runs = tile_ring_boundary_runs(ring, 4096.);
        assert_eq!(runs, vec![vec![0, 1, 2, 3, 0]]);
    }

    #[test]
    fn clip_edge_along_tile_buffer_is_dropped() {
        // A polygon clipped on the left: vertices 3 and 0 sit in the buffer
        // zone (x = -64), so the closing edge between them is a clip artifact.
        let ring = [(-64., 10.), (100., 10.), (100., 100.), (-64., 100.)];
        let runs = tile_ring_boundary_runs(ring, 4096.);
        // One open run over the real boundary; the buffer-line edge is gone.
        assert_eq!(runs, vec![vec![0, 1, 2, 3]]);
    }

    #[test]
    fn ring_clipped_on_two_sides_yields_two_runs() {
        // Clipped left and right: two vertical clip edges drop, leaving the
        // top and bottom edges as separate open runs.
        let ring = [(-64., 10.), (4160., 10.), (4160., 100.), (-64., 100.)];
        let runs = tile_ring_boundary_runs(ring, 4096.);
        assert_eq!(runs.len(), 2);
        for run in &runs {
            assert_eq!(run.len(), 2);
        }
    }

    #[test]
    fn clip_edge_exactly_on_tile_border_is_dropped() {
        // A buffer-less tileset (e.g. tippecanoe --buffer=0) clamps clipped
        // vertices exactly onto the tile border; the border-coincident closing
        // edge is a clip artifact, not a polygon boundary.
        let ring = [(0., 10.), (100., 10.), (100., 100.), (0., 100.)];
        let runs = tile_ring_boundary_runs(ring, 4096.);
        assert_eq!(runs, vec![vec![0, 1, 2, 3]]);
    }

    #[test]
    fn ring_entirely_in_buffer_yields_no_runs() {
        let ring = [(-64., 10.), (-10., 10.), (-10., 100.), (-64., 100.)];
        let runs = tile_ring_boundary_runs(ring, 4096.);
        assert!(runs.is_empty());
    }
}
