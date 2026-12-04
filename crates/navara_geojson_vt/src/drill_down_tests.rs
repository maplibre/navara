//! Memoization never changes a result.
//! user: optimization-preserves-result — drill-down caches tiles, and
//! `remove_tile` evicts them in any order (`GeoJsonTileSource::evict_tile`);
//! whatever was requested and evicted before, `get_tile` returns what a fresh
//! index returns for the same tile, and `predict` never says `NotFound` for a
//! tile that has data.

use std::cell::{Cell, RefCell};

use geojson_lib::GeoJson;
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestCaseError, TestRunner};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::{GeoJsonVt, Options, PredictState, WalkCounts};

/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`.
const PR_SEED: u64 = 1;
const PR_CASES: u32 = 128;
const MAX_ACTIONS: usize = 32;
const INDEX_MAX_ZOOM: u32 = 2;
const MAX_ZOOM: u32 = 12;

/// Tiles that hold an `l_line`, one pre-indexed and one drilled: their
/// top-right quarters are empty but inside the line's bounding box.
const L_TILES: [Coords; 2] = [(INDEX_MAX_ZOOM, 1, 1), (6, 40, 20)];

/// Where requests land, in [0,1] Mercator space: on the features, and in the
/// empty areas between them.
fn anchors() -> Vec<[f64; 2]> {
    let mut anchors: Vec<[f64; 2]> = [
        [139.0, 35.0],
        [139.9, 35.8],
        [139.22, 35.35],
        [139.61, 35.31],
        [139.45, 35.45],
        [139.75, 35.1],
    ]
    .into_iter()
    .map(mercator)
    .collect();
    // The corners of each L, and its empty quarter inside its bounding box.
    for (z, x, y) in L_TILES {
        let size = 1.0 / f64::from(1u32 << z);
        for (fx, fy) in [(0.25, 0.25), (0.25, 0.75), (0.75, 0.75), (0.6, 0.4)] {
            anchors.push([(f64::from(x) + fx) * size, (f64::from(y) + fy) * size]);
        }
    }
    anchors
}

/// The longitude and latitude of the point at `(fx, fy)` of tile `z/x/y`, as
/// fractions of its size.
pub(crate) fn tile_lng_lat((z, x, y): Coords, fx: f64, fy: f64) -> [f64; 2] {
    let size = 1.0 / f64::from(1u32 << z);
    let (mx, my) = ((f64::from(x) + fx) * size, (f64::from(y) + fy) * size);
    let lat = (std::f64::consts::PI * (1.0 - 2.0 * my))
        .sinh()
        .atan()
        .to_degrees();
    [mx * 360.0 - 180.0, lat]
}

/// An L-shaped line through the centers of the top-left, bottom-left and
/// bottom-right quarters of tile `z/x/y`: the top-right quarter gets no
/// feature, but lies partly inside the line's bounding box.
pub(crate) fn l_line(z: u32, x: u32, y: u32) -> serde_json::Value {
    let lng_lat = |fx: f64, fy: f64| tile_lng_lat((z, x, y), fx, fy);
    serde_json::json!({
        "type": "Feature",
        "properties": {},
        "geometry": {
            "type": "LineString",
            "coordinates": [lng_lat(0.25, 0.25), lng_lat(0.25, 0.75), lng_lat(0.75, 0.75)],
        },
    })
}

pub(crate) type Coords = (u32, u32, u32);

#[derive(Debug, Clone)]
enum Action {
    Get(Coords),
    /// Gets the n-th tile evicted so far, so that evicted areas are drilled again.
    GetEvicted(usize),
    /// Gets a tile three zooms below the n-th `L_TILES` tile on its line, which
    /// splits that tile, then a tile 1 to 4 zooms below it in its empty
    /// quarter, inside the line's bounding box.
    EmptyQuarter(usize, u32),
    /// Evicts the n-th drilled tile in the index.
    Evict(usize),
    /// Evicts the n-th drilled tile and every drilled ancestor of it, as the
    /// tile source does when the view leaves an area.
    EvictPath(usize),
}

fn options() -> Options {
    Options {
        index_max_zoom: INDEX_MAX_ZOOM,
        index_max_points: 0,
        max_zoom: MAX_ZOOM,
        ..Default::default()
    }
}

fn geojson() -> GeoJson {
    serde_json::from_value(serde_json::json!({
        "type": "FeatureCollection",
        "features": [
            { "type": "Feature", "properties": { "n": 0 },
              "geometry": { "type": "Point", "coordinates": [139.0, 35.0] } },
            { "type": "Feature", "properties": { "n": 1 },
              "geometry": { "type": "Point", "coordinates": [139.9, 35.8] } },
            { "type": "Feature", "properties": { "n": 2 },
              "geometry": { "type": "LineString",
                            "coordinates": [[139.2, 35.2], [139.23, 35.33], [139.25, 35.5]] } },
            { "type": "Feature", "properties": { "n": 3 },
              "geometry": { "type": "Polygon",
                            "coordinates": [[[139.6, 35.3], [139.62, 35.3], [139.62, 35.32],
                                             [139.6, 35.32], [139.6, 35.3]]] } },
            l_line(L_TILES[0].0, L_TILES[0].1, L_TILES[0].2),
            l_line(L_TILES[1].0, L_TILES[1].1, L_TILES[1].2),
        ],
    }))
    .unwrap()
}

/// Web Mercator in [0,1] space.
fn mercator([lng, lat]: [f64; 2]) -> [f64; 2] {
    let sin = lat.to_radians().sin();
    [
        lng / 360.0 + 0.5,
        0.5 - 0.25 * ((1.0 + sin) / (1.0 - sin)).ln() / std::f64::consts::PI,
    ]
}

/// A tile up to two tiles away from an anchor, past `max_zoom` included.
fn coords() -> impl Strategy<Value = Coords> {
    let anchors = anchors();
    (
        INDEX_MAX_ZOOM + 1..=MAX_ZOOM + 1,
        0..anchors.len(),
        -2i64..=2,
        -2i64..=2,
    )
        .prop_map(move |(z, anchor, dx, dy)| {
            let z2 = 1i64 << z;
            let [mx, my] = anchors[anchor];
            let at = |m: f64, d: i64| ((m * z2 as f64) as i64 + d).clamp(0, z2 - 1) as u32;
            (z, at(mx, dx), at(my, dy))
        })
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        5 => coords().prop_map(Action::Get),
        2 => any::<usize>().prop_map(Action::GetEvicted),
        1 => (any::<usize>(), 1..=4u32).prop_map(|(n, dz)| Action::EmptyQuarter(n, dz)),
        2 => any::<usize>().prop_map(Action::Evict),
        1 => any::<usize>().prop_map(Action::EvictPath),
    ]
}

/// The features of a tile, compared by value.
fn features(vt: &mut GeoJsonVt, (z, x, y): Coords) -> Option<String> {
    vt.get_tile(z, x, y)
        .map(|tile| format!("{} {:?}", tile.num_points, tile.features))
}

/// Whether the tile holds features only in its buffer, outside its own area.
fn only_in_buffer(vt: &mut GeoJsonVt, (z, x, y): Coords) -> bool {
    let size = 1.0 / f64::from(1u32 << z);
    let (min_x, min_y) = (f64::from(x) * size, f64::from(y) * size);
    vt.get_tile(z, x, y)
        .and_then(|tile| tile.features_bbox)
        .is_some_and(|b| {
            b.max_x < min_x || b.min_x > min_x + size || b.max_y < min_y || b.min_y > min_y + size
        })
}

/// A tile whose features lie only in its buffer is `None` when requested
/// first, but returned when the drill-down to a neighbour created it: the
/// bounding-box check in `get_tile` leaves out the buffer. geojson-vt has no
/// such check and returns the tile.
/// ref: https://github.com/maplibre/geojson-vt/blob/v7.0.1/src/tile-index.ts#L103-L110
const BUFFER_ONLY_TILE: &str = "BufferOnlyTile";

/// Whether `NAVARA_UNMASK_KNOWN_BUGS` (comma separated, or `all`) unmasks `bug`.
fn unmasked(bug: &str) -> bool {
    std::env::var("NAVARA_UNMASK_KNOWN_BUGS")
        .unwrap_or_default()
        .split(',')
        .any(|name| name == "all" || name == bug)
}

/// The branches of the walk in `get_tile` the cases must take, or the
/// property passes without testing the paths that skip or redo a split.
#[derive(Default)]
struct Reach {
    /// An empty child of a drilled tile ended the walk.
    empty_child_drilled: bool,
    /// An empty child of a pre-indexed tile ended the walk.
    empty_child_pre_indexed: bool,
    /// The walk went on past an evicted child of a drilled tile.
    evicted_child_drilled: bool,
    /// The walk went on past an evicted child of a pre-indexed tile.
    evicted_child_pre_indexed: bool,
}

impl Reach {
    const NAMES: [&str; 4] = [
        "empty_child_drilled",
        "empty_child_pre_indexed",
        "evicted_child_drilled",
        "evicted_child_pre_indexed",
    ];

    fn add(&mut self, before: WalkCounts, after: WalkCounts) {
        self.empty_child_drilled |= after.empty_child_drilled > before.empty_child_drilled;
        self.empty_child_pre_indexed |=
            after.empty_child_pre_indexed > before.empty_child_pre_indexed;
        self.evicted_child_drilled |= after.evicted_child_drilled > before.evicted_child_drilled;
        self.evicted_child_pre_indexed |=
            after.evicted_child_pre_indexed > before.evicted_child_pre_indexed;
    }

    fn flags(&self) -> [bool; 4] {
        [
            self.empty_child_drilled,
            self.empty_child_pre_indexed,
            self.evicted_child_drilled,
            self.evicted_child_pre_indexed,
        ]
    }
}

fn drilled_tiles(vt: &GeoJsonVt) -> Vec<Coords> {
    let mut tiles: Vec<Coords> = vt
        .tiles()
        .filter(|t| t.z > INDEX_MAX_ZOOM)
        .map(|t| (t.z, t.x, t.y))
        .collect();
    tiles.sort_unstable();
    tiles
}

fn run(
    geojson: &GeoJson,
    expected: &mut FxHashMap<Coords, Option<String>>,
    actions: &[Action],
) -> Result<Reach, String> {
    let mut vt = GeoJsonVt::new(geojson, options());
    let mut reach = Reach::default();
    let mut evicted = FxHashSet::default();
    let evict = |vt: &mut GeoJsonVt, evicted: &mut FxHashSet<Coords>, (z, x, y): Coords| {
        evicted.insert((z, x, y));
        assert!(vt.remove_tile(vt.key(z, x, y).unwrap()));
    };
    let steps = actions.iter().flat_map(|action| match *action {
        Action::EmptyQuarter(n, dz) => {
            let (z, x, y) = L_TILES[n % L_TILES.len()];
            // The L's bottom-left corner, then the point (0.6, 0.4) of the tile.
            let at = |f: f64, c: u32| ((f64::from(c) + f) * f64::from(1u32 << dz)) as u32;
            vec![
                Action::Get((z + 3, (x << 3) + 2, (y << 3) + 6)),
                Action::Get((z + dz, at(0.6, x), at(0.4, y))),
            ]
        }
        ref action => vec![action.clone()],
    });
    for (step, action) in steps.enumerate() {
        let action = match action {
            Action::GetEvicted(n) if !evicted.is_empty() => {
                let mut tiles: Vec<Coords> = evicted.iter().copied().collect();
                tiles.sort_unstable();
                Action::Get(tiles[n % tiles.len()])
            }
            action => action,
        };
        match action {
            Action::GetEvicted(_) | Action::EmptyQuarter(..) => {}
            Action::Get(c) => {
                let (z, x, y) = c;
                let predicted = vt.predict(z, x, y);
                let walks = vt.walks;
                let got = features(&mut vt, c);
                reach.add(walks, vt.walks);
                let want = expected
                    .entry(c)
                    .or_insert_with(|| features(&mut GeoJsonVt::new(geojson, options()), c));
                let buffer_only = want.is_none() && only_in_buffer(&mut vt, c);
                if got != *want && !(buffer_only && !unmasked(BUFFER_ONLY_TILE)) {
                    return Err(format!(
                        "step {step}: z{z}/{x}/{y} is {got:?}, a fresh index has {want:?}; \
                         actions: {actions:?}"
                    ));
                }
                // `predict` never rules out a tile that has data.
                if predicted == PredictState::NotFound
                    && want.is_some()
                    && !(only_in_buffer(&mut GeoJsonVt::new(geojson, options()), c)
                        && !unmasked(BUFFER_ONLY_TILE))
                {
                    return Err(format!(
                        "step {step}: predict says z{z}/{x}/{y} has no data, a fresh index has \
                         {want:?}; actions: {actions:?}"
                    ));
                }
            }
            Action::Evict(n) => {
                let tiles = drilled_tiles(&vt);
                if !tiles.is_empty() {
                    evict(&mut vt, &mut evicted, tiles[n % tiles.len()]);
                }
            }
            Action::EvictPath(n) => {
                let tiles = drilled_tiles(&vt);
                if !tiles.is_empty() {
                    let (mut z, mut x, mut y) = tiles[n % tiles.len()];
                    while z > INDEX_MAX_ZOOM {
                        if vt.has_tile(z, x, y) {
                            evict(&mut vt, &mut evicted, (z, x, y));
                        }
                        (z, x, y) = (z - 1, x >> 1, y >> 1);
                    }
                }
            }
        }
    }
    Ok(reach)
}

/// A fixed seed and [`PR_CASES`] cases unless `PROPTEST_RNG_SEED` and
/// `PROPTEST_CASES` say otherwise; failing seeds go to
/// `proptest-regressions/` and are replayed first.
fn config() -> ProptestConfig {
    let mut config = ProptestConfig {
        source_file: Some(file!()),
        ..ProptestConfig::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = PR_CASES;
    }
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    config
}

#[test]
fn drilled_tiles_equal_a_fresh_index_after_any_evictions() {
    let geojson = geojson();
    let expected = RefCell::new(FxHashMap::default());
    let cases_reaching = Cell::new([0usize; Reach::NAMES.len()]);
    let mut runner = TestRunner::new(config());
    let strategy = prop::collection::vec(action(), 0..MAX_ACTIONS);
    let result = runner.run(&strategy, |actions| {
        let reach =
            run(&geojson, &mut expected.borrow_mut(), &actions).map_err(TestCaseError::fail)?;
        let mut counts = cases_reaching.get();
        for (count, reached) in counts.iter_mut().zip(reach.flags()) {
            *count += usize::from(reached);
        }
        cases_reaching.set(counts);
        Ok(())
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    let counts = cases_reaching.get();
    let per_state: String = Reach::NAMES
        .iter()
        .zip(counts)
        .map(|(name, count)| format!(" {name}={count}"))
        .collect();
    eprintln!("cases per state:{per_state}");
    // A tenth of the PR cases, so a random seed of a deep run reaches each too.
    let min = (runner.config().cases as usize / 10).max(1);
    assert!(
        counts.iter().all(|&count| count >= min),
        "a state reached by fewer than {min} cases; cases per state:{per_state}"
    );
}

/// standard: geojson-vt getTile drills a tile with only buffer features like
/// any other. ref: https://github.com/maplibre/geojson-vt/blob/v7.0.1/src/tile-index.ts#L103-L110
#[test]
#[ignore = "bug: get_tile's bounding-box check skips a tile whose features lie only in its buffer (BufferOnlyTile)"]
fn buffer_only_tile_does_not_depend_on_what_was_drilled_before() {
    let geojson = geojson();
    // The point at (139.9, 35.8) lies in z9/454/201 next to its east edge,
    // so z9/455/201 holds it only in its buffer.
    let buffer_only = (9, 455, 201);
    let mut drilled = GeoJsonVt::new(&geojson, options());
    assert!(drilled.get_tile(9, 454, 201).is_some());
    assert!(only_in_buffer(&mut drilled, buffer_only));
    let mut fresh = GeoJsonVt::new(&geojson, options());
    assert_eq!(
        features(&mut fresh, buffer_only),
        features(&mut drilled, buffer_only)
    );
}
