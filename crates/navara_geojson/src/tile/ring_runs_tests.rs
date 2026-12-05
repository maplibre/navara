//! Every edge of a polygon, where it lies inside the tiles, is drawn by the
//! draped boundary of some tile it was clipped into, and no tile draws
//! anything else in its own square: the edges the clip drew are gone, the
//! polygon's own stay, also on a tile's side. Both rules are checked: a
//! GeoJSON ring's, which knows the edges its clip drew, and a vector tile's,
//! which drops the edges parallel to an axis past a side, over tiles clipped
//! with a buffer of 64 and with none. A vector tile clipped with none keeps
//! the clip's edges on its sides: they are the polygon's as far as the tile
//! tells.

use navara_geojson_vt::{GeoJsonVt, Options, types::TileGeometry};
use navara_geometry::draped_ring_boundary_runs;
use navara_parser::geojson::GeoJson;
use proptest::prelude::*;

use super::geometry::draped_ring_runs;

/// The tiles' level: 4×4 tiles over the world.
const Z: u32 = 2;
const EXTENT: u32 = 4096;
const EPS: f64 = 1e-9;

#[derive(Debug, Clone, Copy)]
enum Rule {
    GeoJson,
    VectorTile,
}

/// A point of [0, 1] Web Mercator space as `[lng, lat]`.
fn lng_lat((x, y): (f64, f64)) -> [f64; 2] {
    let lat = (std::f64::consts::PI * (1. - 2. * y))
        .sinh()
        .atan()
        .to_degrees();
    [x * 360. - 180., lat]
}

/// A segment a tile `(x, y)` draws, from one point to another of [0, 1]
/// space.
type Segment = ((u32, u32), (f64, f64), (f64, f64));

/// The segments every tile's draped boundaries draw.
fn drawn(ring: &[(f64, f64)], buffer: u32, rule: Rule) -> Vec<Segment> {
    let mut coordinates: Vec<[f64; 2]> = ring.iter().copied().map(lng_lat).collect();
    coordinates.push(coordinates[0]);
    let geojson: GeoJson = serde_json::from_value(serde_json::json!({
        "type": "Feature",
        "properties": {},
        "geometry": { "type": "Polygon", "coordinates": [coordinates] },
    }))
    .unwrap();
    let options = Options {
        max_zoom: Z,
        index_max_zoom: Z,
        index_max_points: 0,
        tolerance: 0.,
        extent: EXTENT,
        buffer,
        ..Default::default()
    };
    let mut vt = GeoJsonVt::new(&geojson, options);
    let z2 = f64::from(1u32 << Z);
    let extent = f64::from(EXTENT);
    let mut segments = Vec::new();
    for x in 0..(1u32 << Z) {
        for y in 0..(1u32 << Z) {
            let Some(tile) = vt.get_tile(Z, x, y) else {
                continue;
            };
            let world = |p: [f64; 2]| {
                (
                    (f64::from(x) + p[0] / extent) / z2,
                    (f64::from(y) + p[1] / extent) / z2,
                )
            };
            for feature in &tile.features {
                let TileGeometry::Polygons(polygons) = &feature.geometry else {
                    continue;
                };
                for ring in polygons.iter().flatten() {
                    let runs = match rule {
                        Rule::GeoJson => draped_ring_runs(ring),
                        Rule::VectorTile => {
                            let n = navara_geometry::open_ring_len(&ring.points, |p| (p[0], p[1]));
                            draped_ring_boundary_runs(
                                ring.points[..n].iter().map(|p| (p[0], p[1])),
                                extent,
                            )
                        }
                    };
                    for run in runs {
                        for pair in run.windows(2) {
                            let (a, b) = (ring.points[pair[0]], ring.points[pair[1]]);
                            segments.push(((x, y), world(a), world(b)));
                        }
                    }
                }
            }
        }
    }
    segments
}

fn distance_to_segment(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let length = dx * dx + dy * dy;
    let t = if length == 0. {
        0.
    } else {
        (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / length).clamp(0., 1.)
    };
    (p.0 - a.0 - t * dx).hypot(p.1 - a.1 - t * dy)
}

/// Points along a segment, its ends left out.
fn samples(a: (f64, f64), b: (f64, f64)) -> impl Iterator<Item = (f64, f64)> {
    (1..20).map(move |i| {
        let t = f64::from(i) / 20.;
        (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t)
    })
}

/// Whether `p` lies in tile `(x, y)`'s square, its sides included or not.
fn in_tile(p: (f64, f64), (x, y): (u32, u32), sides: bool) -> bool {
    let z2 = f64::from(1u32 << Z);
    let (x0, y0) = (f64::from(x) / z2, f64::from(y) / z2);
    let margin = if sides { -EPS } else { EPS };
    p.0 > x0 + margin
        && p.0 < x0 + 1. / z2 - margin
        && p.1 > y0 + margin
        && p.1 < y0 + 1. / z2 - margin
}

fn check(ring: &[(f64, f64)], buffer: u32, rule: Rule) -> Result<(), TestCaseError> {
    let segments = drawn(ring, buffer, rule);
    let edges: Vec<_> = (0..ring.len())
        .map(|i| (ring[i], ring[(i + 1) % ring.len()]))
        .collect();
    for &(a, b) in &edges {
        for p in samples(a, b) {
            prop_assert!(
                segments
                    .iter()
                    .any(|&(_, s, e)| distance_to_segment(p, s, e) < EPS),
                "{rule:?} buffer {buffer}: no tile draws {p:?} of the edge {a:?} → {b:?}"
            );
        }
    }
    let sides = !matches!((rule, buffer), (Rule::VectorTile, 0));
    for &(tile, s, e) in &segments {
        for p in samples(s, e).filter(|&p| in_tile(p, tile, sides)) {
            prop_assert!(
                edges
                    .iter()
                    .any(|&(a, b)| distance_to_segment(p, a, b) < EPS),
                "{rule:?} buffer {buffer}: tile {tile:?} draws {p:?}, on no edge of the polygon"
            );
        }
    }
    Ok(())
}

/// A coordinate in [0.1, 0.9], on a tile's side a third of the time.
fn coordinate() -> impl Strategy<Value = f64> {
    prop_oneof![
        1 => (1u32..4).prop_map(|k| f64::from(k) / 4.),
        2 => 0.1..0.9f64,
    ]
}

/// A polygon whose edges run in every direction: its points sorted by angle
/// around their middle, so the ring does not cross itself.
fn star() -> impl Strategy<Value = Vec<(f64, f64)>> {
    prop::collection::vec((coordinate(), coordinate()), 3..9).prop_map(|mut points| {
        let n = points.len() as f64;
        let cx = points.iter().map(|p| p.0).sum::<f64>() / n;
        let cy = points.iter().map(|p| p.1).sum::<f64>() / n;
        points.sort_by(|a, b| {
            (a.1 - cy)
                .atan2(a.0 - cx)
                .total_cmp(&(b.1 - cy).atan2(b.0 - cx))
        });
        points.dedup();
        points
    })
}

/// A rectangle, its sides often on the tiles' sides and across whole tiles.
fn rectangle() -> impl Strategy<Value = Vec<(f64, f64)>> {
    (coordinate(), coordinate(), coordinate(), coordinate()).prop_filter_map(
        "a rectangle needs a width and a height",
        |(x0, x1, y0, y1)| {
            let (x0, x1) = (x0.min(x1), x0.max(x1));
            let (y0, y1) = (y0.min(y1), y0.max(y1));
            (x1 - x0 > 0.01 && y1 - y0 > 0.01).then(|| vec![(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
        },
    )
}

/// A star or a rectangle, wound either way.
fn polygon() -> impl Strategy<Value = Vec<(f64, f64)>> {
    (prop_oneof![star(), rectangle()], any::<bool>())
        .prop_map(|(mut ring, reverse)| {
            if reverse {
                ring.reverse();
            }
            ring
        })
        .prop_filter("a polygon has three points", |p| p.len() >= 3)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn geojson_rings_draw_every_edge_and_nothing_else(ring in polygon()) {
        for buffer in [0, 64, 1024] {
            check(&ring, buffer, Rule::GeoJson)?;
        }
    }

    #[test]
    fn vector_tile_rings_draw_every_edge_and_nothing_else(ring in polygon()) {
        for buffer in [0, 64] {
            check(&ring, buffer, Rule::VectorTile)?;
        }
    }
}
