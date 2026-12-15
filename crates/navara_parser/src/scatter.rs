//! A world-anchored pattern of instance positions (trees, rocks, props), sampled per vector tile.
//!
//! The world is cut into a grid of *fine cells*, `2^-K` of the Web Mercator
//! square each, with `K` set by the density so that a fine cell holds at most
//! one instance. Each fine cell holds one candidate at a fixed jittered position,
//! kept with the probability that turns the cell's ground area into the asked
//! density (a Mercator cell shrinks on the ground with `cos(lat)`).
//!
//! Coarser levels nest: of each 2×2 block of level `l - 1` cells, one
//! (picked by a hash of the block) carries on to level `l`. A level-`m` cell
//! therefore holds exactly one candidate, and the candidates of level `m` are
//! a subset of those of level `m - 1`. A tile samples the level whose cells
//! make at most `max_per_tile` candidates, so a coarser tile draws an even
//! subset of what its children draw, and zooming in only adds instances.
//!
//! Along lines ([`LineRows`]) the grid is one of lines on the ground: parallels
//! `spacing` meters apart, and meridians `spacing` meters apart in latitude
//! bands. A line segment going more north–south than east–west holds an
//! instance where it crosses a parallel, the others where they cross a
//! meridian, so a straight line holds an even row whose instances stay put
//! however tiles clip it. Coarser levels keep every second crossing, then
//! every fourth, and so on.

/// Earth's circumference along the equator in Web Mercator meters.
const WORLD_METERS: f64 = 40_075_016.686;

/// Finest level used, whatever the density: cells of 2.4 cm at the equator.
const MAX_LEVEL: u32 = 30;

/// How instances are sampled for one tile.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ScatterPattern {
    /// Instances per hectare.
    pub density: f32,
    /// Most candidates one tile samples.
    pub max_per_tile: u32,
    /// The tile drawn, `[z, x, y]`, when it is finer than the tile parsed: a
    /// tile past the source's `maxZoom` parses its ancestor's data and keeps
    /// only its own part, sampled at its own zoom.
    #[serde(default)]
    pub target: Option<[u32; 3]>,
    /// Heading of every instance in degrees clockwise, from north (from the
    /// line's direction along lines); `None` for a stable random one.
    #[serde(default)]
    pub heading: Option<f32>,
}

/// How instances are placed along lines.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct LineRows {
    /// Ground meters between neighbouring instances of a row.
    pub spacing: f32,
    /// The rows, in ground meters right of the line's direction (left when
    /// negative). An instance of a left row is turned half a turn, so it
    /// faces the line as its twin on the right does.
    pub offsets: Vec<f32>,
}

/// One instance of a tile.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScatteredInstance {
    /// Position in tile units.
    pub x: f64,
    pub y: f64,
    /// Heading in degrees clockwise from north, stable for the instance.
    pub bearing: f32,
    /// Ground meters per screen pixel past which the instance is not drawn: where
    /// the instances of its level, the coarsest zoom whose tiles hold it, come
    /// closer than [`FADE_OUT_SPACING_PX`] on screen.
    pub fade_out_mpp: f32,
    /// The instance's own stable random number, for picking its model.
    pub seed: u64,
}

/// On-screen spacing in pixels below which a level's instances are faded out.
/// With the default `maxSse` a vector tile stays drawn while it spans about
/// 512 to 1024 pixels (measured), so its finest instances, 1/64 of it apart at
/// 4096 a tile, are 8 to 16 pixels apart: they arrive faded out, and are
/// drawn in full by the time the tile splits and its children's instances arrive
/// at 8.
pub const FADE_OUT_SPACING_PX: f64 = 8.0;

fn mix(mut h: u64) -> u64 {
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^ (h >> 33)
}

/// A hash of a cell at a level, with a salt for independent draws.
fn cell_hash(level: u32, i: u64, j: u64, salt: u64) -> u64 {
    mix(mix(mix(i ^ (u64::from(level) << 58) ^ salt) ^ j) ^ salt.rotate_left(17))
}

fn unit(h: u64) -> f64 {
    (h >> 11) as f64 / (1u64 << 53) as f64
}

/// Which model of a mixed scatter each instance draws (`ScatterMaterial::models`).
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ModelRule {
    /// The path of the feature property whose value chooses among the
    /// models (see `path_text` in `mvt::parse`); `None` to pick by weight
    /// alone.
    pub property: Option<Vec<String>>,
    /// The models, in the material's order: an instance's model is its index.
    pub models: Vec<ModelChoice>,
}

/// One model of a [`ModelRule`].
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ModelChoice {
    /// Share of the instances among the models a feature may hold.
    pub weight: f32,
    /// Property values of the features it grows in; empty for every feature.
    pub values: Vec<String>,
}

impl ModelRule {
    /// The rule of a scatter material's `models` and `model_property`, which
    /// the engine and the tileset tool both apply. `None` when there is no
    /// choice to make, one model (or only `url`) and no property: every
    /// instance draws model 0. With a property, `models` alone are chosen
    /// among: with none, no instance is drawn.
    pub fn of_scatter(models: Vec<ModelChoice>, property: Option<Vec<String>>) -> Option<Self> {
        (models.len() > 1 || property.is_some()).then_some(Self { property, models })
    }

    /// The model of an instance of random number `seed` in a feature whose
    /// property is `value`: among the models listing the value (or listing
    /// none), one picked by the instance's own stable random number in proportion
    /// to their weights. `None` when no model may be placed there: the instance is
    /// not drawn.
    pub fn pick(&self, value: Option<&str>, seed: u64) -> Option<u8> {
        let grows = |s: &ModelChoice| s.grows_in(value);
        let total: f32 = self
            .models
            .iter()
            .filter(|s| grows(s))
            .map(|s| s.weight)
            .sum();
        if total <= 0.0 {
            return None;
        }
        let target = unit(mix(seed ^ MODEL_SALT)) as f32 * total;
        let mut sum = 0.0;
        let mut last = None;
        for (k, s) in self.models.iter().enumerate().filter(|(_, s)| grows(s)) {
            sum += s.weight;
            last = Some(k as u8);
            if target < sum {
                return last;
            }
        }
        last
    }
}

impl ModelRule {
    /// Whether any model may be placed in a feature whose property is `value`.
    /// When none may, the feature has no instances, so it need not be scattered.
    pub fn grows_any(&self, value: Option<&str>) -> bool {
        self.models.iter().any(|s| s.grows_in(value))
    }
}

impl ModelChoice {
    fn grows_in(&self, value: Option<&str>) -> bool {
        self.weight > 0.0
            && (self.values.is_empty() || value.is_some_and(|v| self.values.iter().any(|w| w == v)))
    }
}

const MODEL_SALT: u64 = 0x05ee_d5be_c1e5_0000;

/// An instance's heading as sent to the renderer, carrying its model in whole
/// turns: `bearing + 360 × model`. Whole turns do not turn the instance; the
/// renderer reads the model back as `floor(heading / 360)`. A bearing just
/// below 360 can round the f32 sum up to the next whole turn, which would
/// read as the next model: the sum then stays just below that turn.
pub fn heading_with_model(bearing: f32, model: u8) -> f32 {
    let next_turn = 360.0 * (f32::from(model) + 1.0);
    let heading = bearing + 360.0 * f32::from(model);
    if heading >= next_turn {
        next_turn.next_down()
    } else {
        heading
    }
}

/// A stable random number for a position, from the bits of its coordinates.
pub fn seed_at(x: f64, y: f64) -> u64 {
    mix(x.to_bits() ^ mix(y.to_bits()))
}

/// A number in `[0, 1)` drawn from `seed`, independent of the draws with
/// other `salt`s.
pub fn unit_draw(seed: u64, salt: u64) -> f64 {
    unit(mix(seed ^ salt))
}

/// A stable heading in degrees for a position, from the bits of its
/// coordinates.
pub fn bearing_at(x: f64, y: f64) -> f32 {
    turn_degrees(unit(seed_at(x, y)) * 360.0)
}

/// `degrees` wrapped into `[0, 360)` as an `f32`. Wrapped after the cast too:
/// a value just below 360 rounds up to `360.0` in `f32`, which the renderer
/// would read as the next model (see [`heading_with_model`]).
fn turn_degrees(degrees: f64) -> f32 {
    let d = degrees.rem_euclid(360.0) as f32;
    if d >= 360.0 { 0.0 } else { d }
}

/// How far a fixed heading is jittered, in degrees: too little to see, but
/// enough to give each instance its own size, which the renderer draws from
/// the heading's bits.
const HEADING_JITTER: f64 = 0.01;

/// Mean radius of the sphere Web Mercator is drawn on, in meters.
const EARTH_RADIUS: f64 = WORLD_METERS / std::f64::consts::TAU;

/// Height of the latitude bands whose meridians are `spacing` apart.
const BAND_RADIANS: f64 = 0.25 * std::f64::consts::PI / 180.0;

/// Coarsest level of an instance along a line: past it, the instance stays.
const LINE_MAX_LEVEL: u32 = 30;

/// Instances along a line closer than this share of `spacing` (where two
/// grids meet: at a bend between the two directions, or at a band's edge)
/// keep only the one of the coarser level.
const MIN_GAP: f64 = 0.5;

/// Neighbours checked on either side for [`MIN_GAP`]: a line rarely turns
/// back on itself within a few instances.
const GAP_WINDOW: usize = 4;

fn latitude(gy: f64) -> f64 {
    (std::f64::consts::PI * (1.0 - 2.0 * gy)).sinh().atan()
}

fn mercator_y(lat: f64) -> f64 {
    (1.0 - lat.tan().asinh() / std::f64::consts::PI) / 2.0
}

/// A crossing of a line with the grid of [`LineRows`], before rows.
struct Crossing {
    /// World position, as a fraction of the Mercator square.
    gx: f64,
    gy: f64,
    /// The line's direction there, in the same frame (y south).
    dir: (f64, f64),
    level: u32,
    hash: u64,
}

impl Crossing {
    /// Ground meters to `other`, close by.
    fn distance(&self, other: &Crossing) -> f64 {
        let lat = latitude(self.gy);
        let east = (other.gx - self.gx) * WORLD_METERS * lat.cos();
        let north = (latitude(other.gy) - lat) * EARTH_RADIUS;
        east.hypot(north)
    }

    fn outranks(&self, other: &Crossing) -> bool {
        (self.level, self.hash) > (other.level, other.hash)
    }
}

impl ScatterPattern {
    /// The fine level `K`: the coarsest whose cells at the equator are small
    /// enough to hold the density at one instance per cell.
    pub fn fine_level(&self) -> u32 {
        let per_square_meter = f64::from(self.density.max(0.0)) / 10_000.0;
        let cells = WORLD_METERS * per_square_meter.sqrt();
        (cells.log2().ceil().max(0.0) as u32).min(MAX_LEVEL)
    }

    /// Levels of cells per tile side a tile may sample: at most
    /// `max_per_tile` cells in all.
    fn per_side_bits(&self) -> u32 {
        (f64::from(self.max_per_tile.max(1)).log2() / 2.0).floor() as u32
    }

    /// The coarsest zoom whose tiles draw every instance: past it, a tile draws
    /// what its parent draws.
    pub fn full_detail_zoom(&self) -> u32 {
        self.fine_level().saturating_sub(self.per_side_bits())
    }

    /// The drawn tile's part of the parsed tile `z/x/y`, in its tile units,
    /// `[x0, y0, x1, y1]`.
    pub fn drawn_rect(&self, (z, tile_x, tile_y): (u32, u32, u32), extent: f64) -> [f64; 4] {
        let Some([tz, tx, ty]) = self.target else {
            return [0.0, 0.0, extent, extent];
        };
        let scale = 2f64.powi(tz as i32 - z as i32);
        let x0 = (f64::from(tx) / scale - f64::from(tile_x)) * extent;
        let y0 = (f64::from(ty) / scale - f64::from(tile_y)) * extent;
        [x0, y0, x0 + extent / scale, y0 + extent / scale]
    }

    /// The heading of an instance in degrees: [`Self::heading`] from `base`
    /// (north `0`, or the line's direction) when set, with a jitter too small
    /// to see; else `random` (in `[0, 1)`) of a turn.
    fn heading_from(&self, base: f64, random: f64) -> f32 {
        match self.heading {
            Some(heading) => turn_degrees(base + f64::from(heading) + HEADING_JITTER * random),
            None => turn_degrees(random * 360.0),
        }
    }

    /// The heading of the instance at a point feature, from its position.
    pub fn heading_at(&self, x: f64, y: f64) -> f32 {
        let random = bearing_at(x, y);
        match self.heading {
            Some(_) => self.heading_from(0.0, f64::from(random) / 360.0),
            None => random,
        }
    }

    /// The drawn tile, `[z, x, y]`: [`Self::target`] if set, else the parsed one.
    fn drawn_tile(&self, (z, x, y): (u32, u32, u32)) -> [u32; 3] {
        self.target.unwrap_or([z, x, y])
    }

    /// The coarsest zoom whose tiles draw every instance along lines `spacing`
    /// apart, at the equator (sooner toward the poles).
    pub fn full_detail_zoom_along(&self, spacing: f32) -> u32 {
        let per_tile = 2f64.powi(self.per_side_bits() as i32) * f64::from(spacing.max(1e-3));
        (WORLD_METERS / per_tile).log2().ceil().max(0.0) as u32
    }

    /// The instances along the line `verts` (in units of the parsed tile
    /// `z/x/y`, `extent` wide) that fall in the drawn tile: [`Self::target`]
    /// if set, else the parsed tile itself.
    ///
    /// A tile samples the level whose instances along a straight line are at
    /// least `1 / √max_per_tile` of the tile apart. A line clipped by the tile
    /// is still walked in the tile's buffer, so an instance there can stand
    /// back for a coarser one across the edge, as it does in the neighbour.
    pub fn instances_along(
        &self,
        tile: (u32, u32, u32),
        extent: f64,
        rows: &LineRows,
        verts: &[(f64, f64)],
        emit: impl FnMut(ScatteredInstance),
    ) {
        self.instances_along_in(tile, extent, rows, verts, true, emit);
    }

    /// [`Self::instances_along`], walking only the part of the line near the
    /// tile when `clip` is set, else all of it.
    fn instances_along_in(
        &self,
        (z, tile_x, tile_y): (u32, u32, u32),
        extent: f64,
        rows: &LineRows,
        verts: &[(f64, f64)],
        clip: bool,
        mut emit: impl FnMut(ScatteredInstance),
    ) {
        let spacing = f64::from(rows.spacing);
        if spacing.is_nan() || spacing <= 0.0 || rows.offsets.is_empty() || self.max_per_tile == 0 {
            return;
        }
        let [dz, dx, dy] = self.drawn_tile((z, tile_x, tile_y));
        let lat_center = latitude((f64::from(dy) + 0.5) / 2f64.powi(dz as i32));
        let tile_meters = WORLD_METERS * lat_center.cos() / 2f64.powi(dz as i32);
        let apart = tile_meters / 2f64.powi(self.per_side_bits() as i32);
        let m = ((apart / spacing).log2().ceil().max(0.0) as u32).min(LINE_MAX_LEVEL);
        let world_per_unit = 1.0 / (extent * 2f64.powi(z as i32));
        let to_world = |(x, y): (f64, f64)| {
            (
                (f64::from(tile_x) * extent + x) * world_per_unit,
                (f64::from(tile_y) * extent + y) * world_per_unit,
            )
        };
        // The drawn tile in world units, grown by what may still matter:
        // the widest row, the gap a crossing just outside may close, and the
        // `GAP_WINDOW` crossings on either side along the line that a
        // crossing whose rows land in the tile is checked against, with
        // every crossing between them, so that they are its neighbours in
        // `crossings` as they are along the whole line. Along a straight
        // segment each step is under 1.5 grid steps: the grid is crossed at
        // most 45° from square, and a band widens a meridian step by at most
        // 2.5% (at 85°). A bend or a band's edge can leave a longer step;
        // `clipping_draws_what_the_whole_line_draws_at_every_zoom` checks
        // lines that bend and turn back there. Without the window, a line
        // turning back just past the walked part would bring crossings far
        // apart along it together.
        let window = (GAP_WINDOW + 1) as f64 * 1.5 * spacing * 2f64.powi(m as i32);
        let reach = rows
            .offsets
            .iter()
            .fold(0f64, |a, &o| a.max(f64::from(o).abs()))
            + spacing
            + window;
        let cells = 2f64.powi(dz as i32);
        let [wx0, wy0] = [f64::from(dx) / cells, f64::from(dy) / cells];
        let [wx1, wy1] = [wx0 + 1.0 / cells, wy0 + 1.0 / cells];
        // In world units past the tile's poleward edge, where a meter spans
        // the most: a crossing `margin` past it offsets its rows with the
        // meter there, so the margin is `reach` meters at its own far end
        // (it converges in a few steps: a margin is a tiny share of the
        // world).
        let past_pole_edge = |d: f64| if wy0 + wy1 <= 1.0 { wy0 - d } else { wy1 + d };
        let world_per_meter = |gy: f64| 1.0 / (WORLD_METERS * latitude(gy).cos().max(0.01));
        let mut margin = reach * world_per_meter(past_pole_edge(0.0));
        for _ in 0..8 {
            let next = reach * world_per_meter(past_pole_edge(margin));
            if next <= margin {
                break;
            }
            margin = next;
        }
        let grown = if clip {
            [wx0 - margin, wy0 - margin, wx1 + margin, wy1 + margin]
        } else {
            [
                f64::NEG_INFINITY,
                f64::NEG_INFINITY,
                f64::INFINITY,
                f64::INFINITY,
            ]
        };
        let mut crossings: Vec<Crossing> = Vec::new();
        let step_n = spacing / EARTH_RADIUS * 2f64.powi(m as i32);
        for w in verts.windows(2) {
            let (a, b) = (to_world(w[0]), to_world(w[1]));
            if a == b {
                continue;
            }
            segment_crossings(a, b, spacing, m, step_n, grown, &mut crossings);
        }

        let gap = MIN_GAP * spacing;
        for (i, c) in crossings.iter().enumerate() {
            let around = i.saturating_sub(GAP_WINDOW)..(i + GAP_WINDOW + 1).min(crossings.len());
            if around
                .filter(|&j| j != i)
                .any(|j| crossings[j].outranks(c) && crossings[j].distance(c) < gap)
            {
                continue;
            }
            let lat = latitude(c.gy);
            let world_per_meter = 1.0 / (WORLD_METERS * lat.cos());
            // Right of the direction, in a frame whose y grows south.
            let right = (-c.dir.1, c.dir.0);
            let along = f64::from(tangent_bearing(c.dir));
            let spacing_out = spacing * 2f64.powi(c.level as i32);
            for (row, &offset) in rows.offsets.iter().enumerate() {
                let offset = f64::from(offset);
                let gx = c.gx + right.0 * offset * world_per_meter;
                let gy = c.gy + right.1 * offset * world_per_meter;
                if gx < wx0 || gx >= wx1 || gy < wy0 || gy >= wy1 {
                    continue;
                }
                let seed = mix(c.hash ^ (row as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15));
                let base = if offset < 0.0 { along + 180.0 } else { along };
                emit(ScatteredInstance {
                    x: (gx / world_per_unit) - f64::from(tile_x) * extent,
                    y: (gy / world_per_unit) - f64::from(tile_y) * extent,
                    bearing: self.heading_from(base, unit(seed)),
                    fade_out_mpp: (spacing_out / FADE_OUT_SPACING_PX) as f32,
                    seed,
                });
            }
        }
    }

    /// The instances inside `[x0, x1) × [y0, y1)` (in units of the parsed tile
    /// `z/x/y`, `extent` wide) for which `inside` holds, of the drawn tile:
    /// [`Self::target`] if set, else the parsed tile itself.
    pub fn instances_in(
        &self,
        (z, tile_x, tile_y): (u32, u32, u32),
        extent: f64,
        [x0, y0, x1, y1]: [f64; 4],
        mut inside: impl FnMut(f64, f64) -> bool,
        mut emit: impl FnMut(ScatteredInstance),
    ) {
        if self.density <= 0.0 || self.max_per_tile == 0 {
            return;
        }
        let [rx0, ry0, rx1, ry1] = self.drawn_rect((z, tile_x, tile_y), extent);
        let [x0, y0] = [x0.max(rx0), y0.max(ry0)];
        let [x1, y1] = [x1.min(rx1), y1.min(ry1)];
        if x0 >= x1 || y0 >= y1 {
            return;
        }
        let k = self.fine_level();
        let drawn_zoom = self.target.map_or(z, |[tz, _, _]| tz);
        let m = k.saturating_sub(drawn_zoom + self.per_side_bits());
        let coarse = k - m;
        // Tile units → fine cells: a tile is 2^(K - z) fine cells across.
        let fine_per_unit = 2f64.powi(k as i32 - z as i32) / extent;
        let to_fine =
            |tile: u32, u: f64| f64::from(tile) * extent * fine_per_unit + u * fine_per_unit;
        let span = |a: f64, b: f64, tile: u32| {
            let lo = (to_fine(tile, a) / 2f64.powi(m as i32)).floor() as u64;
            let hi = (to_fine(tile, b) / 2f64.powi(m as i32)).ceil() as u64;
            lo..hi
        };
        let cell_area_at_equator = (WORLD_METERS / 2f64.powi(k as i32)).powi(2);
        let per_square_meter = f64::from(self.density) / 10_000.0;
        let fine_cells = 2f64.powi(k as i32);

        for ci in span(x0, x1, tile_x) {
            for cj in span(y0, y1, tile_y) {
                // Walk down from the coarse cell to the fine cell carrying
                // its candidate: each cell passes it to one of its four
                // children, so every finer cell on the way picks the same.
                let (mut i, mut j) = (ci, cj);
                for level in coarse..k {
                    let pick = cell_hash(level, i, j, 0) & 3;
                    i = 2 * i + (pick & 1);
                    j = 2 * j + (pick >> 1);
                }
                let h = cell_hash(k, i, j, 1);
                let fx = (i as f64 + 0.1 + 0.8 * unit(h)) / fine_cells;
                let fy = (j as f64 + 0.1 + 0.8 * unit(mix(h))) / fine_cells;
                // Ground area of the cell at its latitude.
                let lat = (std::f64::consts::PI * (1.0 - 2.0 * fy)).sinh().atan();
                let keep = per_square_meter * cell_area_at_equator * lat.cos().powi(2);
                if unit(cell_hash(k, i, j, 2)) >= keep {
                    continue;
                }
                let x = fx * 2f64.powi(z as i32) * extent - f64::from(tile_x) * extent;
                let y = fy * 2f64.powi(z as i32) * extent - f64::from(tile_y) * extent;
                if x < x0 || x >= x1 || y < y0 || y >= y1 || !inside(x, y) {
                    continue;
                }
                // Walk up past the coarse cell while each parent still passes
                // its candidate down this way: the instance is in those levels too.
                let (mut ui, mut uj, mut survives) = (ci, cj, m);
                for level in (0..coarse).rev() {
                    let child = (ui & 1) | ((uj & 1) << 1);
                    (ui, uj) = (ui >> 1, uj >> 1);
                    if cell_hash(level, ui, uj, 0) & 3 != child {
                        break;
                    }
                    survives += 1;
                }
                // Its level: the coarsest zoom whose tiles sample it.
                let level = k.saturating_sub(self.per_side_bits() + survives);
                let spacing =
                    WORLD_METERS * lat.cos() / 2f64.powi((level + self.per_side_bits()) as i32);
                let bearing = self.heading_from(0.0, unit(cell_hash(k, i, j, 3)));
                emit(ScatteredInstance {
                    x,
                    y,
                    bearing,
                    fade_out_mpp: (spacing / FADE_OUT_SPACING_PX) as f32,
                    seed: u64::from(bearing.to_bits()),
                });
            }
        }
    }
}

/// The part `[t0, t1]` of the segment `a + t (b - a)`, `t` in `[0, 1]`, inside
/// the rectangle `[x0, y0, x1, y1]` (Liang–Barsky), or `None` when it misses.
fn clip_to_rect(a: (f64, f64), b: (f64, f64), [x0, y0, x1, y1]: [f64; 4]) -> Option<(f64, f64)> {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let (mut t0, mut t1) = (0f64, 1f64);
    for (p, q) in [
        (-dx, a.0 - x0),
        (dx, x1 - a.0),
        (-dy, a.1 - y0),
        (dy, y1 - a.1),
    ] {
        if p == 0.0 {
            if q < 0.0 {
                return None;
            }
            continue;
        }
        let r = q / p;
        if p < 0.0 {
            t0 = t0.max(r);
        } else {
            t1 = t1.min(r);
        }
    }
    (t0 <= t1).then_some((t0, t1))
}

/// The crossings of the segment `a`–`b` (world units) with the grid of
/// [`LineRows`] at level `m`, in order along it, appended to `crossings`:
/// those in `rect` (`[x0, y0, x1, y1]`, world units), the drawn tile grown by
/// what may still matter.
fn segment_crossings(
    a: (f64, f64),
    b: (f64, f64),
    spacing: f64,
    m: u32,
    step_n: f64,
    rect: [f64; 4],
    crossings: &mut Vec<Crossing>,
) {
    // Walk only the part of the segment in `rect`: the segment can reach
    // far past the tile, and the crossings out there draw nothing here.
    // Positions still come from the whole segment, so a crossing kept is
    // the one the whole segment would give.
    let Some((c0, c1)) = clip_to_rect(a, b, rect) else {
        return;
    };
    let y_at = |t: f64| a.1 + t * (b.1 - a.1);
    let len = (b.0 - a.0).hypot(b.1 - a.1);
    let dir = ((b.0 - a.0) / len, (b.1 - a.1) / len);
    let mut push = |t: f64, level: u32, hash: u64| {
        crossings.push(Crossing {
            gx: a.0 + t * (b.0 - a.0),
            gy: a.1 + t * (b.1 - a.1),
            dir,
            level: level.min(LINE_MAX_LEVEL),
            hash,
        });
    };
    // A straight Mercator segment keeps its compass direction, and a meter
    // east and a meter north span the same world units at any latitude: it
    // goes more north–south than east–west all along exactly when it does
    // in world units, however far it reaches.
    if (b.1 - a.1).abs() > (b.0 - a.0).abs() {
        // Parallels: `lat = k × step`, k counted in finest steps.
        let (lat_0, lat_1) = (latitude(y_at(c0)), latitude(y_at(c1)));
        let (lo, hi) = (lat_0.min(lat_1), lat_0.max(lat_1));
        let first = (lo / step_n).ceil() as i64;
        let last = (hi / step_n).ceil() as i64;
        let mut ks: Vec<i64> = (first..last).collect();
        // Southward (y grows south): latitudes fall along the segment.
        if b.1 > a.1 {
            ks.reverse();
        }
        for k in ks {
            let t = (mercator_y(k as f64 * step_n) - a.1) / (b.1 - a.1);
            if !(0.0..1.0).contains(&t) {
                continue;
            }
            let fine = k << m;
            push(t, fine.trailing_zeros(), mix(fine as u64 ^ 0x9a7a_11e1));
        }
    } else {
        // Meridians, `spacing` apart in each latitude band: split the
        // walked part where it crosses a band's edge.
        let band_of = |lat: f64| (lat / BAND_RADIANS).floor() as i64;
        let (band_0, band_1) = (band_of(latitude(y_at(c0))), band_of(latitude(y_at(c1))));
        let mut cuts = vec![c0];
        let (lo, hi) = (band_0.min(band_1), band_0.max(band_1));
        let mut edges: Vec<f64> = (lo + 1..=hi)
            .map(|band| (mercator_y(band as f64 * BAND_RADIANS) - a.1) / (b.1 - a.1))
            .collect();
        edges.sort_by(f64::total_cmp);
        cuts.extend(edges);
        cuts.push(c1);
        let lon = |t: f64| (a.0 + t * (b.0 - a.0)) * std::f64::consts::TAU;
        for piece in cuts.windows(2) {
            let (t0, t1) = (piece[0], piece[1]);
            if t1 <= t0 {
                continue;
            }
            let mid = a.1 + (t0 + t1) / 2.0 * (b.1 - a.1);
            let band = band_of(latitude(mid));
            let cos = ((band as f64 + 0.5) * BAND_RADIANS).cos();
            let step = spacing / (EARTH_RADIUS * cos) * 2f64.powi(m as i32);
            let (l0, l1) = (lon(t0), lon(t1));
            let first = (l0.min(l1) / step).ceil() as i64;
            let last = (l0.max(l1) / step).ceil() as i64;
            let mut ks: Vec<i64> = (first..last).collect();
            if l1 < l0 {
                ks.reverse();
            }
            for k in ks {
                let t = (k as f64 * step / std::f64::consts::TAU - a.0) / (b.0 - a.0);
                if !(t0..t1).contains(&t) {
                    continue;
                }
                let fine = k << m;
                let hash = mix(fine as u64 ^ mix(band as u64 ^ 0x3e1d_1a75));
                push(t, fine.trailing_zeros(), hash);
            }
        }
    }
}

/// The heading of a direction in a frame whose y grows south, in degrees
/// clockwise from north.
fn tangent_bearing((x, y): (f64, f64)) -> f32 {
    x.atan2(-y).to_degrees() as f32
}

/// Whether `(x, y)` lies inside the polygon whose rings (outer first, then
/// holes) are given, by the even-odd rule.
pub fn inside_rings(rings: &[Vec<(f64, f64)>], x: f64, y: f64) -> bool {
    let mut inside = false;
    for ring in rings {
        let n = ring.len();
        for a in 0..n {
            let (xa, ya) = ring[a];
            let (xb, yb) = ring[(a + 1) % n];
            if (ya > y) != (yb > y) && x < xa + (y - ya) / (yb - ya) * (xb - xa) {
                inside = !inside;
            }
        }
    }
    inside
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXTENT: f64 = 4096.0;

    #[test]
    fn a_heading_just_below_a_turn_stays_in_the_first_turn() {
        // 360 - 1e-6 rounds to 360.0 as f32, which reads as model 1.
        assert_eq!((360.0f64 - 1e-6) as f32, 360.0);
        assert_eq!(turn_degrees(360.0 - 1e-6), 0.0);
        assert_eq!(turn_degrees(-1e-6), 0.0);
        assert_eq!(turn_degrees(450.0), 90.0);
    }

    fn all(scatter: &ScatterPattern, (z, x, y): (u32, u32, u32)) -> Vec<(f64, f64)> {
        let mut out = vec![];
        scatter.instances_in(
            (z, x, y),
            EXTENT,
            [0.0, 0.0, EXTENT, EXTENT],
            |_, _| true,
            |t| out.push((t.x, t.y)),
        );
        out
    }

    /// Positions of a tile's trees in the frame of a tile `levels` deeper.
    fn global(trees: &[(f64, f64)], (z, x, y): (u32, u32, u32)) -> Vec<(u64, u64)> {
        trees
            .iter()
            .map(|&(tx, ty)| {
                let gx = (f64::from(x) + tx / EXTENT) / 2f64.powi(z as i32);
                let gy = (f64::from(y) + ty / EXTENT) / 2f64.powi(z as i32);
                ((gx * 1e12).round() as u64, (gy * 1e12).round() as u64)
            })
            .collect()
    }

    // Paris, z14 and its parent and grandparent.
    const Z14: (u32, u32, u32) = (14, 8296, 5636);
    const Z13: (u32, u32, u32) = (13, 4148, 2818);
    const Z12: (u32, u32, u32) = (12, 2074, 1409);

    fn rule(property: Option<&str>, species: &[(f32, &[&str])]) -> ModelRule {
        ModelRule {
            property: property.map(|p| vec![p.to_string()]),
            models: species
                .iter()
                .map(|(weight, values)| ModelChoice {
                    weight: *weight,
                    values: values.iter().map(|v| v.to_string()).collect(),
                })
                .collect(),
        }
    }

    fn headings(count: usize) -> impl Iterator<Item = u64> {
        (0..count).map(|i| u64::from(((i as f32 * 137.507_76) % 360.0).to_bits()))
    }

    #[test]
    fn no_tree_grows_in_a_hole() {
        // A 4000-unit square with a 2000-unit hole in the middle.
        let outer = vec![(0.0, 0.0), (4000.0, 0.0), (4000.0, 4000.0), (0.0, 4000.0)];
        let hole = vec![
            (1000.0, 1000.0),
            (3000.0, 1000.0),
            (3000.0, 3000.0),
            (1000.0, 3000.0),
        ];
        let rings = [outer, hole];
        let scatter = ScatterPattern {
            density: 300.0,
            max_per_tile: 100_000,
            target: None,
            heading: None,
        };
        let mut trees = vec![];
        scatter.instances_in(
            (14, 8294, 5636),
            EXTENT,
            [0.0, 0.0, 4000.0, 4000.0],
            |x, y| inside_rings(&rings, x, y),
            |t| trees.push((t.x, t.y)),
        );
        let in_hole =
            |&(x, y): &(f64, f64)| (1000.0..3000.0).contains(&x) && (1000.0..3000.0).contains(&y);
        assert!(trees.len() > 100, "{}", trees.len());
        assert!(!trees.iter().any(in_hole));
    }

    #[test]
    fn species_follow_the_weights() {
        let rule = rule(None, &[(3.0, &[]), (1.0, &[])]);
        let picks: Vec<_> = headings(20_000)
            .map(|b| rule.pick(None, b).unwrap())
            .collect();
        let share = picks.iter().filter(|&&k| k == 0).count() as f32 / picks.len() as f32;
        assert!((0.72..0.78).contains(&share), "{share}");
        // The same tree, the same species.
        assert_eq!(rule.pick(None, 12), rule.pick(None, 12));
    }

    #[test]
    fn species_follow_the_feature_value() {
        let rule = rule(
            Some("leaf_type"),
            &[
                (1.0, &["broadleaved", "mixed"]),
                (1.0, &["needleleaved", "mixed"]),
                (0.0, &[]),
            ],
        );
        let picks = |value| {
            headings(1000)
                .map(|b| rule.pick(value, b))
                .collect::<Vec<_>>()
        };
        assert!(picks(Some("broadleaved")).iter().all(|&k| k == Some(0)));
        assert!(picks(Some("needleleaved")).iter().all(|&k| k == Some(1)));
        let mixed = picks(Some("mixed"));
        assert!(mixed.contains(&Some(0)) && mixed.contains(&Some(1)));
        // No species grows there (the weightless one does not count).
        assert!(picks(Some("leafless")).iter().all(|&k| k.is_none()));
        assert!(picks(None).iter().all(|&k| k.is_none()));
        // `grows_any` agrees, so such a feature is not scattered at all.
        assert!(rule.grows_any(Some("mixed")));
        assert!(!rule.grows_any(Some("leafless")));
        assert!(!rule.grows_any(None));
    }

    #[test]
    fn species_without_values_grow_everywhere() {
        let rule = rule(Some("leaf_type"), &[(1.0, &["needleleaved"]), (1.0, &[])]);
        assert!(headings(100).all(|b| rule.pick(Some("broadleaved"), b) == Some(1)));
        let picks: Vec<_> = headings(1000)
            .map(|b| rule.pick(Some("needleleaved"), b))
            .collect();
        assert!(picks.contains(&Some(0)) && picks.contains(&Some(1)));
    }

    #[test]
    fn species_ride_on_whole_turns() {
        let heading = heading_with_model(147.25, 2);
        assert_eq!((heading / 360.0).floor(), 2.0);
        assert!((heading % 360.0 - 147.25).abs() < 1e-3);
    }

    /// A bearing just below 360 keeps its model: the renderer reads the model
    /// back as `floor(heading / 360)`, and the f32 sum must not round up to
    /// the next whole turn.
    #[test]
    fn a_bearing_just_below_a_full_turn_keeps_its_model() {
        let bearing = 360f32.next_down();
        for model in 0..=u8::MAX {
            let heading = heading_with_model(bearing, model);
            let read = (f64::from(heading) / 360.0).floor();
            assert_eq!(read, f64::from(model), "model {model}: heading {heading}");
            let left = f64::from(heading) - 360.0 * read;
            assert!(left > 359.9, "model {model}: bearing read back as {left}");
        }
    }

    fn scatter() -> ScatterPattern {
        ScatterPattern {
            density: 300.0,
            max_per_tile: 4096,
            target: None,
            heading: None,
        }
    }

    #[test]
    fn a_coarser_tile_draws_a_subset_of_its_child() {
        let s = scatter();
        let child = global(&all(&s, Z14), Z14);
        let side = 1e12 / 16384.0;
        let (cx, cy) = (f64::from(Z14.1) * side, f64::from(Z14.2) * side);
        for tile in [Z13, Z12] {
            let in_child: Vec<_> = global(&all(&s, tile), tile)
                .into_iter()
                .filter(|&(x, y)| {
                    let (x, y) = (x as f64, y as f64);
                    x >= cx && x < cx + side && y >= cy && y < cy + side
                })
                .collect();
            assert!(!in_child.is_empty());
            for p in &in_child {
                assert!(
                    child.contains(p),
                    "tree {p:?} of {tile:?} missing from the child"
                );
            }
        }
    }

    #[test]
    fn a_tile_stays_under_its_cap_and_near_the_density() {
        let s = scatter();
        for tile in [Z12, Z13, Z14] {
            assert!(all(&s, tile).len() <= 4096);
        }
        // z17 at Paris: 4096 fine cells fit, so every tree is drawn.
        let z17 = (17, 8296 * 8, 5636 * 8);
        let trees = all(&s, z17).len() as f64;
        let side = 40_075_016.686 / 2f64.powi(17) * (48.86f64).to_radians().cos();
        let per_hectare = trees / (side * side) * 10_000.0;
        assert!((per_hectare - 300.0).abs() < 30.0, "{per_hectare} trees/ha");
    }

    #[test]
    fn a_detail_tile_parsed_from_its_ancestor_draws_what_it_would_draw_itself() {
        // The z16 tile at the south-east corner of the z14 tile.
        let detail = (16, Z14.1 * 4 + 3, Z14.2 * 4 + 3);
        let from_ancestor = ScatterPattern {
            target: Some([detail.0, detail.1, detail.2]),
            ..scatter()
        };
        let mut via_ancestor = global(&all(&from_ancestor, Z14), Z14);
        let mut direct = global(&all(&scatter(), detail), detail);
        via_ancestor.sort_unstable();
        direct.sort_unstable();
        assert!(!direct.is_empty());
        assert_eq!(via_ancestor, direct);
    }

    #[test]
    fn full_detail_is_reached_where_a_tile_holds_every_fine_cell() {
        // 300 trees/ha: fine cells 2^-23 of the world; 4096 cells, 64 a side.
        assert_eq!(scatter().fine_level(), 23);
        assert_eq!(scatter().full_detail_zoom(), 17);
    }

    #[test]
    fn a_tree_fades_out_at_the_spacing_of_the_coarsest_tile_holding_it() {
        let s = scatter();
        let mut fades = vec![];
        s.instances_in(
            Z14,
            EXTENT,
            [0.0, 0.0, EXTENT, EXTENT],
            |_, _| true,
            |t| fades.push(t.fade_out_mpp),
        );
        // z14 at Paris: tiles 1.6 km, cells 1/64 of that.
        let cell = 40_075_016.686 / 2f64.powi(14) * 48.86f64.to_radians().cos() / 64.0;
        let z14 = (cell / FADE_OUT_SPACING_PX) as f32;
        assert!(fades.iter().all(|&f| f >= z14 * 0.999));
        // A quarter of a z14 tile's trees already sit in its parent's, and so on.
        let coarser = fades.iter().filter(|&&f| f > z14 * 1.5).count() as f64;
        let share = coarser / fades.len() as f64;
        assert!((share - 0.25).abs() < 0.05, "{share}");
    }

    #[test]
    fn neighbouring_tiles_share_no_tree() {
        let s = scatter();
        let left = global(&all(&s, Z14), Z14);
        let right = global(&all(&s, (14, Z14.1 + 1, Z14.2)), (14, Z14.1 + 1, Z14.2));
        assert!(left.iter().all(|p| !right.contains(p)));
    }

    #[test]
    fn keeps_only_trees_inside_the_polygon() {
        let square = vec![(0.0, 0.0), (2048.0, 0.0), (2048.0, 2048.0), (0.0, 2048.0)];
        let hole = vec![
            (512.0, 512.0),
            (1536.0, 512.0),
            (1536.0, 1536.0),
            (512.0, 1536.0),
        ];
        let rings = [square, hole];
        let mut trees = vec![];
        scatter().instances_in(
            Z14,
            EXTENT,
            [0.0, 0.0, 2048.0, 2048.0],
            |x, y| inside_rings(&rings, x, y),
            |t| trees.push(t),
        );
        assert!(!trees.is_empty());
        for t in trees {
            assert!(t.x < 2048.0 && t.y < 2048.0);
            assert!(!(t.x > 512.0 && t.x < 1536.0 && t.y > 512.0 && t.y < 1536.0));
        }
    }

    fn rows(spacing: f32, offsets: &[f32]) -> LineRows {
        LineRows {
            spacing,
            offsets: offsets.to_vec(),
        }
    }

    /// A line in world units (fractions of the Mercator square) in the units
    /// of tile `z/x/y`.
    fn in_tile(line: &[(f64, f64)], (z, x, y): (u32, u32, u32)) -> Vec<(f64, f64)> {
        let n = 2f64.powi(z as i32);
        line.iter()
            .map(|&(gx, gy)| {
                (
                    (gx * n - f64::from(x)) * EXTENT,
                    (gy * n - f64::from(y)) * EXTENT,
                )
            })
            .collect()
    }

    fn along(
        s: &ScatterPattern,
        rows: &LineRows,
        line: &[(f64, f64)],
        tile: (u32, u32, u32),
    ) -> Vec<ScatteredInstance> {
        let mut out = vec![];
        s.instances_along(tile, EXTENT, rows, &in_tile(line, tile), |i| out.push(i));
        out
    }

    /// A winding line across the z14 tile in Paris, in world units.
    fn winding() -> Vec<(f64, f64)> {
        let (x0, y0) = (f64::from(Z14.1) / 16384.0, f64::from(Z14.2) / 16384.0);
        let side = 1.0 / 16384.0;
        (0..=40)
            .map(|i| {
                let t = f64::from(i) / 40.0;
                let x = x0 - 0.1 * side + 1.2 * side * t;
                let y = y0 + side * (0.5 + 0.3 * (t * 9.0).sin() + 0.1 * t);
                (x, y)
            })
            .collect()
    }

    fn meters_between(a: &ScatteredInstance, b: &ScatteredInstance, tile: (u32, u32, u32)) -> f64 {
        let lat = 48.86f64.to_radians();
        let per_unit = WORLD_METERS * lat.cos() / 2f64.powi(tile.0 as i32) / EXTENT;
        (a.x - b.x).hypot(a.y - b.y) * per_unit
    }

    #[test]
    fn a_coarser_tile_draws_a_subset_of_its_child_along_lines() {
        let s = scatter();
        let rows = rows(8.0, &[0.0]);
        let line = winding();
        let child: Vec<_> = global(
            &along(&s, &rows, &line, Z14)
                .iter()
                .map(|i| (i.x, i.y))
                .collect::<Vec<_>>(),
            Z14,
        );
        let side = 1e12 / 16384.0;
        let (cx, cy) = (f64::from(Z14.1) * side, f64::from(Z14.2) * side);
        let near = |a: &(u64, u64), b: &(u64, u64)| {
            (a.0 as f64 - b.0 as f64).abs() < 2.0 && (a.1 as f64 - b.1 as f64).abs() < 2.0
        };
        for tile in [Z13, Z12] {
            let coarse = along(&s, &rows, &line, tile);
            let inside: Vec<_> =
                global(&coarse.iter().map(|i| (i.x, i.y)).collect::<Vec<_>>(), tile)
                    .into_iter()
                    .filter(|&(x, y)| {
                        let (x, y) = (x as f64, y as f64);
                        x >= cx && x < cx + side && y >= cy && y < cy + side
                    })
                    .collect();
            assert!(!inside.is_empty());
            assert!(inside.len() < child.len());
            for p in &inside {
                assert!(
                    child.iter().any(|c| near(c, p)),
                    "{p:?} of {tile:?} not in the child"
                );
            }
        }
    }

    #[test]
    fn clipping_a_line_moves_no_instance() {
        let s = scatter();
        let rows = rows(8.0, &[-4.0, 4.0]);
        let line = winding();
        let whole = along(&s, &rows, &line, Z14);
        // Cut every segment in two, as a tile edge would.
        let mut cut = vec![line[0]];
        for w in line.windows(2) {
            let t = 0.37;
            cut.push((
                w[0].0 + t * (w[1].0 - w[0].0),
                w[0].1 + t * (w[1].1 - w[0].1),
            ));
            cut.push(w[1]);
        }
        let pieces = along(&s, &rows, &cut, Z14);
        assert_eq!(whole.len(), pieces.len());
        for (a, b) in whole.iter().zip(&pieces) {
            assert!((a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6);
            assert_eq!(a.seed, b.seed);
        }
    }

    /// The crossings a tile collects along a segment grow with the tile, not
    /// with the segment: MVT coordinates reach far past the tile, so a few
    /// bytes can declare a segment millions of instances long.
    #[test]
    fn a_long_segment_through_a_tile_collects_only_the_tiles_crossings() {
        let side = 1.0 / 16384.0;
        let (x0, y0) = (f64::from(Z14.1) * side, f64::from(Z14.2) * side);
        let tile = [x0, y0, x0 + side, y0 + side];
        let spacing = 10.0;
        let step_n = spacing / EARTH_RADIUS;
        for (dx, dy) in [(1.0, 0.0), (0.0, 1.0), (1.0, 0.7)] {
            let count = |reach: f64| {
                let (cx, cy) = (x0 + 0.5 * side, y0 + 0.5 * side);
                let a = (cx - reach * dx * side, cy - reach * dy * side);
                let b = (cx + reach * dx * side, cy + reach * dy * side);
                let mut out = vec![];
                segment_crossings(a, b, spacing, 0, step_n, tile, &mut out);
                out.len()
            };
            let (short, long) = (count(2.0), count(1000.0));
            assert!(short > 0, "({dx}, {dy}): no crossing in the tile");
            assert!(
                long.abs_diff(short) <= 2,
                "({dx}, {dy}): {long} crossings, {short} in reach"
            );
        }
    }

    /// A segment that passes beside the tile, beyond the reach of its rows,
    /// collects no crossing.
    #[test]
    fn a_segment_beside_the_tile_collects_nothing() {
        let side = 1.0 / 16384.0;
        let (x0, y0) = (f64::from(Z14.1) * side, f64::from(Z14.2) * side);
        let tile = [x0, y0, x0 + side, y0 + side];
        let spacing = 10.0;
        // Steep, so it walks parallels, and east of the tile all along.
        let a = (x0 + 2.0 * side, y0 - side);
        let b = (x0 + 3.0 * side, y0 + 2.0 * side);
        let mut out = vec![];
        segment_crossings(a, b, spacing, 0, spacing / EARTH_RADIUS, tile, &mut out);
        assert_eq!(out.len(), 0);
    }

    /// A row reaches into a high-latitude tile from a line just past its
    /// poleward edge: the line is within the row's reach there, though
    /// farther than that reach measured at the tile's center.
    #[test]
    fn a_row_reaches_a_tile_from_a_line_past_its_poleward_edge() {
        let s = scatter();
        // 40 m right of an eastward line: 40 m south.
        let rows = rows(8.0, &[40.0]);
        let tile = (3, 4, 1);
        let side = 1.0 / 8.0;
        let (x0, y0) = (4.0 * side, side);
        // 36 m north of the tile's north edge (79.2° N): the row lands 4 m
        // inside, about 0.012 tile units. Measured at the tile's center (74° N), 36 m is more world
        // units than the row's reach of 48 m.
        let lat_edge = latitude(y0);
        let gy = mercator_y(lat_edge + 36.0 / EARTH_RADIUS);
        let line = [(x0 + 0.2 * side, gy), (x0 + 0.8 * side, gy)];
        let drawn = along(&s, &rows, &line, tile);
        assert!(!drawn.is_empty(), "the row draws nothing in the tile");
        assert!(drawn.iter().all(|i| i.y >= 0.0 && i.y < 0.05), "{drawn:?}");
    }

    /// A row far wider than the spacing reaches into a high-latitude tile
    /// from a line past its poleward edge: there a meter spans more world
    /// units than at the edge itself.
    #[test]
    fn a_wide_row_reaches_a_tile_from_a_line_past_its_poleward_edge() {
        let s = scatter();
        let rows = rows(1.0, &[3000.0]);
        let tile = (3, 4, 1);
        let side = 1.0 / 8.0;
        let (x0, y0) = (4.0 * side, side);
        // The eastward line whose row, 3000 m south of it, lands 0.5 m
        // inside the tile's north edge (79.2° N).
        let world_per_meter = |gy: f64| 1.0 / (WORLD_METERS * latitude(gy).cos());
        let mut gy = y0;
        for _ in 0..50 {
            gy = y0 - 2999.5 * world_per_meter(gy);
        }
        let line = [(x0 + 0.2 * side, gy), (x0 + 0.8 * side, gy)];
        let drawn = along(&s, &rows, &line, tile);
        assert!(!drawn.is_empty(), "the row draws nothing in the tile");
        assert!(drawn.iter().all(|i| i.y >= 0.0 && i.y < 0.01), "{drawn:?}");
    }

    /// The crossings `segment_crossings` keeps in a rectangle are exactly
    /// those the whole segment, walked without clipping, has there: same
    /// positions, levels and hashes, along parallels and along meridians
    /// across latitude bands.
    #[test]
    fn clipping_keeps_exactly_the_crossings_the_whole_segment_has_there() {
        let everywhere = [
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
            f64::INFINITY,
            f64::INFINITY,
        ];
        let spacing = 10.0;
        for (tile, far, dirs) in [
            (
                Z14,
                300.0,
                [
                    (1.0, 0.0),
                    (0.0, 1.0),
                    (1.0, 0.7),
                    (1.0, 1.01),
                    (1.0, -0.99),
                ],
            ),
            (
                (3, 4, 1),
                3.0,
                [
                    (1.0, 0.0),
                    (1.0, 0.3),
                    (0.2, 1.0),
                    (1.0, 1.01),
                    (1.0, -0.99),
                ],
            ),
        ] {
            let side = 1.0 / 2f64.powi(tile.0 as i32);
            let (x0, y0) = (f64::from(tile.1) * side, f64::from(tile.2) * side);
            let margin = 0.01 * side;
            let rect = [
                x0 - margin,
                y0 - margin,
                x0 + side + margin,
                y0 + side + margin,
            ];
            let m = if tile.0 == 3 { 12 } else { 0 };
            let step_n = spacing / EARTH_RADIUS * 2f64.powi(m);
            let (cx, cy) = (x0 + 0.4 * side, y0 + 0.55 * side);
            for (dx, dy) in dirs {
                let a = (cx - far * dx * side, cy - far * dy * side);
                let b = (cx + 0.7 * far * dx * side, cy + 0.7 * far * dy * side);
                let key = |c: &Crossing| (c.gx, c.gy, c.level, c.hash);
                let mut clipped = vec![];
                segment_crossings(a, b, spacing, m as u32, step_n, rect, &mut clipped);
                let mut whole = vec![];
                segment_crossings(a, b, spacing, m as u32, step_n, everywhere, &mut whole);
                let inside: Vec<_> = whole
                    .iter()
                    .filter(|c| {
                        c.gx >= rect[0] && c.gx <= rect[2] && c.gy >= rect[1] && c.gy <= rect[3]
                    })
                    .map(key)
                    .collect();
                assert!(
                    !inside.is_empty(),
                    "{tile:?} ({dx}, {dy}): no crossing in the rectangle"
                );
                assert_eq!(
                    clipped.iter().map(key).collect::<Vec<_>>(),
                    inside,
                    "{tile:?} ({dx}, {dy})"
                );
            }
        }
    }

    /// Walking only the part of a line near the tile draws what walking all
    /// of it draws, in every tile: same instances, positions and seeds, for
    /// lines that come back close to themselves (narrow V and U shapes,
    /// zigzags, hairpins turning just past a tile's walked part), where
    /// crossings far apart along the line lie close together.
    #[test]
    fn clipping_draws_what_the_whole_line_draws_in_every_tile() {
        let s = scatter();
        let mut seed = 0x5eed_u64;
        let mut rand = || {
            seed = mix(seed.wrapping_add(0x9e37_79b9_7f4a_7c15));
            unit(seed)
        };
        let side = 1.0 / 16384.0;
        let (tx, ty) = (8297u32, 5636u32);
        let mut compared = 0;
        for shape in 0..400 {
            let rows = if shape % 2 == 0 {
                rows(8.0, &[-20.0, 20.0])
            } else {
                rows(8.0, &[-30.0, 0.0, 30.0])
            };
            // A corner in the middle tile, arms up to 3 tiles long.
            let apex = (
                (f64::from(tx) + 1.0 + 2.0 * rand()) * side,
                (f64::from(ty) + 1.0 + 2.0 * rand()) * side,
            );
            // Half of them straddle a diagonal, where one arm walks parallels
            // and the other meridians: their crossings fall anywhere.
            let heading = if (shape / 4) % 2 == 0 {
                std::f64::consts::FRAC_PI_4 * (1.0 + 2.0 * (4.0 * rand()).floor()) - 0.002 * rand()
            } else {
                std::f64::consts::TAU * rand()
            };
            let spread = 0.004 * rand();
            let arm = |angle: f64, length: f64| {
                (
                    apex.0 + length * side * angle.cos(),
                    apex.1 + length * side * angle.sin(),
                )
            };
            let line: Vec<(f64, f64)> = match shape % 4 {
                0 => vec![
                    arm(heading, 3.0 * rand()),
                    apex,
                    arm(heading + spread, 3.0 * rand()),
                ],
                1 => {
                    let far = arm(heading + std::f64::consts::FRAC_PI_2, 0.02 * rand());
                    let back = (
                        far.0 + apex.0 - arm(heading, 3.0).0,
                        far.1 + apex.1 - arm(heading, 3.0).1,
                    );
                    vec![arm(heading, 3.0), apex, far, back]
                }
                2 => (0..12)
                    .map(|i| {
                        let along = f64::from(i) * 0.25;
                        let off = if i % 2 == 0 {
                            0.0
                        } else {
                            0.0008 * (1.0 + rand())
                        };
                        (
                            apex.0 + side * (along * heading.cos() - off * heading.sin()),
                            apex.1 + side * (along * heading.sin() + off * heading.cos()),
                        )
                    })
                    .collect(),
                _ => {
                    // A turn 30 to 70 m west of a tile, its arms going east into
                    // it on either side of the diagonal, a few meters apart.
                    let meter = 1.0 / (WORLD_METERS * latitude(apex.1).cos());
                    let turn = (
                        f64::from(tx + 1 + (shape / 8) % 2) * side - (30.0 + 40.0 * rand()) * meter,
                        apex.1,
                    );
                    let up = if rand() < 0.5 { 1.0 } else { -1.0 };
                    let open = 0.1 * rand();
                    let mut out = |angle: f64| {
                        let length = (0.5 + 1.5 * rand()) * side;
                        (
                            turn.0 + length * angle.cos(),
                            turn.1 + up * length * angle.sin(),
                        )
                    };
                    let d = std::f64::consts::FRAC_PI_4;
                    vec![out(d - open / 2.0), turn, out(d + open / 2.0)]
                }
            };
            for dy in 0..4 {
                for dx in 0..4 {
                    let tile = (14, tx + dx, ty + dy);
                    let walk = |clip: bool| {
                        let mut out = vec![];
                        s.instances_along_in(
                            tile,
                            EXTENT,
                            &rows,
                            &in_tile(&line, tile),
                            clip,
                            |i| out.push(i),
                        );
                        out
                    };
                    let (clipped, whole) = (walk(true), walk(false));
                    let key = |i: &ScatteredInstance| {
                        (
                            i.seed,
                            (i.x * 1e6).round() as i64,
                            (i.y * 1e6).round() as i64,
                        )
                    };
                    let mut a: Vec<_> = clipped.iter().map(key).collect();
                    let mut b: Vec<_> = whole.iter().map(key).collect();
                    a.sort_unstable();
                    b.sort_unstable();
                    assert_eq!(a, b, "shape {shape} in {tile:?}: {line:?}");
                    compared += b.len();
                }
            }
        }
        assert!(compared > 10_000, "only {compared} instances compared");
    }

    /// Clipping draws what the whole line draws at every zoom and latitude,
    /// for lines that bend often near 45° (each bend may switch between
    /// walking parallels and meridians) and lines that turn back just past
    /// the tile: the crossings kept around the tile are neighbours in the
    /// clipped list exactly as along the whole line.
    #[test]
    fn clipping_draws_what_the_whole_line_draws_at_every_zoom() {
        let s = scatter();
        let mut seed = 0x0b1e_u64;
        let mut rand = || {
            seed = mix(seed.wrapping_add(0x9e37_79b9_7f4a_7c15));
            unit(seed)
        };
        let mut compared = 0;
        let mut failures = vec![];
        for shape in 0..2400 {
            let z = [3u32, 4, 5, 6, 8, 10][shape % 6];
            let n = 2f64.powi(z as i32);
            let side = 1.0 / n;
            // Latitudes from the equator to about 80° north.
            let gy = 0.5 - 0.44 * rand();
            let (tx, ty) = ((0.3 * n) as u32, ((gy * n) as u32).max(1));
            let rows = rows(8.0, &[-20.0, 0.0, 20.0]);
            // The grid step the walk uses for this tile, in meters.
            let [dz, _, dy0] = s.drawn_tile((z, tx + 1, ty + 1));
            let lat = latitude((f64::from(dy0) + 0.5) / 2f64.powi(dz as i32));
            let apart = WORLD_METERS * lat.cos()
                / 2f64.powi(dz as i32)
                / 2f64.powi(s.per_side_bits() as i32);
            let m = ((apart / 8.0).log2().ceil().max(0.0) as u32).min(LINE_MAX_LEVEL);
            let step = 8.0 * 2f64.powi(m as i32);
            let line: Vec<(f64, f64)> = if shape % 12 < 6 {
                // Short segments zigzagging a little either side of 45°.
                let heading = std::f64::consts::FRAC_PI_4 * (1.0 + 2.0 * (4.0 * rand()).floor());
                let apex = (
                    (f64::from(tx) + 1.0 + 2.0 * rand()) * side,
                    (f64::from(ty) + 1.0 + 2.0 * rand()) * side,
                );
                let length = (0.3 + 3.0 * rand()) * step / (WORLD_METERS * latitude(apex.1).cos());
                let wiggle = 0.05 * rand();
                let mut p = apex;
                (0..80)
                    .map(|i| {
                        let a = heading + if i % 2 == 0 { wiggle } else { -wiggle };
                        p = (p.0 + length * a.cos(), p.1 + length * a.sin());
                        p
                    })
                    .collect()
            } else {
                // A turn just west of the middle tiles, inside the reach the
                // `GAP_WINDOW` neighbours need, its arms going east into them
                // on either side of 45° (one walks parallels, the other
                // meridians, crossing a band edge every few steps at low
                // zoom), up to two `MIN_GAP`s apart near the tile.
                let y = (f64::from(ty) + 1.0 + 2.0 * rand()) * side;
                let meter = 1.0 / (WORLD_METERS * latitude(y).cos());
                let past = 20.0 + 8.0 + (GAP_WINDOW + 1) as f64 * 1.5 * step * rand();
                let turn = (
                    f64::from(tx + 1 + (shape / 12) as u32 % 2) * side - past * meter,
                    y,
                );
                let up = if rand() < 0.5 { 1.0 } else { -1.0 };
                let heading = std::f64::consts::FRAC_PI_4;
                let open = 8.0 / past * rand();
                // Each arm zigzags in pieces shorter than a step, so stretches
                // of it may cross no grid line of the grid it walks.
                let piece = (0.1 + 0.6 * rand()) * step * meter;
                let wiggle = if shape % 24 < 18 { 0.2 * rand() } else { 0.0 };
                let arm = |angle: f64| -> Vec<(f64, f64)> {
                    let count = ((1.5 * side) / piece).min(400.0) as usize;
                    (1..=count)
                        .map(|i| {
                            let along = i as f64 * piece;
                            let off = if i % 2 == 0 { 0.0 } else { wiggle * piece };
                            (
                                turn.0 + along * angle.cos() - off * angle.sin(),
                                turn.1 + up * (along * angle.sin() + off * angle.cos()),
                            )
                        })
                        .collect()
                };
                let mut line: Vec<(f64, f64)> =
                    arm(heading - open / 2.0).into_iter().rev().collect();
                line.push(turn);
                line.extend(arm(heading + open / 2.0));
                line
            };
            for dy in 0..4 {
                for dx in 0..4 {
                    let tile = (z, tx + dx, ty + dy);
                    let walk = |clip: bool| {
                        let mut out = vec![];
                        s.instances_along_in(
                            tile,
                            EXTENT,
                            &rows,
                            &in_tile(&line, tile),
                            clip,
                            |i| {
                                out.push((
                                    i.seed,
                                    (i.x * 1e6).round() as i64,
                                    (i.y * 1e6).round() as i64,
                                ))
                            },
                        );
                        out.sort_unstable();
                        out
                    };
                    let (a, b) = (walk(true), walk(false));
                    if a != b {
                        failures.push(format!(
                            "shape {shape} {tile:?}: clipped {} whole {}",
                            a.len(),
                            b.len()
                        ));
                    }
                    compared += b.len();
                }
            }
        }
        assert!(compared > 10_000, "only {compared} instances compared");
        assert!(
            failures.is_empty(),
            "{} tiles differ, e.g. {:?}",
            failures.len(),
            &failures[..failures.len().min(6)]
        );
    }

    /// Keeping only the crossings near the tile keeps every instance: a
    /// segment through the tile that reaches far out draws what one reaching
    /// just past it draws, rows wider than the spacing included, and
    /// directions close to the diagonal, where the grid switches between
    /// parallels and meridians.
    #[test]
    fn a_long_segment_draws_what_a_short_one_does() {
        let s = scatter();
        let rows = rows(8.0, &[-30.0, 0.0, 30.0]);
        // Paris at z14, and a z3 tile from 66° to 79° north, where a meter
        // spans the most world units at the tile's poleward edge.
        let cases = [
            (
                Z14,
                1000.0,
                vec![
                    (1.0, 0.0),
                    (0.0, 1.0),
                    (1.0, 0.7),
                    (1.0, 1.01),
                    (1.0, -1.01),
                    (1.0, 0.99),
                ],
            ),
            ((3, 4, 1), 40.0, vec![(1.0, 0.0), (1.0, 0.02), (1.0, -0.02)]),
        ];
        for (tile, far, dirs) in cases {
            let side = 1.0 / 2f64.powi(tile.0 as i32);
            let (cx, cy) = (
                (f64::from(tile.1) + 0.5) * side,
                (f64::from(tile.2) + 0.5) * side,
            );
            for (dx, dy) in dirs {
                let line = |reach: f64| {
                    [
                        (cx - reach * dx * side, cy - reach * dy * side),
                        (cx + reach * dx * side, cy + reach * dy * side),
                    ]
                };
                let short = along(&s, &rows, &line(2.0), tile);
                let long = along(&s, &rows, &line(far), tile);
                assert!(!short.is_empty(), "{tile:?} ({dx}, {dy}): nothing drawn");
                assert_eq!(short.len(), long.len(), "{tile:?} ({dx}, {dy})");
                for (a, b) in short.iter().zip(&long) {
                    assert!(
                        (a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6,
                        "{tile:?} ({dx}, {dy})"
                    );
                    assert_eq!(a.seed, b.seed, "{tile:?} ({dx}, {dy})");
                }
            }
        }
    }

    #[test]
    fn a_straight_line_holds_an_even_row() {
        let s = ScatterPattern {
            max_per_tile: 1 << 20,
            ..scatter()
        };
        let rows = rows(10.0, &[0.0]);
        let (x0, y0) = (f64::from(Z14.1) / 16384.0, f64::from(Z14.2) / 16384.0);
        let side = 1.0 / 16384.0;
        for (dx, dy) in [(1.0, 0.0), (0.0, 1.0), (1.0, 0.6), (0.6, 1.0), (1.0, -1.0)] {
            let line = [
                (x0 + 0.1 * side, y0 + 0.5 * side),
                (x0 + (0.1 + 0.4 * dx) * side, y0 + (0.5 + 0.4 * dy) * side),
            ];
            let row = along(&s, &rows, &line, Z14);
            assert!(row.len() > 20);
            for w in row.windows(2) {
                let gap = meters_between(&w[0], &w[1], Z14);
                // 10 m along a parallel or a meridian, up to √2 × on a diagonal.
                assert!((9.9..14.2).contains(&gap), "{gap} m on ({dx}, {dy})");
            }
        }
    }

    #[test]
    fn instances_along_a_winding_line_keep_apart() {
        let s = ScatterPattern {
            max_per_tile: 1 << 20,
            ..scatter()
        };
        let rows = rows(10.0, &[0.0]);
        let row = along(&s, &rows, &winding(), Z14);
        assert!(row.len() > 100);
        for (i, a) in row.iter().enumerate() {
            for b in &row[i + 1..(i + 3).min(row.len())] {
                assert!(meters_between(a, b, Z14) >= 5.0);
            }
        }
    }

    #[test]
    fn a_detail_tile_parsed_from_its_ancestor_draws_what_it_would_draw_itself_along_lines() {
        let detail = (16, Z14.1 * 4 + 1, Z14.2 * 4 + 2);
        let rows = rows(6.0, &[3.0]);
        let line = winding();
        let from_ancestor = ScatterPattern {
            target: Some([detail.0, detail.1, detail.2]),
            ..scatter()
        };
        let pos = |v: Vec<ScatteredInstance>, t| {
            let mut g = global(&v.iter().map(|i| (i.x, i.y)).collect::<Vec<_>>(), t);
            g.sort_unstable();
            g
        };
        let via = pos(along(&from_ancestor, &rows, &line, Z14), Z14);
        let direct = pos(along(&scatter(), &rows, &line, detail), detail);
        assert!(!direct.is_empty());
        assert_eq!(via.len(), direct.len());
        for (a, b) in via.iter().zip(&direct) {
            assert!((a.0 as f64 - b.0 as f64).abs() < 2.0 && (a.1 as f64 - b.1 as f64).abs() < 2.0);
        }
    }

    #[test]
    fn a_fixed_heading_still_gives_each_instance_its_own_bits() {
        let s = ScatterPattern {
            heading: Some(90.0),
            ..scatter()
        };
        let mut bearings = vec![];
        s.instances_in(
            Z14,
            EXTENT,
            [0.0, 0.0, 512.0, 512.0],
            |_, _| true,
            |t| bearings.push(t.bearing),
        );
        assert!(bearings.len() > 10);
        assert!(
            bearings
                .iter()
                .all(|&b| (b - 90.0).abs() <= HEADING_JITTER as f32)
        );
        let distinct: std::collections::HashSet<_> = bearings.iter().map(|b| b.to_bits()).collect();
        assert!(distinct.len() > bearings.len() / 2);
    }

    #[test]
    fn full_detail_along_lines_is_where_a_tile_holds_every_crossing() {
        // 64 crossings across the tile: 40 075 km / 2^z / 64 <= 10 m at z16.
        assert_eq!(scatter().full_detail_zoom_along(10.0), 16);
    }
}
