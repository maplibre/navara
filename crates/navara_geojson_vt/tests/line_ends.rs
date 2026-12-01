//! Which ends of a tile's lines are ends of the original line, and which are
//! points where clipping cut it.

use geojson_lib::GeoJson;
use navara_geojson_vt::{
    GeoJsonVt, Options,
    types::{TileGeometry, TileLine},
};

fn index(coordinates: serde_json::Value) -> GeoJsonVt {
    let geojson: GeoJson = serde_json::from_value(serde_json::json!({
        "type": "Feature",
        "properties": {},
        "geometry": { "type": "LineString", "coordinates": coordinates }
    }))
    .unwrap();
    GeoJsonVt::new(&geojson, Options::default())
}

/// `(has_start, has_end)` of each line in a tile, in the tile's order.
fn line_ends(index: &mut GeoJsonVt, z: u32, x: u32, y: u32) -> Vec<(bool, bool)> {
    let Some(tile) = index.get_tile(z, x, y) else {
        return vec![];
    };
    tile.features
        .iter()
        .flat_map(|feature| match &feature.geometry {
            TileGeometry::Lines(lines) => lines
                .iter()
                .map(|line: &TileLine| (line.has_start, line.has_end))
                .collect(),
            _ => vec![],
        })
        .collect()
}

#[test]
fn an_end_on_a_tile_edge_is_the_lines_own_in_both_tiles() {
    // Ends on the prime meridian, the edge between the z1 tiles x = 0 and 1.
    let mut index = index(serde_json::json!([[-45.0, 10.0], [0.0, 10.0]]));
    assert_eq!(line_ends(&mut index, 1, 0, 0), [(true, true)]);
    // The east tile holds the end in its buffer, after a cut at the buffer's edge.
    assert_eq!(line_ends(&mut index, 1, 1, 0), [(false, true)]);
}

#[test]
fn an_end_in_a_neighbours_buffer_is_the_lines_own_there() {
    // Ends just east of the prime meridian, inside the z1 tile x = 1 and
    // within the buffer of x = 0.
    let mut index = index(serde_json::json!([[45.0, 10.0], [0.1, 10.0]]));
    assert_eq!(line_ends(&mut index, 1, 1, 0), [(true, true)]);
    assert_eq!(line_ends(&mut index, 1, 0, 0), [(false, true)]);
}

#[test]
fn a_line_crossing_a_tile_edge_has_no_end_at_the_cut() {
    let mut index = index(serde_json::json!([[-45.0, 10.0], [45.0, 10.0]]));
    assert_eq!(line_ends(&mut index, 1, 0, 0), [(true, false)]);
    assert_eq!(line_ends(&mut index, 1, 1, 0), [(false, true)]);
}

#[test]
fn a_line_crossing_the_antimeridian_has_no_end_at_the_seam() {
    let mut index = index(serde_json::json!([[170.0, 10.0], [190.0, 10.0]]));
    let mut ends = line_ends(&mut index, 0, 0, 0);
    ends.sort();
    assert_eq!(ends, [(false, true), (true, false)]);
}
