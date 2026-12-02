use navara_core::{CRS, Ellipsoid, LLE};
use navara_math::Vec3;
use radians::Radians;

use crate::helpers::vec::{append_flatten_vec3, get_position};
use crate::ring::ring_endpoints_coincide;

use super::{
    attributes::{PolylineGeometryAttributes, generate_geometry_attributes},
    constants::{FLAT_LINE_DISTANCE_HIGH_STEP, WALL_INITIAL_MAX_HEIGHT, WALL_INITIAL_MIN_HEIGHT},
    helpers::{compute_right_normal, compute_vertex_miter_normal, interpolate_segment},
};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PolylineGeometry {
    pub attributes: PolylineGeometryAttributes,
    pub indices: Vec<u32>,
    /// A volume line's length from its first position to its last, in meters,
    /// measured like the lengths so far of its segments: the sum of the
    /// straight segments between the positions placed on the ellipsoid at
    /// height 0 (the wall bottom), after a segment longer than the granularity
    /// is split along the geodesic. Neither the positions' heights nor the
    /// terrain count. `None` for a flat line.
    pub line_length: Option<f64>,
}

pub const DEFAULT_POLYLINE_GRANULARITY_METERS: f64 = 9999.;

/// Shortest segment a volume polyline keeps: a position closer than this to
/// the one before it is dropped. Below it, the segment's direction and the
/// shaders' divisions by its length are noise.
const MIN_SEGMENT_LENGTH_METERS: f64 = 1e-3;

/// What a volume polyline's progress along its line (a gradient's `0` to `1`)
/// is measured on.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum LineProgress {
    /// The line has no progress.
    #[default]
    None,
    /// Its own length, as [`PolylineGeometry::line_length`] measures it.
    Length,
    /// Its length in Web Mercator, as MapLibre's `line-progress`: the
    /// positions are the part of a whole line between these two fractions of
    /// that line's length, and the progress runs between them.
    Mercator([f64; 2]),
}

pub struct PolylineGeometryOptions {
    pub positions: Vec<LLE<f64, Radians>>,
    pub granularity: f64,
    pub crs: CRS,
    pub clamp_to_ground: bool,
    pub use_rte: bool,
    /// Whether these positions are a polygon ring. A ring that repeats its
    /// first vertex is joined at that seam instead of capped twice; an open
    /// polyline keeps its end caps even when its endpoints happen to coincide,
    /// which is what a source line's `line-cap` styling means. Ring geometry
    /// that is not actually closed (a boundary run split at a tile clip edge)
    /// still gets caps.
    pub ring: bool,
    /// What the line's progress along it is measured on.
    pub progress: LineProgress,
}

impl Default for PolylineGeometryOptions {
    fn default() -> Self {
        Self {
            positions: Default::default(),
            crs: Default::default(),
            granularity: DEFAULT_POLYLINE_GRANULARITY_METERS,
            clamp_to_ground: false,
            use_rte: false,
            ring: false,
            progress: LineProgress::None,
        }
    }
}

/// Spreads `range` over a line's vertices by their cumulative `lengths`, which
/// start at zero: the first vertex takes `range[0]` and the last `range[1]`.
fn spread_progress(lengths: &[f64], range: [f64; 2]) -> Vec<f64> {
    let total = lengths.last().copied().unwrap_or(0.);
    lengths
        .iter()
        .map(|length| {
            let t = if total > 0. { length / total } else { 0. };
            range[0] + (range[1] - range[0]) * t
        })
        .collect()
}

/// Web Mercator in `[0, 1]` space of a latitude and longitude in radians, with
/// the latitude clamped where Web Mercator ends.
fn web_mercator(lat: f64, lng: f64) -> (f64, f64) {
    const MAX_LATITUDE: f64 = 85.051_128_779_806_59_f64 * std::f64::consts::PI / 180.;
    let lat = lat.clamp(-MAX_LATITUDE, MAX_LATITUDE);
    let tau = std::f64::consts::TAU;
    (
        lng / tau,
        (std::f64::consts::FRAC_PI_4 + lat / 2.).tan().ln() / tau,
    )
}

/// The progress at each wall vertex of a volume line: its length so far,
/// measured as `progress` says, over the line's.
fn wall_progress(
    progress: LineProgress,
    bottom_positions: &[f64],
    cartographics: &[f64],
) -> Option<Vec<f64>> {
    let cumulative = |points: Vec<(f64, f64, f64)>| {
        let mut so_far = 0.;
        let mut lengths = Vec::with_capacity(points.len());
        for (i, p) in points.iter().enumerate() {
            if i > 0 {
                let q = points[i - 1];
                so_far += ((p.0 - q.0).powi(2) + (p.1 - q.1).powi(2) + (p.2 - q.2).powi(2)).sqrt();
            }
            lengths.push(so_far);
        }
        lengths
    };
    match progress {
        LineProgress::None => None,
        LineProgress::Length => Some(spread_progress(
            &cumulative(
                bottom_positions
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .map(|p| (p[0], p[1], p[2]))
                    .collect(),
            ),
            [0., 1.],
        )),
        LineProgress::Mercator(range) => Some(spread_progress(
            &cumulative(
                cartographics
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| {
                        let (x, y) = web_mercator(c[0], c[1]);
                        (x, y, 0.)
                    })
                    .collect(),
            ),
            range,
        )),
    }
}

// Ref: https://github.com/CesiumGS/cesium/blob/165e0fb4fcc9a448b15de6a2df46db23c71fffda/packages/engine/Source/Core/GroundPolylineGeometry.js#L458
pub fn create_polyline_geometry(
    ellipsoid: Ellipsoid<f64>,
    options: PolylineGeometryOptions,
) -> Option<PolylineGeometry> {
    let granularity = options.granularity;
    let mut cartographics = match options.crs {
        CRS::Geographic => options.positions,

        // TODO: Convert it to geographic coordinates system
        CRS::Geocentric => unimplemented!(),
        CRS::ESPG { code: _code } => unimplemented!(),
    };

    // Only a polygon ring joins at its repeated vertex. An open polyline that
    // happens to return to its start keeps both caps, and a ring left open by
    // tile clipping has no repeated vertex to join.
    let xy = |c: &LLE<f64, Radians>| (c.lng.val(), c.lat.val());
    let closing_vertex = (options.ring
        && cartographics.len() > 3
        && ring_endpoints_coincide(
            xy(&cartographics[0]),
            xy(&cartographics[cartographics.len() - 1]),
        ))
    .then(|| cartographics.pop())
    .flatten();

    // A step that leaves the wall's bottom in place would make a zero-length
    // segment: one only in height (the wall is built at fixed heights), or
    // between two coordinates of one point (a longitude of ±180°, a pole).
    let bottom = |c: &LLE<f64, Radians>| get_position(ellipsoid, c, WALL_INITIAL_MIN_HEIGHT);
    let mut previous_bottom: Option<Vec3> = None;
    cartographics.retain(|cartographic| {
        let bottom = bottom(cartographic);
        let keep = previous_bottom
            .is_none_or(|previous| previous.distance(bottom) > MIN_SEGMENT_LENGTH_METERS);
        if keep {
            previous_bottom = Some(bottom);
        }
        keep
    });
    // The closing vertex stays, so the ring ends where it starts; the vertices
    // before it that its step would leave in place go instead.
    if let Some(closing_vertex) = closing_vertex {
        let closing_bottom = bottom(&closing_vertex);
        while cartographics
            .last()
            .is_some_and(|c| bottom(c).distance(closing_bottom) <= MIN_SEGMENT_LENGTH_METERS)
        {
            cartographics.pop();
        }
        cartographics.push(closing_vertex);
    }
    let closed_ring = closing_vertex.is_some() && cartographics.len() > 3;
    let cartographics_length = cartographics.len();

    if cartographics_length < 2 {
        return None;
    }

    // ----- Build heap-side arrays for positions, interpolated cartographics, and normals from which to compute vertices -----
    // We build a "wall" and then decompose it into separately connected component "volumes" because we need a lot
    // of information about the wall. Also, this simplifies interpolation.
    // Convention: "next" and "end" are locally forward to each segment of the wall,
    // and we are computing normals pointing towards the local right side of the vertices in each segment.
    let mut cartographics_array = vec![];
    let mut normals_array = vec![];
    let mut bottom_positions_array = vec![];
    let mut top_positions_array = vec![];

    // Start points

    let start_cartographic = cartographics[0];
    let next_cartographic = cartographics[1];

    let mut previous_bottom: Vec3;
    let mut next_bottom = get_position(ellipsoid, &next_cartographic, WALL_INITIAL_MIN_HEIGHT);
    let mut vertex_bottom = get_position(ellipsoid, &start_cartographic, WALL_INITIAL_MIN_HEIGHT);
    let mut vertex_top = get_position(ellipsoid, &start_cartographic, WALL_INITIAL_MAX_HEIGHT);

    // A ring's first and last vertex are the same position, so both ends of the
    // seam take the miter between the closing and the opening segment. End caps
    // there would leave the corner open — the two wall ends would meet at an
    // angle with nothing filling the wedge between them.
    let seam_normal = closed_ring.then(|| {
        let previous_bottom = get_position(
            ellipsoid,
            &cartographics[cartographics_length - 2],
            WALL_INITIAL_MIN_HEIGHT,
        );
        compute_vertex_miter_normal(previous_bottom, vertex_bottom, vertex_top, next_bottom)
    });

    let mut vertex_normal = seam_normal.unwrap_or_else(|| {
        compute_right_normal(
            &start_cartographic,
            &next_cartographic,
            WALL_INITIAL_MAX_HEIGHT,
            ellipsoid,
        )
    });

    append_flatten_vec3(&mut normals_array, &vertex_normal);
    append_flatten_vec3(&mut bottom_positions_array, &vertex_bottom);
    append_flatten_vec3(&mut top_positions_array, &vertex_top);
    cartographics_array.append(&mut vec![
        start_cartographic.lat.val(),
        start_cartographic.lng.val(),
    ]);

    interpolate_segment(
        ellipsoid,
        start_cartographic,
        next_cartographic,
        WALL_INITIAL_MIN_HEIGHT,
        WALL_INITIAL_MAX_HEIGHT,
        granularity,
        |normal, bottom, top, cart| {
            append_flatten_vec3(&mut normals_array, &normal);
            append_flatten_vec3(&mut bottom_positions_array, &bottom);
            append_flatten_vec3(&mut top_positions_array, &top);
            cartographics_array.append(&mut vec![cart.lat.val(), cart.lng.val()]);
        },
    );

    // All in-between points
    for i in 1..(cartographics_length - 1) {
        previous_bottom = vertex_bottom;
        vertex_bottom = next_bottom;

        let vertex_cartographic = cartographics[i];
        vertex_top = get_position(ellipsoid, &vertex_cartographic, WALL_INITIAL_MAX_HEIGHT);
        next_bottom = get_position(ellipsoid, &cartographics[i + 1], WALL_INITIAL_MIN_HEIGHT);

        vertex_normal =
            compute_vertex_miter_normal(previous_bottom, vertex_bottom, vertex_top, next_bottom);

        append_flatten_vec3(&mut normals_array, &vertex_normal);
        append_flatten_vec3(&mut bottom_positions_array, &vertex_bottom);
        append_flatten_vec3(&mut top_positions_array, &vertex_top);
        cartographics_array.append(&mut vec![
            vertex_cartographic.lat.val(),
            vertex_cartographic.lng.val(),
        ]);

        interpolate_segment(
            ellipsoid,
            cartographics[i],
            cartographics[i + 1],
            WALL_INITIAL_MIN_HEIGHT,
            WALL_INITIAL_MAX_HEIGHT,
            granularity,
            |normal, bottom, top, cart| {
                append_flatten_vec3(&mut normals_array, &normal);
                append_flatten_vec3(&mut bottom_positions_array, &bottom);
                append_flatten_vec3(&mut top_positions_array, &top);
                cartographics_array.append(&mut vec![cart.lat.val(), cart.lng.val()]);
            },
        )
    }

    // End points

    let end_cartographic = cartographics[cartographics_length - 1];
    let pre_end_cartographic = cartographics[cartographics_length - 2];

    vertex_bottom = get_position(ellipsoid, &end_cartographic, WALL_INITIAL_MIN_HEIGHT);
    vertex_top = get_position(ellipsoid, &end_cartographic, WALL_INITIAL_MAX_HEIGHT);

    vertex_normal = seam_normal.unwrap_or_else(|| {
        compute_right_normal(
            &pre_end_cartographic,
            &end_cartographic,
            WALL_INITIAL_MAX_HEIGHT,
            ellipsoid,
        )
    });

    append_flatten_vec3(&mut normals_array, &vertex_normal);
    append_flatten_vec3(&mut bottom_positions_array, &vertex_bottom);
    append_flatten_vec3(&mut top_positions_array, &vertex_top);
    cartographics_array.append(&mut vec![
        end_cartographic.lat.val(),
        end_cartographic.lng.val(),
    ]);

    let wall_progress = wall_progress(
        options.progress,
        &bottom_positions_array,
        &cartographics_array,
    );
    let (attributes, indices, line_length) = generate_geometry_attributes(
        bottom_positions_array,
        top_positions_array,
        normals_array,
        cartographics_array,
        options.clamp_to_ground,
        options.use_rte,
        closed_ring,
        wall_progress,
    );

    Some(PolylineGeometry {
        attributes,
        indices,
        line_length: Some(line_length),
    })
}

/// Result of a miter joint computation at a polyline point.
///
/// Contains the 2D miter normal direction and the signed miter length used to
/// offset vertices perpendicular to the polyline in the vertex shader.
struct MiterJoint {
    /// Unit-length 2D normal pointing perpendicular to the miter joint.
    /// For endpoints this equals the segment's perpendicular; for interior
    /// points it is the perpendicular of the angular bisector between the
    /// incoming and outgoing segment directions.
    normal: (f32, f32),
    /// Scalar that the shader multiplies with `normal * halfWidth` to produce
    /// the final vertex offset.  Equals `1 / dot(miter_normal, segment_normal)`
    /// so that the projected thickness stays constant regardless of the corner
    /// angle.  Clamped to `[-MITER_LIMIT, MITER_LIMIT]` to prevent spike
    /// artifacts at very sharp angles.
    length: f32,
    /// True when the miter length was clamped to `MITER_LIMIT`.  At clamped
    /// joints the offset does not reach the true intersection of the two offset
    /// edges, leaving a triangular gap on the convex (outside) side of the
    /// corner.  The caller should emit an extra **bevel triangle** to fill it.
    clamped: bool,
}

/// Maximum ratio between the miter length and the half-width.
/// Angles sharper than ~30 degrees are clamped to this value, producing a
/// bevel-like visual that avoids excessively long spikes.
const MITER_LIMIT: f32 = 2.0;

/// Compute the miter joint for a single point in a flat polyline.
///
/// `seg_dirs` contains the unit direction vectors of each segment.
/// `point_index` is the index of the current point (0-based).
/// `point_count` is the total number of points.
///
/// # Algorithm
///
/// * **Endpoints** (first / last) of an open polyline: The miter normal is
///   simply the 90-degree rotation of the adjacent segment direction and the
///   length is 1.0 (no angular correction needed).
///
/// * **Ring seam** (`closed`): the first and last point are the same position,
///   so both take the miter between the last and the first segment — end caps
///   there would leave the seam corner open.
///
/// * **Interior points**: The tangent bisector is computed by summing the
///   incoming and outgoing unit directions and normalising.  The miter normal
///   is the perpendicular of that bisector.  The miter length is derived from
///   `1 / dot(miter_normal, segment_normal)` which compensates for the angle
///   so that the visible stroke width remains constant.
///
/// * **Hairpin turns** (nearly 180-degree reversal): When the two directions
///   almost cancel out, the tangent sum approaches zero and normalization
///   becomes unstable.  In this case we fall back to the incoming segment's
///   perpendicular with length 1.0.
fn compute_flat_miter(
    seg_dirs: &[(f32, f32)],
    point_index: usize,
    point_count: usize,
    closed: bool,
) -> MiterJoint {
    let seg_count = point_count - 1;
    let cap = |dir: (f32, f32)| MiterJoint {
        normal: perp(dir),
        length: 1.0,
        clamped: false,
    };

    // Which segments meet at this point. A ring's two ends meet at the seam, so
    // both bisect the closing and the opening segment and land on the same
    // joint; an open polyline's ends get a plain cap.
    let (incoming, outgoing) = if point_index == 0 {
        if !closed {
            return cap(seg_dirs[0]);
        }
        (seg_count - 1, 0)
    } else if point_index == point_count - 1 {
        if !closed {
            return cap(seg_dirs[seg_count - 1]);
        }
        (seg_count - 1, 0)
    } else {
        (point_index - 1, point_index)
    };

    // Bisect the angle between the two segments
    let (dx0, dy0) = seg_dirs[incoming]; // incoming segment direction
    let (dx1, dy1) = seg_dirs[outgoing]; // outgoing segment direction

    // Sum of the two unit directions gives the (unnormalised) angular bisector
    let tx = dx0 + dx1;
    let ty = dy0 + dy1;
    let t_len = (tx * tx + ty * ty).sqrt();

    if t_len < 1e-6 {
        // Hairpin: directions nearly cancel → fall back to incoming perpendicular
        return MiterJoint {
            normal: (-dy0, dx0),
            length: 1.0,
            clamped: false,
        };
    }

    // Miter normal = perpendicular of the normalised bisector (rotated 90 degrees)
    let miter_nx = -ty / t_len;
    let miter_ny = tx / t_len;

    // Perpendicular of the incoming segment (used as the reference for scaling)
    let seg_nx = -dy0;
    let seg_ny = dx0;

    // dot(miter_normal, segment_normal) tells us how much to stretch the offset
    // so that the projected width on the segment stays equal to the desired width.
    let dot = miter_nx * seg_nx + miter_ny * seg_ny;
    let unclamped = if dot.abs() < 1e-6 { 1.0 } else { 1.0 / dot };
    let length = unclamped.clamp(-MITER_LIMIT, MITER_LIMIT);

    MiterJoint {
        normal: (miter_nx, miter_ny),
        length,
        clamped: length != unclamped,
    }
}

/// Vertex indices assigned to each polyline point.
///
/// For unclamped miter joints only two vertices are emitted (shared by both
/// adjacent segments).  For clamped joints three vertices are emitted: one
/// shared **inside** vertex and two separate **outside** vertices, one aligned
/// with the incoming segment perpendicular and one with the outgoing.
///
/// The `incoming_*` pair is used by the segment arriving at this point;
/// the `outgoing_*` pair is used by the segment departing from it.
#[derive(Clone, Copy)]
struct PointJoin {
    incoming_left: u32,
    incoming_right: u32,
    outgoing_left: u32,
    outgoing_right: u32,
}

/// Appends a copy of `source` whose distance along the line is `distance`, and
/// returns its index.
fn duplicate_vertex_at_distance(
    flat_positions: &mut Vec<f32>,
    right_normal_and_tex_y: &mut Vec<f32>,
    vertex_count: &mut u32,
    source: u32,
    distance: f32,
) -> u32 {
    let source = source as usize;
    flat_positions.extend_from_within(source * 3..source * 3 + 3);
    right_normal_and_tex_y.extend_from_within(source * 4..source * 4 + 4);
    let index = *vertex_count;
    right_normal_and_tex_y[index as usize * 4 + 2] = distance;
    *vertex_count += 1;
    index
}

/// `1` when a flat line's end point `position` is an end of the line itself,
/// `0` when a tile clip cut the line there, for a source that does not tell
/// which (a vector tile). A tile clips its lines on or outside its own square,
/// `[-1, 1]` in the flat positions' units, so only an end strictly inside that
/// square is taken as the line's own. An end outside the square is capped by
/// the tile it lies in, and its cap is cut at that tile's edge; an end on the
/// edge gets no cap from either tile.
fn guess_flat_line_end_mask(position: navara_math::Vec3) -> u32 {
    (position.x.abs() < 1. && position.y.abs() < 1.) as u32
}

/// Compute the 90-degree-counterclockwise perpendicular ("left normal") of
/// a 2D unit direction vector `(dx, dy)`.
#[inline]
fn perp(dir: (f32, f32)) -> (f32, f32) {
    (-dir.1, dir.0)
}

/// Options for creating flat polyline geometry in Cartesian coordinates
pub struct FlatPolylineGeometryOptions {
    /// Positions in Cartesian coordinates (already converted from source CRS).
    /// The first one's z is its distance along the original line the positions
    /// were clipped out of, in the positions' units; zero for a whole line.
    pub positions: Vec<navara_math::Vec3>,
    /// Line width
    pub width: f32,
    /// Whether these positions are a polygon ring; see
    /// [`PolylineGeometryOptions::ring`].
    pub ring: bool,
    /// Whether the first and last positions are ends of the line itself or
    /// points where a tile clip cut it; see [`crate::PolylineFlags::ends`].
    pub ends: Option<(bool, bool)>,
    /// The fractions of the whole line's length at which these positions start
    /// and end, as [`LineProgress::Mercator`]; `None` when unknown. The
    /// positions' units are Web Mercator's, so the progress runs between them
    /// by the positions' own length.
    pub progress: Option<[f64; 2]>,
}

impl Default for FlatPolylineGeometryOptions {
    fn default() -> Self {
        Self {
            positions: vec![],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        }
    }
}

/// Creates a flat polyline geometry from positions in Cartesian coordinates.
/// This function creates simple quad strips for the polyline, suitable for 2D texture rendering.
/// The geometry uses X/Y positions for the flat plane.
pub fn create_flat_polyline_geometry(
    options: FlatPolylineGeometryOptions,
) -> Option<PolylineGeometry> {
    // A repeated position would make a segment without a direction.
    let mut positions = options.positions;
    positions.dedup_by(|a, b| a.x == b.x && a.y == b.y);
    let positions = &positions;

    if positions.len() < 2 {
        return None;
    }

    let n = positions.len();

    // A polygon ring repeats its first position at the end; that seam takes a
    // miter joint instead of two end caps. Open polylines keep their caps even
    // when the endpoints coincide, and a ring split at a tile clip edge has no
    // repeated vertex to join.
    let closed = options.ring
        && n > 3
        && ring_endpoints_coincide(
            (positions[0].x, positions[0].y),
            (positions[n - 1].x, positions[n - 1].y),
        );

    let mut flat_positions = vec![];
    let mut right_normal_and_tex_y = vec![];
    let mut indices = vec![];

    // Precompute per-segment unit direction vectors and the distance along the
    // line at each point
    let seg_count = n - 1;
    let mut seg_dirs: Vec<(f32, f32)> = Vec::with_capacity(seg_count);
    let mut distances: Vec<f32> = Vec::with_capacity(n);
    let mut distance = 0.0f64;
    distances.push(0.0);
    for i in 0..seg_count {
        let p0 = positions[i];
        let p1 = positions[i + 1];
        let dx = (p1.x - p0.x) as f32;
        let dy = (p1.y - p0.y) as f32;
        let len = (dx * dx + dy * dy).sqrt();
        distance += ((p1.x - p0.x).powi(2) + (p1.y - p0.y).powi(2)).sqrt();
        distances.push(distance as f32);

        if len < 1e-10 {
            seg_dirs.push((0.0, 0.0));
        } else {
            seg_dirs.push((dx / len, dy / len));
        }
    }

    // Helper: push one vertex into all attribute arrays.
    // `normal` and `miter_len` encode the offset the vertex shader will apply:
    //   final_pos = position + normal * (lineWidth/2) * miter_len
    // The attribute's z is the distance along the line, written per point
    // after its vertices are pushed.
    let mut vertex_count = 0u32;
    let push_vertex = |flat_positions: &mut Vec<f32>,
                       right_normal_and_tex_y: &mut Vec<f32>,
                       vertex_count: &mut u32,
                       px: f32,
                       py: f32,
                       normal: (f32, f32),
                       miter_len: f32|
     -> u32 {
        let idx = *vertex_count;
        flat_positions.extend_from_slice(&[px, py, 0.0]);
        right_normal_and_tex_y.extend_from_slice(&[normal.0, normal.1, 0.0, miter_len]);
        *vertex_count += 1;
        idx
    };

    // ── Per-point vertex emission ──
    //
    // Each polyline point emits either 2 or 3 vertices, depending on whether
    // the miter was clamped — except a ring's repeated last point, which
    // reuses the seam joint the first point built:
    //
    //   Unclamped (normal case):
    //     2 vertices — one left (+miter_len) and one right (−miter_len).
    //     Both adjacent segments share these vertices at the corner.
    //
    //   Clamped (sharp angle):
    //     3 vertices — one shared **inside** vertex (compressed miter) and
    //     two separate **outside** vertices whose normals match the incoming
    //     and outgoing segment perpendiculars.  A bevel triangle connects the
    //     three to fill the gap that clamping would otherwise leave on the
    //     convex side of the turn.
    //
    // `joins[i]` records which vertex indices the incoming / outgoing
    // segments should reference for point i.

    let mut joins: Vec<PointJoin> = Vec::with_capacity(n);
    let mut bevel_indices: Vec<(u32, u32, u32)> = vec![];

    for (i, p) in positions.iter().enumerate() {
        // A ring's repeated last point is the seam corner the loop already
        // passed at i == 0. Reusing that joint keeps the corner a single set of
        // vertices, so a clamped seam gets its bevel exactly once.
        if closed && i == n - 1 {
            // The closing segment ends at the full length while the seam's own
            // vertices start at zero, so it gets copies that differ only in
            // the distance.
            let seam = joins[0];
            let incoming_left = duplicate_vertex_at_distance(
                &mut flat_positions,
                &mut right_normal_and_tex_y,
                &mut vertex_count,
                seam.incoming_left,
                distances[i],
            );
            let incoming_right = duplicate_vertex_at_distance(
                &mut flat_positions,
                &mut right_normal_and_tex_y,
                &mut vertex_count,
                seam.incoming_right,
                distances[i],
            );
            joins.push(PointJoin {
                incoming_left,
                incoming_right,
                ..seam
            });
            continue;
        }

        let first_vertex = vertex_count as usize;
        let px = p.x as f32;
        let py = p.y as f32;
        let miter = compute_flat_miter(&seg_dirs, i, n, closed);

        if miter.clamped {
            // Which segments meet here — the seam joins the closing segment to
            // the opening one. Open endpoints take a cap, which never clamps.
            let (incoming, outgoing) = if i == 0 {
                (seg_count - 1, 0)
            } else {
                (i - 1, i)
            };

            // Sharp corner — emit 3 vertices with a bevel triangle.
            //
            // Determine the turn direction via cross product of adjacent
            // segment directions:
            //   cross > 0  →  left turn  →  outside is on the right
            //   cross < 0  →  right turn →  outside is on the left
            let (dx0, dy0) = seg_dirs[incoming];
            let (dx1, dy1) = seg_dirs[outgoing];
            let cross = dx0 * dy1 - dy0 * dx1;

            let in_perp = perp(seg_dirs[incoming]);
            let out_perp = perp(seg_dirs[outgoing]);

            if cross < 0.0 {
                // Right turn: outside is on the left (+length) side.
                let incoming_left = push_vertex(
                    &mut flat_positions,
                    &mut right_normal_and_tex_y,
                    &mut vertex_count,
                    px,
                    py,
                    in_perp,
                    1.0,
                );
                let inside_right = push_vertex(
                    &mut flat_positions,
                    &mut right_normal_and_tex_y,
                    &mut vertex_count,
                    px,
                    py,
                    miter.normal,
                    -miter.length,
                );
                let outgoing_left = push_vertex(
                    &mut flat_positions,
                    &mut right_normal_and_tex_y,
                    &mut vertex_count,
                    px,
                    py,
                    out_perp,
                    1.0,
                );

                // Bevel triangle (CCW winding)
                bevel_indices.push((incoming_left, inside_right, outgoing_left));

                joins.push(PointJoin {
                    incoming_left,
                    incoming_right: inside_right,
                    outgoing_left,
                    outgoing_right: inside_right,
                });
            } else {
                // Left turn: outside is on the right (−length) side.
                let inside_left = push_vertex(
                    &mut flat_positions,
                    &mut right_normal_and_tex_y,
                    &mut vertex_count,
                    px,
                    py,
                    miter.normal,
                    miter.length,
                );
                let incoming_right = push_vertex(
                    &mut flat_positions,
                    &mut right_normal_and_tex_y,
                    &mut vertex_count,
                    px,
                    py,
                    in_perp,
                    -1.0,
                );
                let outgoing_right = push_vertex(
                    &mut flat_positions,
                    &mut right_normal_and_tex_y,
                    &mut vertex_count,
                    px,
                    py,
                    out_perp,
                    -1.0,
                );

                // Bevel triangle (CCW winding)
                bevel_indices.push((incoming_right, outgoing_right, inside_left));

                joins.push(PointJoin {
                    incoming_left: inside_left,
                    incoming_right,
                    outgoing_left: inside_left,
                    outgoing_right,
                });
            }
        } else {
            // Normal miter (unclamped) or endpoint — emit 2 shared vertices.
            let left = push_vertex(
                &mut flat_positions,
                &mut right_normal_and_tex_y,
                &mut vertex_count,
                px,
                py,
                miter.normal,
                miter.length,
            );
            let right = push_vertex(
                &mut flat_positions,
                &mut right_normal_and_tex_y,
                &mut vertex_count,
                px,
                py,
                miter.normal,
                -miter.length,
            );

            joins.push(PointJoin {
                incoming_left: left,
                incoming_right: right,
                outgoing_left: left,
                outgoing_right: right,
            });
        }

        for vertex in first_vertex..vertex_count as usize {
            right_normal_and_tex_y[vertex * 4 + 2] = distances[i];
        }
    }

    // ── Index generation ──
    //
    // Each segment emits a quad (2 triangles) connecting the outgoing side of
    // the start point to the incoming side of the end point.  Bevel triangles
    // at clamped joints are appended afterwards.

    for i in 0..seg_count {
        let from = &joins[i];
        let to = &joins[i + 1];

        indices.push(from.outgoing_left);
        indices.push(from.outgoing_right);
        indices.push(to.incoming_left);

        indices.push(from.outgoing_right);
        indices.push(to.incoming_right);
        indices.push(to.incoming_left);
    }

    for (a, b, c) in bevel_indices {
        indices.push(a);
        indices.push(b);
        indices.push(c);
    }

    if flat_positions.is_empty() {
        return None;
    }

    // The distance along the original line, from where its first position lies
    // on it. Every vertex of the line shares one high part.
    let line_start = positions[0].z;
    let line_start_high =
        (line_start / FLAT_LINE_DISTANCE_HIGH_STEP).floor() * FLAT_LINE_DISTANCE_HIGH_STEP;
    let line_start_low = (line_start - line_start_high) as f32;
    let line_length = distances[n - 1];
    // Every tile that holds an end of the line, its own or one in its clip
    // buffer, caps it; the bake keeps only the part inside the tile. An end
    // outside a tile by more than the buffer but by less than half the line
    // width has its cap cut at that tile's edge, as the line's sides are.
    let line_ends = match options.ends {
        _ if closed => 0,
        Some((start, end)) => start as u32 | (end as u32) << 1,
        None => {
            guess_flat_line_end_mask(positions[0]) | guess_flat_line_end_mask(positions[n - 1]) << 1
        }
    };
    let mut line_distance_and_ends = Vec::with_capacity(vertex_count as usize * 4);
    for vertex in 0..vertex_count as usize {
        line_distance_and_ends.extend_from_slice(&[
            line_start_high as f32,
            line_start_low + right_normal_and_tex_y[vertex * 4 + 2],
            line_length,
            line_ends as f32,
        ]);
    }

    // Every vertex's distance along the line, cap and seam copies included,
    // spread over the range.
    let line_progress = options.progress.map(|[start, end]| {
        let length = f64::from(line_length);
        let progress = (0..vertex_count as usize)
            .map(|vertex| {
                let distance = f64::from(right_normal_and_tex_y[vertex * 4 + 2]);
                let t = if length > 0. {
                    (distance / length).clamp(0., 1.)
                } else {
                    0.
                };
                (start + (end - start) * t) as f32
            })
            .collect();
        crate::FloatAttribute::new(progress, 1)
    });

    Some(PolylineGeometry {
        attributes: PolylineGeometryAttributes {
            position: crate::FloatAttribute::new(flat_positions, 3),
            position_high: None,
            position_low: None,
            start: None,
            start_high: None,
            start_low: None,
            forward_offset: None,
            end_high: None,
            end_low: None,
            start_normal_and_length_high: None,
            end_normal_and_segment_length: None,
            right_normal_and_line_length: crate::FloatAttribute::new(right_normal_and_tex_y, 4),
            batch_ids: None,
            batch_index: None,
            line_segments: None,
            line_distance_and_ends: Some(crate::FloatAttribute::new(line_distance_and_ends, 4)),
            line_progress,
        },
        indices,
        line_length: None,
    })
}

#[cfg(test)]
mod test {
    use navara_core::{EncodedVec3, LLE, WGS84_64};
    use radians::Degrees;

    use super::{
        FlatPolylineGeometryOptions, LineProgress, PolylineGeometryOptions,
        create_flat_polyline_geometry, create_polyline_geometry, perp, web_mercator,
    };

    #[test]
    fn it_computes_positions_and_attributes_for_polylines() {
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0., 0.).rad(),
                ],
                granularity: 0.0,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(geometry.indices.len(), 36);
        assert_eq!(geometry.attributes.position.data.len(), 24);

        // let values = geometry
        //     .attributes
        //     .end_normal_and_segment_length
        //     .data;
        // for i in 0..4 {
        //     let index = i * 4 + 3;
        //     assert_eq!(values[index].sin(), 1.0);
        // }

        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0., 0.).rad(),
                ],
                granularity: 600.0,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(geometry.indices.len(), 72);
        assert_eq!(geometry.attributes.position.data.len(), 48);

        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.0201, 0., 0.).rad(),
                ],
                granularity: 600.0,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(geometry.indices.len(), 36 * 3);
        assert_eq!(geometry.attributes.position.data.len(), 24 * 3);
    }

    #[test]
    fn closed_ring_keeps_its_closing_segment() {
        let square = |close: bool| {
            let mut positions = vec![
                LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad(),
                LLE::<f64, Degrees>::from_float(0.02, 0.01, 0.).rad(),
                LLE::<f64, Degrees>::from_float(0.02, 0.02, 0.).rad(),
                LLE::<f64, Degrees>::from_float(0.01, 0.02, 0.).rad(),
            ];
            if close {
                positions.push(LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad());
            }
            create_polyline_geometry(
                WGS84_64,
                PolylineGeometryOptions {
                    positions,
                    granularity: 0.0,
                    ..Default::default()
                },
            )
            .unwrap()
        };
        let open = square(false);
        let closed = square(true);
        // A closed ring renders one more segment than the open path.
        assert!(
            closed.attributes.position.data.len() > open.attributes.position.data.len(),
            "closing segment was dropped"
        );
    }

    #[test]
    fn vertical_step_makes_no_zero_length_segment() {
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0.01, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0.01, 10.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0.02, 10.).rad(),
                ],
                granularity: 0.0,
                use_rte: true,
                ..Default::default()
            },
        )
        .unwrap();

        let table = &geometry.attributes.line_segments.unwrap().data;
        assert_eq!(table.len(), 2 * crate::polyline::LINE_SEGMENT_TEXELS * 4);
        assert!(
            geometry
                .attributes
                .position
                .data
                .iter()
                .all(|v| v.is_finite())
        );
    }

    #[test]
    fn one_point_named_twice_makes_no_zero_length_segment() {
        let segment_count = |positions: [(f64, f64); 3]| {
            let geometry = create_polyline_geometry(
                WGS84_64,
                PolylineGeometryOptions {
                    positions: positions
                        .iter()
                        .map(|&(lng, lat)| LLE::<f64, Degrees>::from_float(lng, lat, 0.).rad())
                        .collect(),
                    granularity: 0.0,
                    use_rte: true,
                    ..Default::default()
                },
            )
            .unwrap();
            let table = geometry.attributes.line_segments.unwrap().data;
            table.len() / (crate::polyline::LINE_SEGMENT_TEXELS * 4)
        };
        assert_eq!(segment_count([(179.9, 0.), (180., 0.), (-180., 0.)]), 1);
        assert_eq!(segment_count([(0., 89.9), (0., 90.), (90., 90.)]), 1);
    }

    #[test]
    fn path_closed_only_in_2d_is_not_reclosed() {
        // A ramp returning over its start point at a different height is an
        // open path: re-closing it would append a zero-length segment whose
        // normal computation yields NaN.
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0.01, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0.02, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.01, 0.01, 100.).rad(),
                ],
                granularity: 0.0,
                ..Default::default()
            },
        )
        .unwrap();

        let assert_finite = |data: &[f32], name: &str| {
            assert!(
                data.iter().all(|v| v.is_finite()),
                "{name} contains non-finite values"
            );
        };
        assert_finite(&geometry.attributes.position.data, "position");
        assert_finite(
            &geometry.attributes.right_normal_and_line_length.data,
            "right_normal_and_line_length",
        );
        if let Some(attr) = &geometry.attributes.start_normal_and_length_high {
            assert_finite(&attr.data, "start_normal_and_length_high");
        }
        if let Some(attr) = &geometry.attributes.end_normal_and_segment_length {
            assert_finite(&attr.data, "end_normal_and_segment_length");
        }
    }

    /// Segments in a volume line's segment table.
    fn volume_segment_count(positions: Vec<navara_core::LLE<f64, radians::Radians>>) -> usize {
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions,
                granularity: 0.0,
                use_rte: true,
                ..Default::default()
            },
        )
        .unwrap();
        geometry.attributes.line_segments.unwrap().data.len()
            / (crate::polyline::LINE_SEGMENT_TEXELS * 4)
    }

    #[test]
    fn line_through_one_vertex_twice_keeps_every_vertex() {
        // standard: Cesium GroundPolylineGeometry (arrayRemoveDuplicates removes adjacent duplicates only)
        // ref: https://github.com/CesiumGS/cesium/blob/165e0fb4fcc9a448b15de6a2df46db23c71fffda/packages/engine/Source/Core/GroundPolylineGeometry.js#L591
        let figure_eight = [
            (0.0, 0.0),
            (0.1, 0.1),
            (0.2, 0.0),
            (0.2, 0.2),
            (0.1, 0.1),
            (0.0, 0.2),
        ];
        let positions = figure_eight
            .iter()
            .map(|&(lng, lat)| LLE::<f64, Degrees>::from_float(lng, lat, 0.).rad())
            .collect();
        assert_eq!(volume_segment_count(positions), 5);
    }

    #[test]
    fn line_keeps_vertices_a_third_of_a_meter_apart() {
        // standard: Cesium GroundPolylineGeometry removes a position equal to the one before it (Cartographic.equalsEpsilon, 1e-10 rad); a volume line drops a position whose wall bottom lies within 1 mm of the one before it, a superset of that
        // ref: https://github.com/CesiumGS/cesium/blob/165e0fb4fcc9a448b15de6a2df46db23c71fffda/packages/engine/Source/Core/GroundPolylineGeometry.js#L591
        // Two positions 0.3 m apart along a parallel (5.8e-8 rad at 35.6°N)
        // are two segment ends.
        let lng = f64::from(139.7_f64.to_radians() as f32);
        let lat = 35.6_f64.to_radians();
        let at = |lng: f64, lat: f64| LLE::<f64, radians::Radians>::from_float(lng, lat, 0.);
        let a = at(lng, lat);
        let b = at(lng + 5.8e-8, lat);
        let bottom = |p| crate::helpers::vec::get_position(WGS84_64, &p, 0.);
        assert!((bottom(a).distance(bottom(b)) - 0.3).abs() < 0.01);
        assert_eq!(volume_segment_count(vec![a, b, at(lng, lat + 1e-5)]), 2);
    }

    #[test]
    fn it_computes_flat_polyline_geometry() {
        use navara_math::Vec3;

        // Single segment: 2 points = 4 vertices and 6 indices.
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![Vec3::new(0.0, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0)],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        assert_eq!(geometry.indices.len(), 6);
        assert_eq!(geometry.attributes.position.data.len() / 3, 4);

        // Two segments, moderate angle (unclamped miter): 3 points = 6 vertices,
        // 12 indices
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(2.0, 1.0, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        assert_eq!(geometry.indices.len(), 12);
        assert_eq!(geometry.attributes.position.data.len() / 3, 6);
    }

    #[test]
    fn flat_polyline_miter_collinear() {
        use navara_math::Vec3;

        // Collinear points: miter normal should equal segment perpendicular, miter_len = 1.0
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(2.0, 0.0, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        // Interior point (index 1) is unclamped → 2 vertices at indices 2 and 3
        let rnty = &geometry.attributes.right_normal_and_line_length.data;
        let miter_len = rnty[2 * 4 + 3]; // vertex 2 (point 1, left side), w component
        assert!(
            (miter_len - 1.0).abs() < 1e-5,
            "expected miter_len ~1.0 for collinear, got {miter_len}"
        );
    }

    #[test]
    fn flat_polyline_miter_right_angle() {
        use navara_math::Vec3;

        // Right angle turn (unclamped): miter_len should be sqrt(2) ≈ 1.414
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(1.0, 1.0, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        // Unclamped → 2 vertices for interior point, at indices 2 and 3
        let rnty = &geometry.attributes.right_normal_and_line_length.data;
        let miter_len = rnty[2 * 4 + 3]; // interior left vertex, w component
        let expected = std::f32::consts::SQRT_2;
        assert!(
            (miter_len - expected).abs() < 1e-4,
            "expected miter_len ~{expected} for right angle, got {miter_len}"
        );
    }

    #[test]
    fn closed_ring_miters_its_seam() {
        // A ring whose seam corner turns by `seam_deg`; `close` repeats the
        // first vertex at the end.
        let ring = |seam_deg: f64, close: bool| {
            let r = 0.005;
            let a: f64 = seam_deg.to_radians();
            let mut positions = vec![
                LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad(),
                LLE::<f64, Degrees>::from_float(0.01 + r, 0.01, 0.).rad(),
                LLE::<f64, Degrees>::from_float(0.01 + r, 0.01 + r, 0.).rad(),
                LLE::<f64, Degrees>::from_float(0.01 + r * a.cos(), 0.01 + r * a.sin(), 0.).rad(),
            ];
            if close {
                positions.push(LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad());
            }
            create_polyline_geometry(
                WGS84_64,
                PolylineGeometryOptions {
                    positions,
                    granularity: 0.0,
                    ring: true,
                    ..Default::default()
                },
            )
            .unwrap()
        };

        // The wall's first start plane and its last end plane both sit at the
        // ring's repeated vertex. A joined seam puts them on one plane, so the
        // two normals are collinear — they face opposite ways at a plain miter
        // and the same way once the miter is broken, which is exactly how every
        // interior joint pairs up.
        let seam_planes_cross = |geometry: &super::PolylineGeometry| {
            let starts = &geometry
                .attributes
                .start_normal_and_length_high
                .as_ref()
                .unwrap()
                .data;
            let ends = &geometry
                .attributes
                .end_normal_and_segment_length
                .as_ref()
                .unwrap()
                .data;
            let last = geometry.attributes.position.data.len() / 3 - 1;
            let s = [starts[0], starts[1], starts[2]];
            let e = [ends[last * 4], ends[last * 4 + 1], ends[last * 4 + 2]];
            [
                s[1] * e[2] - s[2] * e[1],
                s[2] * e[0] - s[0] * e[2],
                s[0] * e[1] - s[1] * e[0],
            ]
            .iter()
            .fold(0.0_f32, |m, c| m.max(c.abs()))
        };

        // A right-angled seam takes a plain miter; a sharp one breaks it. Both
        // have to keep the two ends on one plane.
        for seam_deg in [90., 40.] {
            let cross = seam_planes_cross(&ring(seam_deg, true));
            assert!(
                cross < 1e-5,
                "seam planes are not collinear at {seam_deg} degrees: cross {cross}"
            );
        }

        // An open polyline whose endpoints coincide keeps its caps: closure is
        // the source geometry's type, not a property of the coordinates.
        let coincident_but_open = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.015, 0.01, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.015, 0.015, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.0126, 0.0132, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.01, 0.01, 0.).rad(),
                ],
                granularity: 0.0,
                ring: false,
                ..Default::default()
            },
        )
        .unwrap();
        let cross = seam_planes_cross(&coincident_but_open);
        assert!(
            cross > 1e-3,
            "a non-ring polyline must keep its caps: cross {cross}"
        );

        // The same vertices left open keep their per-segment end caps, which
        // sit on different planes: the assertion above is about closure, not
        // about the shape itself. (A 90-degree seam is a poor control here —
        // that ring's first and last segment run antiparallel, so their caps
        // land on one plane by coincidence.)
        let open_cross = seam_planes_cross(&ring(40., false));
        assert!(
            open_cross > 1e-3,
            "open polyline unexpectedly shares its end plane: cross {open_cross}"
        );
    }

    #[test]
    fn flat_closed_ring_miters_its_seam() {
        use navara_math::Vec3;

        // A square ring: the repeated first position closes it, so the seam
        // must be mitered like any other corner instead of capped twice.
        let ring = |close: bool| {
            let mut positions = vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(1.0, 1.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
            ];
            if close {
                positions.push(Vec3::new(0.0, 0.0, 0.0));
            }
            create_flat_polyline_geometry(FlatPolylineGeometryOptions {
                positions,
                width: 1.0,
                ring: true,
                ends: None,
                progress: None,
            })
            .unwrap()
        };

        let closed = ring(true);
        // The seam is one joint: the square's four corners leave 8 vertices,
        // and the repeated last point adds only the two full-distance copies
        // the closing segment ends on.
        assert_eq!(closed.attributes.position.data.len() / 3, 10);

        let closed_rnty = &closed.attributes.right_normal_and_line_length.data;
        let expected_len = std::f32::consts::SQRT_2;
        assert!(
            (closed_rnty[3] - expected_len).abs() < 1e-4,
            "seam kept an end cap (miter_len {}), expected ~{expected_len}",
            closed_rnty[3]
        );

        // The same vertices left open keep their caps, so the assertion above
        // is about closure and not about right angles in general.
        let open = ring(false);
        let open_rnty = &open.attributes.right_normal_and_line_length.data;
        assert!(
            (open_rnty[3] - 1.0).abs() < 1e-6,
            "open start must stay capped"
        );
    }

    #[test]
    fn flat_closed_ring_bevels_a_sharp_seam() {
        use navara_math::Vec3;

        // A sliver ring whose sharp corner is the seam: the miter clamps there
        // just as it would at an interior corner, so the seam needs the same
        // bevel instead of a pinched, narrowed join.
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.5, 0.05, 0.0),
                Vec3::new(0.0, 0.0, 0.0),
            ],
            width: 1.0,
            ring: true,
            ends: None,
            progress: None,
        })
        .unwrap();

        // Seam and the corner at (1,0) clamp and emit 3 vertices each, the
        // shallow corner at (0.5,0.05) emits 2, the repeated point the two
        // full-distance copies.
        assert_eq!(geometry.attributes.position.data.len() / 3, 10);
        // 3 segment quads (18) + 2 bevel triangles (6)
        assert_eq!(geometry.indices.len(), 24);

        // The seam's outside pair carries the closing and the opening segment
        // perpendicular at full half-width; a bevel triangle spans them.
        let rnty = &geometry.attributes.right_normal_and_line_length.data;
        let closing_len = (0.5f32 * 0.5 + 0.05 * 0.05).sqrt();
        let incoming = perp((-0.5 / closing_len, -0.05 / closing_len));
        assert!(
            (rnty[4] - incoming.0).abs() < 1e-3 && (rnty[5] - incoming.1).abs() < 1e-3,
            "seam incoming normal {:?} is not the closing segment perpendicular {incoming:?}",
            (rnty[4], rnty[5])
        );
        assert!(
            rnty[8].abs() < 1e-6 && (rnty[9] - 1.0).abs() < 1e-6,
            "seam outgoing normal {:?} is not the opening segment perpendicular",
            (rnty[8], rnty[9])
        );
        assert!(
            (rnty[7] + 1.0).abs() < 1e-6 && (rnty[11] + 1.0).abs() < 1e-6,
            "seam outside vertices must sit at full half-width"
        );
    }

    /// A flat line's progress runs from the start to the end of its range by
    /// its own length, which is Web Mercator's: (0,0) → (3,0) → (3,1) is three
    /// quarters along at its corner. The corner's vertices take that progress,
    /// and the bevel adds none of its own.
    #[test]
    fn flat_polyline_spreads_its_progress_range_by_length() {
        use navara_math::Vec3;

        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(3.0, 0.0, 0.0),
                Vec3::new(3.0, 1.0, 0.0),
            ],
            width: 0.1,
            ring: false,
            ends: None,
            progress: Some([0.2, 0.6]),
        })
        .unwrap();

        let progress = geometry.attributes.line_progress.unwrap();
        assert_eq!(progress.size, 1);
        let distances = &geometry.attributes.right_normal_and_line_length.data;
        assert_eq!(progress.data.len(), distances.len() / 4);
        for (vertex, &p) in progress.data.iter().enumerate() {
            let expected = 0.2 + 0.4 * distances[vertex * 4 + 2] / 4.0;
            assert!(
                (p - expected).abs() < 1e-6,
                "vertex {vertex}: {p} != {expected}"
            );
        }
        assert!(progress.data.contains(&0.2));
        assert!(progress.data.iter().any(|&p| (p - 0.5).abs() < 1e-6));
        assert!(progress.data.contains(&0.6));
    }

    #[test]
    fn flat_polyline_without_a_range_has_no_progress() {
        use navara_math::Vec3;

        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![Vec3::new(0.0, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0)],
            ..Default::default()
        })
        .unwrap();
        assert!(geometry.attributes.line_progress.is_none());
    }

    /// Each segment's eight vertices carry the progress at its start and end.
    /// By length, that is the length so far over the line's length; the first
    /// segment of two equal ones runs from 0 to 0.5.
    #[test]
    fn volume_polyline_progress_by_length() {
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.00, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.01, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0., 0.).rad(),
                ],
                progress: LineProgress::Length,
                ..Default::default()
            },
        )
        .unwrap();

        let progress = geometry.attributes.line_progress.unwrap();
        assert_eq!(progress.size, 2);
        assert_eq!(progress.data.len(), 2 * 8 * 2);
        let segments: Vec<[f32; 2]> = progress
            .data
            .as_chunks::<16>()
            .0
            .iter()
            .map(|segment| {
                // Every vertex of the segment carries the same pair.
                assert!(
                    segment
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .all(|v| v[..] == segment[..2])
                );
                [segment[0], segment[1]]
            })
            .collect();
        assert_eq!(segments[0][0], 0.0);
        assert!((segments[0][1] - 0.5).abs() < 1e-6);
        assert_eq!(segments[0][1], segments[1][0]);
        assert_eq!(segments[1][1], 1.0);
    }

    /// By Web Mercator length, as MapLibre measures `line-progress`, a line
    /// north along a meridian to 60°N, then 1° east, turns at a different
    /// progress than by meters: Web Mercator stretches the first part and keeps
    /// the second at a full degree of longitude. The progress spreads over the
    /// given range.
    #[test]
    fn volume_polyline_progress_by_web_mercator_length() {
        let positions = vec![
            LLE::<f64, Degrees>::from_float(0., 0., 0.).rad(),
            LLE::<f64, Degrees>::from_float(0., 60., 0.).rad(),
            LLE::<f64, Degrees>::from_float(1., 60., 0.).rad(),
        ];
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions,
                // No splitting, so the corner is a wall vertex of its own.
                granularity: 1e9,
                progress: LineProgress::Mercator([0.5, 1.0]),
                ..Default::default()
            },
        )
        .unwrap();

        let (x0, y0) = web_mercator(0., 0.);
        let (x1, y1) = web_mercator(60f64.to_radians(), 0.);
        let (x2, y2) = web_mercator(60f64.to_radians(), 1f64.to_radians());
        let first = (x1 - x0).hypot(y1 - y0);
        let second = (x2 - x1).hypot(y2 - y1);
        let corner = 0.5 + 0.5 * first / (first + second);

        let progress = geometry.attributes.line_progress.unwrap().data;
        assert_eq!(progress[0], 0.5);
        assert!(
            (f64::from(progress[1]) - corner).abs() < 1e-6,
            "{} != {corner}",
            progress[1]
        );
        assert_eq!(progress[16], progress[1]);
        assert_eq!(progress[17], 1.0);
        // By meters (60° of a meridian, then a degree of a parallel at 60°)
        // the corner would lie elsewhere.
        let meters_corner = 0.5 + 0.5 * 60. / (60. + 60f64.to_radians().cos());
        assert!((corner - meters_corner).abs() > 1e-3);
    }

    #[test]
    fn flat_polyline_bevel_at_sharp_angle() {
        use navara_math::Vec3;

        // Sharp turn that triggers miter clamping and bevel:
        // (0,0) → (1,0) → (0.9,-0.1)  (sharp right turn)
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.9, -0.1, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        // Clamped interior point emits 3 vertices instead of 2:
        //   point 0: 2 vertices, point 1: 3 vertices (bevel), point 2: 2 vertices
        let vertex_count = geometry.attributes.position.data.len() / 3;
        assert_eq!(vertex_count, 7);

        // 2 segment quads (12) + 1 bevel triangle (3)
        assert_eq!(geometry.indices.len(), 15);
    }

    #[test]
    fn rte_position_high_low_matches_adjusted_positions_when_not_clamped() {
        // When use_rte=true and clamp_to_ground=false, position_high/low must encode
        // the same adjusted (collapsed) positions as the f32 position attribute.
        // This guards against a regression where unadjusted coordinates were used instead.
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.01, 0., 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.02, 0., 0.).rad(),
                ],
                granularity: 0.0,
                clamp_to_ground: false,
                use_rte: true,
                ..Default::default()
            },
        )
        .unwrap();

        let position_high = geometry
            .attributes
            .position_high
            .as_ref()
            .expect("position_high should be present when use_rte=true");
        let position_low = geometry
            .attributes
            .position_low
            .as_ref()
            .expect("position_low should be present when use_rte=true");

        // Reconstruct the expected high/low from the f32 position attribute.
        // The f32 positions are stored from adjusted (collapsed) coordinates cast to f32.
        // The f64 positions (used for RTE) should also come from adjusted coordinates,
        // so high + low should reconstruct closely to the f32 position values.
        let positions = &geometry.attributes.position.data;
        let vertex_count = positions.len() / 3;

        assert_eq!(position_high.data.len(), positions.len());
        assert_eq!(position_low.data.len(), positions.len());

        for v in 0..vertex_count {
            let i = v * 3;
            let high_x = position_high.data[i];
            let high_y = position_high.data[i + 1];
            let high_z = position_high.data[i + 2];
            let low_x = position_low.data[i];
            let low_y = position_low.data[i + 1];
            let low_z = position_low.data[i + 2];

            // high + low should reconstruct to approximately the same value as positions
            let reconstructed_x = high_x + low_x;
            let reconstructed_y = high_y + low_y;
            let reconstructed_z = high_z + low_z;

            let pos_x = positions[i];
            let pos_y = positions[i + 1];
            let pos_z = positions[i + 2];

            // Use relative tolerance since ECEF coords are large (~6.3M meters)
            let tol = 1.0; // 1 meter tolerance for f32 rounding
            assert!(
                (reconstructed_x - pos_x).abs() < tol,
                "vertex {v} x mismatch: reconstructed={reconstructed_x}, position={pos_x}"
            );
            assert!(
                (reconstructed_y - pos_y).abs() < tol,
                "vertex {v} y mismatch: reconstructed={reconstructed_y}, position={pos_y}"
            );
            assert!(
                (reconstructed_z - pos_z).abs() < tol,
                "vertex {v} z mismatch: reconstructed={reconstructed_z}, position={pos_z}"
            );
        }

        // Additionally verify that position_high/low values match EncodedVec3 encoding
        // of the adjusted positions (not the raw top/bottom positions).
        // When clamp_to_ground=false, max_height=0 so top collapses toward bottom.
        // All 8 vertices per segment should have collapsed positions.
        // Verify the first vertex by checking encoding directly.
        let pos_f64_x = positions[0] as f64;
        let pos_f64_y = positions[1] as f64;
        let pos_f64_z = positions[2] as f64;
        let encoded = EncodedVec3::encode_xyz(pos_f64_x, pos_f64_y, pos_f64_z);

        // The actual RTE encoding uses the f64 adjusted position (more precise than
        // round-tripping through f32), so we just verify high is in the right ballpark.
        assert!(
            (position_high.data[0] - encoded.high.x as f32).abs() < 1.0,
            "first vertex high.x doesn't match expected encoding"
        );
    }

    /// Distance along the line carried by each vertex of a flat polyline.
    fn flat_distances(geometry: &super::PolylineGeometry) -> Vec<f32> {
        let rnty = &geometry.attributes.right_normal_and_line_length.data;
        let mut distances = Vec::with_capacity(rnty.len() / 4);
        for &[_, _, distance, _] in rnty.as_chunks::<4>().0 {
            distances.push(distance);
        }
        distances
    }

    #[test]
    fn flat_polyline_continues_the_distance_along_its_original_line() {
        use navara_math::Vec3;

        // Clipped out of a longer line, 2.75 units along it.
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![Vec3::new(0.0, 0.0, 2.75), Vec3::new(3.0, 0.0, 5.75)],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        let line_distance_and_ends = &geometry.attributes.line_distance_and_ends.unwrap().data;
        let mut distances = vec![];
        for &[high, low, _, _] in line_distance_and_ends.as_chunks::<4>().0 {
            distances.push((high, low));
        }
        assert_eq!(
            distances,
            [(2.0, 0.75), (2.0, 0.75), (2.0, 3.75), (2.0, 3.75)]
        );
    }

    #[test]
    fn flat_polyline_carries_distance_along_the_line() {
        use navara_math::Vec3;

        // The corner at (3,0) clamps into a bevel, so it emits three vertices
        // at one point; all of them sit at the same distance.
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(3.0, 0.0, 0.0),
                Vec3::new(0.0, 0.4, 0.0),
                Vec3::new(0.0, 4.4, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();

        let second = 3.0 + (9.0f32 + 0.16).sqrt();
        let expected = [
            0.0,
            0.0,
            3.0,
            3.0,
            3.0,
            second,
            second,
            second + 4.0,
            second + 4.0,
        ];
        let distances = flat_distances(&geometry);
        assert_eq!(distances.len(), expected.len());
        for (distance, expected) in distances.iter().zip(expected) {
            assert!(
                (distance - expected).abs() < 1e-5,
                "distances {distances:?} differ from {expected}"
            );
        }
    }

    #[test]
    fn flat_closed_ring_ends_its_closing_segment_at_the_full_length() {
        use navara_math::Vec3;

        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(1.0, 1.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
                Vec3::new(0.0, 0.0, 0.0),
            ],
            width: 1.0,
            ring: true,
            ends: None,
            progress: None,
        })
        .unwrap();
        let distances = flat_distances(&geometry);

        // Every segment quad runs forward: its end vertices are one segment
        // length past its start vertices, the closing one included.
        for quad in geometry.indices.as_chunks::<6>().0.iter().take(4) {
            let start = distances[quad[0] as usize];
            let end = distances[quad[2] as usize];
            assert!(
                (end - start - 1.0).abs() < 1e-6,
                "segment runs from {start} to {end}"
            );
            assert_eq!(distances[quad[1] as usize], start);
            assert_eq!(distances[quad[4] as usize], end);
        }

        // The copies sit exactly on the seam's own vertices.
        let positions = &geometry.attributes.position.data;
        assert_eq!(positions[8 * 3..10 * 3], positions[0..2 * 3]);
    }

    #[test]
    fn polyline_segments_carry_lengths_in_meters() {
        use crate::polyline::constants::LINE_LENGTH_HIGH_STEP;

        // Three ~11.1 km segments along the equator, so the length so far
        // passes the high step before the last one.
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.0, 0.0, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.1, 0.0, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.2, 0.0, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.3, 0.0, 0.).rad(),
                ],
                granularity: 0.0,
                ..Default::default()
            },
        )
        .unwrap();

        let attributes = &geometry.attributes;
        let start_normal_and_length_high =
            attributes.start_normal_and_length_high.as_ref().unwrap();
        assert_eq!(start_normal_and_length_high.size, 4);
        let end_normals = &attributes
            .end_normal_and_segment_length
            .as_ref()
            .unwrap()
            .data;
        let right_normals = &attributes.right_normal_and_line_length.data;

        let segment_count = end_normals.len() / 4 / 8;
        assert_eq!(segment_count, 3);

        let mut length_so_far = 0.0f64;
        for segment in 0..segment_count {
            let first = segment * 8;
            let segment_length = end_normals[first * 4 + 3] as f64;
            assert!(
                (segment_length - 11_132.0).abs() < 1.0,
                "segment length {segment_length} is not ~11.1 km"
            );

            for vertex in first..first + 8 {
                let w = vertex * 4 + 3;
                // Right side positive, left side negative.
                let side = if vertex - first < 4 { 1.0 } else { -1.0 };
                assert_eq!(end_normals[w] as f64, side * segment_length);

                let high = start_normal_and_length_high.data[w] as f64;
                let low = right_normals[w] as f64;
                assert_eq!(high % LINE_LENGTH_HIGH_STEP, 0.0);
                assert!((0.0..LINE_LENGTH_HIGH_STEP).contains(&low));
                assert!(
                    (high + low - length_so_far).abs() < 1e-2,
                    "segment {segment} starts at {} instead of {length_so_far}",
                    high + low
                );
            }
            length_so_far += segment_length;
        }
        assert_eq!(
            start_normal_and_length_high.data[2 * 8 * 4 + 3] as f64,
            LINE_LENGTH_HIGH_STEP
        );
        // Only an RTE volume carries a segment table.
        assert!(attributes.line_segments.is_none());
    }

    #[test]
    fn rte_polyline_tables_its_segments() {
        use crate::polyline::LINE_SEGMENT_TEXELS;

        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: vec![
                    LLE::<f64, Degrees>::from_float(0.0, 0.0, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.1, 0.0, 0.).rad(),
                    LLE::<f64, Degrees>::from_float(0.2, 0.1, 0.).rad(),
                ],
                granularity: 0.0,
                use_rte: true,
                ..Default::default()
            },
        )
        .unwrap();

        let attributes = &geometry.attributes;
        let table = &attributes.line_segments.as_ref().unwrap().data;
        let start_high = &attributes.start_high.as_ref().unwrap().data;
        let start_low = &attributes.start_low.as_ref().unwrap().data;
        let end_high = &attributes.end_high.as_ref().unwrap().data;
        let end_low = &attributes.end_low.as_ref().unwrap().data;
        let start_normal_and_length_high = &attributes
            .start_normal_and_length_high
            .as_ref()
            .unwrap()
            .data;
        let right_normals = &attributes.right_normal_and_line_length.data;
        let end_normals = &attributes
            .end_normal_and_segment_length
            .as_ref()
            .unwrap()
            .data;

        let segment_count = end_normals.len() / 4 / 8;
        assert_eq!(segment_count, 2);
        assert_eq!(table.len(), segment_count * LINE_SEGMENT_TEXELS * 4);
        for segment in 0..segment_count {
            // Every vertex of a segment carries its start, end and lengths.
            let p = segment * 8 * 3;
            let n = segment * 8 * 4;
            let entry = &table[segment * LINE_SEGMENT_TEXELS * 4..];
            assert_eq!(entry[0..3], start_high[p..p + 3]);
            assert_eq!(entry[4..7], start_low[p..p + 3]);
            assert_eq!(entry[3], start_normal_and_length_high[n + 3]);
            assert_eq!(entry[7], right_normals[n + 3]);
            assert_eq!(entry[11], segment as f32);
            for axis in 0..3 {
                let offset = (end_high[p + axis] as f64 - start_high[p + axis] as f64)
                    + (end_low[p + axis] as f64 - start_low[p + axis] as f64);
                assert!((entry[8 + axis] as f64 - offset).abs() < 1e-3);
            }
            // The segment length is the length of the offset.
            let offset_length = (entry[8] as f64)
                .hypot(entry[9] as f64)
                .hypot(entry[10] as f64);
            assert!((offset_length - end_normals[n + 3].abs() as f64).abs() < 1e-3);
        }
    }

    #[test]
    fn volume_line_length_ends_its_last_segment() {
        use crate::polyline::LINE_SEGMENT_TEXELS;

        // A gradient's progress is the length so far over the line's length:
        // 0 where the first segment starts, 1 where the last one ends.
        let corners = [(0.0, 0.0), (0.1, 0.0), (0.1, 0.1), (0.0, 0.1), (0.0, 0.0)];
        for ring in [false, true] {
            let geometry = create_polyline_geometry(
                WGS84_64,
                PolylineGeometryOptions {
                    positions: corners
                        .iter()
                        .map(|&(lng, lat)| LLE::<f64, Degrees>::from_float(lng, lat, 0.).rad())
                        .collect(),
                    granularity: 0.0,
                    use_rte: true,
                    ring,
                    ..Default::default()
                },
            )
            .unwrap();
            let table = geometry
                .attributes
                .line_segments
                .as_ref()
                .unwrap()
                .data
                .clone();
            let starts: Vec<(f64, f64)> = table
                .chunks(LINE_SEGMENT_TEXELS * 4)
                .map(|entry| {
                    let length = (entry[8] as f64)
                        .hypot(entry[9] as f64)
                        .hypot(entry[10] as f64);
                    (entry[3] as f64 + entry[7] as f64, length)
                })
                .collect();
            assert_eq!(starts.len(), 4);
            assert_eq!(starts[0].0, 0.0);
            let (last_start, last_length) = starts[3];
            let line_length = geometry.line_length.unwrap();
            assert!(
                (line_length - (last_start + last_length)).abs() < 1e-2,
                "ring {ring}: length {line_length} but the last segment ends at {}",
                last_start + last_length
            );
            // Four sides of 0.1 degrees near the equator.
            assert!((line_length - 4.0 * 11_100.0).abs() < 200.0);
        }

        // A flat line's positions are in tile units, not meters.
        let flat = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                navara_math::Vec3::new(0.0, 0.0, 0.0),
                navara_math::Vec3::new(0.5, 0.0, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();
        assert_eq!(flat.line_length, None);
    }

    #[test]
    fn rte_closed_ring_marks_its_segments() {
        use crate::polyline::LINE_SEGMENT_TEXELS;

        let corners = [(0.0, 0.0), (0.1, 0.0), (0.1, 0.1), (0.0, 0.1), (0.0, 0.0)];
        let table = |ring: bool| {
            let geometry = create_polyline_geometry(
                WGS84_64,
                PolylineGeometryOptions {
                    positions: corners
                        .iter()
                        .map(|&(lng, lat)| LLE::<f64, Degrees>::from_float(lng, lat, 0.).rad())
                        .collect(),
                    granularity: 0.0,
                    use_rte: true,
                    ring,
                    ..Default::default()
                },
            )
            .unwrap();
            let table = geometry.attributes.line_segments.unwrap().data;
            table
                .chunks(LINE_SEGMENT_TEXELS * 4)
                .map(|entry| entry[11])
                .collect::<Vec<f32>>()
        };
        assert_eq!(table(true), [-1., -2., -3., -4.]);
        // The same positions as an open line have two ends.
        assert_eq!(table(false), [0., 1., 2., 3.]);
    }

    #[test]
    fn ring_stays_closed_when_its_closing_vertex_repeats_the_one_before_in_height_only() {
        // user: a ring that repeats its first vertex is joined at that seam (PolylineGeometryOptions::ring)
        use crate::polyline::LINE_SEGMENT_TEXELS;

        // The vertex before the closing one is the first vertex 5 m up: the
        // wall bottoms of the two coincide, so the closing vertex is dropped
        // as a zero-length step.
        let corners = [
            (0.0, 0.0, 0.),
            (0.1, 0.0, 0.),
            (0.1, 0.1, 0.),
            (0.0, 0.1, 0.),
            (0.0, 0.0, 5.),
            (0.0, 0.0, 0.),
        ];
        let geometry = create_polyline_geometry(
            WGS84_64,
            PolylineGeometryOptions {
                positions: corners
                    .iter()
                    .map(|&(lng, lat, height)| {
                        LLE::<f64, Degrees>::from_float(lng, lat, height).rad()
                    })
                    .collect(),
                granularity: 0.0,
                use_rte: true,
                ring: true,
                ..Default::default()
            },
        )
        .unwrap();
        let marks: Vec<f32> = geometry
            .attributes
            .line_segments
            .unwrap()
            .data
            .chunks(LINE_SEGMENT_TEXELS * 4)
            .map(|entry| entry[11])
            .collect();
        assert_eq!(marks, [-1., -2., -3., -4.]);
    }

    /// `(line length, end mask)` carried by each vertex of a flat polyline.
    fn flat_line_ends(geometry: &super::PolylineGeometry) -> Vec<(f32, f32)> {
        let data = &geometry
            .attributes
            .line_distance_and_ends
            .as_ref()
            .unwrap()
            .data;
        let mut ends = Vec::with_capacity(data.len() / 4);
        for &[_, _, length, mask] in data.as_chunks::<4>().0 {
            ends.push((length, mask));
        }
        ends
    }

    fn flat_positions_lie_in_the_plane(geometry: &super::PolylineGeometry) -> bool {
        geometry
            .attributes
            .position
            .data
            .as_chunks::<3>()
            .0
            .iter()
            .all(|p| p[2] == 0.0)
    }

    #[test]
    fn flat_polyline_marks_its_own_ends() {
        use navara_math::Vec3;

        // The repeated point adds no segment.
        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(0.5, 0.0, 0.0),
                Vec3::new(0.5, 0.0, 0.0),
                Vec3::new(0.5, 0.25, 0.0),
            ],
            width: 1.0,
            ring: false,
            ends: None,
            progress: None,
        })
        .unwrap();
        assert!(flat_positions_lie_in_the_plane(&geometry));
        assert_eq!(flat_line_ends(&geometry), [(0.75, 3.0); 6]);
        // The end vertices are the ones at distance zero and at the length.
        assert_eq!(flat_distances(&geometry), [0.0, 0.0, 0.5, 0.5, 0.75, 0.75]);
    }

    #[test]
    fn flat_polyline_has_no_end_where_a_tile_clipped_it() {
        use navara_math::Vec3;

        let ends = |positions: Vec<Vec3>| {
            let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
                positions,
                width: 1.0,
                ring: false,
                ends: None,
                progress: None,
            })
            .unwrap();
            flat_line_ends(&geometry)[0].1
        };
        // Clipped in the tile's buffer at the start.
        assert_eq!(
            ends(vec![Vec3::new(-1.0625, 0.0, 0.0), Vec3::new(0.5, 0.0, 0.0)]),
            2.0
        );
        // Clipped on the tile's edge at the end.
        assert_eq!(
            ends(vec![Vec3::new(0.5, 0.0, 0.0), Vec3::new(0.5, 1.0, 0.0)]),
            1.0
        );
        // Clipped at both.
        assert_eq!(
            ends(vec![Vec3::new(-1.0, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0)]),
            0.0
        );
    }

    #[test]
    fn flat_polyline_takes_its_ends_from_the_clip_when_known() {
        use navara_math::Vec3;

        let ends = |positions: Vec<Vec3>, ends| {
            let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
                positions,
                width: 1.0,
                ring: false,
                ends: Some(ends),
                progress: None,
            })
            .unwrap();
            flat_line_ends(&geometry)[0].1
        };
        // An end of the line on the tile's edge, or in its buffer, is its own.
        assert_eq!(
            ends(
                vec![Vec3::new(-1.0, 0.0, 0.0), Vec3::new(1.03, 0.0, 0.0)],
                (true, true)
            ),
            3.0
        );
        // A cut inside the square is not, though no clip cuts there.
        assert_eq!(
            ends(
                vec![Vec3::new(0.0, 0.0, 0.0), Vec3::new(0.5, 0.0, 0.0)],
                (false, true)
            ),
            2.0
        );
        assert_eq!(
            ends(
                vec![Vec3::new(0.0, 0.0, 0.0), Vec3::new(0.5, 0.0, 0.0)],
                (true, false)
            ),
            1.0
        );
    }

    #[test]
    fn flat_closed_ring_has_no_end_caps() {
        use navara_math::Vec3;

        let geometry = create_flat_polyline_geometry(FlatPolylineGeometryOptions {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(0.5, 0.0, 0.0),
                Vec3::new(0.5, 0.5, 0.0),
                Vec3::new(0.0, 0.0, 0.0),
            ],
            width: 1.0,
            ring: true,
            ends: None,
            progress: None,
        })
        .unwrap();
        assert!(flat_positions_lie_in_the_plane(&geometry));
        assert!(
            flat_line_ends(&geometry)
                .iter()
                .all(|&(_, mask)| mask == 0.0)
        );
    }
}
