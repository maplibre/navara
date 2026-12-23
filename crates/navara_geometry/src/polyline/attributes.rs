use navara_core::EncodedVec3;
use navara_math::Vec3;

use crate::{FloatAttribute, UintAttribute, helpers::vec::unpack_flatten_vec3};

use super::{
    constants::{LINE_LENGTH_HIGH_STEP, REFERENCE_INDICES, VOLUME_BOX_CORNERS},
    helpers::break_miter,
    segment_table::{LINE_SEGMENT_TEXELS, append_line_segment},
};

/// A flat polyline has one value per vertex in each attribute.
///
/// A volume polyline draws one box per segment, and every segment has the same
/// box: `position` and the geometry's indices hold that one box, and the other
/// attributes hold one value per segment, to be drawn instanced.
#[derive(Clone, Debug, PartialEq)]
pub struct PolylineGeometryAttributes {
    /// Flat polylines: the vertex positions, in the tile's units.
    ///
    /// Volume polylines: the eight corners of a segment's box (`volume_box`).
    /// x: 0 at the segment's start and 1 at its end; y: height above the
    /// segment in meters; z: 1 on the right side of the line and -1 on the
    /// left.
    pub position: FloatAttribute,

    /// Volume polylines: the high part of the segment's start, relative to
    /// eye (RTE).
    pub start_high: Option<FloatAttribute>,
    /// The low part of the segment's start.
    pub start_low: Option<FloatAttribute>,
    /// Volume polylines: the high part of the segment's end.
    pub end_high: Option<FloatAttribute>,
    /// The low part of the segment's end.
    pub end_low: Option<FloatAttribute>,

    /// xyz: segment start plane normal. w: the high part of the length so far
    /// along the line at the segment start, in meters — a multiple of
    /// `LINE_LENGTH_HIGH_STEP`.
    pub start_normal_and_length_high: Option<FloatAttribute>,
    /// xyz: segment end plane normal. w: the segment length in meters.
    pub end_normal_and_segment_length: Option<FloatAttribute>,
    /// Volume polylines — xyz: right plane normal; w: the low part of the
    /// length so far along the line at the segment start, in meters.
    ///
    /// Flat polylines — xy: miter normal; z: distance along the line in the
    /// position's units; w: signed miter length.
    pub right_normal_and_line_length: FloatAttribute,
    pub batch_ids: Option<FloatAttribute>,
    pub batch_index: Option<UintAttribute>,
    /// Volume polylines: the segment table, one entry of
    /// `LINE_SEGMENT_TEXELS` texels per segment rather than an attribute. See
    /// `append_line_segment` for the layout.
    pub line_segments: Option<FloatAttribute>,
    /// Flat polylines, per vertex: `(high, low, line length, end mask)`.
    /// `high + low` is the distance along the original line, with `high` a
    /// multiple of `FLAT_LINE_DISTANCE_HIGH_STEP`, in the position's units. A
    /// line clipped out of a longer one starts at the distance its first
    /// position carries in z, so a dash pattern lines up across the tiles it
    /// was clipped into. The line length is that of this line, from its first
    /// position. The end mask has bit 0 set when the first position is an end
    /// of the line itself and bit 1 for the last one; a tile clip end and a
    /// closed ring's seam have none.
    pub line_distance_and_ends: Option<FloatAttribute>,
    /// Where each vertex lies along the whole line, as a fraction of its
    /// length (a gradient's progress). Flat polylines: one value per vertex.
    /// Volume polylines: the progress at the segment's start and at its end, so
    /// the fragment interpolates by its own place along the segment. `None`
    /// when the line's progress is unknown.
    pub line_progress: Option<FloatAttribute>,
}

impl PolylineGeometryAttributes {
    pub fn with_batch_id() -> Self {
        Self {
            batch_ids: Some(FloatAttribute::new(vec![], 1)),
            batch_index: Some(UintAttribute::new(vec![], 1)),
            ..Default::default()
        }
    }

    /// The empty attributes a batch of volume polylines is appended to.
    pub fn for_volume_batch() -> Self {
        Self {
            start_normal_and_length_high: Some(FloatAttribute::new(vec![], 4)),
            end_normal_and_segment_length: Some(FloatAttribute::new(vec![], 4)),
            batch_ids: Some(FloatAttribute::new(vec![], 1)),
            batch_index: Some(UintAttribute::new(vec![], 1)),
            start_high: Some(FloatAttribute::new(vec![], 3)),
            start_low: Some(FloatAttribute::new(vec![], 3)),
            end_high: Some(FloatAttribute::new(vec![], 3)),
            end_low: Some(FloatAttribute::new(vec![], 3)),
            line_segments: Some(FloatAttribute::new(vec![], 4)),
            ..Default::default()
        }
    }
}

impl Default for PolylineGeometryAttributes {
    fn default() -> Self {
        Self {
            position: FloatAttribute::new(vec![], 3),
            start_high: None,
            start_low: None,
            end_high: None,
            end_low: None,
            start_normal_and_length_high: None,
            end_normal_and_segment_length: None,
            right_normal_and_line_length: FloatAttribute::new(vec![], 4),
            batch_ids: None,
            batch_index: None,
            line_segments: None,
            line_distance_and_ends: None,
            line_progress: None,
        }
    }
}

/// The corners of the box that every segment of a volume polyline is drawn
/// with, in the order `REFERENCE_INDICES` names them. A ground line's box is a
/// wall 1 m tall, whose bottom and top the vertex shader moves to the height
/// range it covers; other lines have no height of their own.
fn volume_box(clamp_to_ground: bool) -> FloatAttribute {
    let top = if clamp_to_ground { 1. } else { 0. };
    let mut corners = Vec::with_capacity(VOLUME_BOX_CORNERS * 3);
    for side in [1., -1.] {
        corners.extend_from_slice(&[
            0., 0., side, // start bottom
            1., 0., side, // end bottom
            1., top, side, // end top
            0., top, side, // start top
        ]);
    }
    FloatAttribute::new(corners, 3)
}

/// Appends a position as its high and low parts.
fn push_encoded(high: &mut Vec<f32>, low: &mut Vec<f32>, position: Vec3) {
    let encoded = EncodedVec3::encode(position);
    high.extend([encoded.high.x, encoded.high.y, encoded.high.z].map(|v| v as f32));
    low.extend([encoded.low.x, encoded.low.y, encoded.low.z].map(|v| v as f32));
}

/// Appends a plane normal with the scalar its fourth component carries.
fn push_normal_and_scalar(attribute: &mut Vec<f32>, normal: Vec3, scalar: f64) {
    attribute.extend([normal.x, normal.y, normal.z, scalar].map(|v| v as f32));
}

// Ref: https://github.com/CesiumGS/cesium/blob/165e0fb4fcc9a448b15de6a2df46db23c71fffda/packages/engine/Source/Core/GroundPolylineGeometry.js#L1055
pub(super) fn generate_geometry_attributes(
    bottom_positions_array: &[f64],
    top_positions_array: &[f64],
    normals_array: &[f64],
    clamp_to_ground: bool,
    // Whether the wall closes back on its first vertex, so the segment before
    // the first one is the last.
    closed_ring: bool,
    // The progress along the whole line at each wall vertex, when the line has
    // one.
    wall_progress: Option<Vec<f64>>,
) -> (PolylineGeometryAttributes, Vec<u32>, f64) {
    let segment_count = bottom_positions_array.len() / 3 - 1;

    let mut start_high = Vec::with_capacity(segment_count * 3);
    let mut start_low = Vec::with_capacity(segment_count * 3);
    let mut end_high = Vec::with_capacity(segment_count * 3);
    let mut end_low = Vec::with_capacity(segment_count * 3);
    let mut start_normal_and_length_high = Vec::with_capacity(segment_count * 4);
    let mut end_normal_and_segment_length = Vec::with_capacity(segment_count * 4);
    let mut right_normal_and_line_length = Vec::with_capacity(segment_count * 4);
    let mut line_segments = Vec::with_capacity(segment_count * LINE_SEGMENT_TEXELS * 4);

    let mut index = 3;

    let mut end_bottom = unpack_flatten_vec3(bottom_positions_array, 0);
    let mut end_top = unpack_flatten_vec3(top_positions_array, 0);
    let mut end_geometry_normal = unpack_flatten_vec3(normals_array, 0);

    let mut length_so_far: f64 = 0.;

    let mut miter_broken = None;

    // A ring's first segment continues from its last one, so it enters the loop
    // with that segment's state: a seam sharp enough to break the miter must
    // break it on both sides, or the two ends stop sharing a plane and the
    // corner opens up again.
    if closed_ring && segment_count >= 2 {
        let last = segment_count * 3;
        let seam_normal = unpack_flatten_vec3(normals_array, last);
        miter_broken = break_miter(
            seam_normal,
            unpack_flatten_vec3(bottom_positions_array, last - 3),
            unpack_flatten_vec3(bottom_positions_array, last),
            unpack_flatten_vec3(top_positions_array, last),
        );
        if let Some(broken) = miter_broken {
            end_geometry_normal = broken;
        }
    }

    for segment in 0..segment_count {
        let start_bottom = end_bottom;
        let start_top = end_top;
        let mut start_geometry_normal = end_geometry_normal;

        if miter_broken.is_some() {
            start_geometry_normal = -start_geometry_normal;
        }

        end_bottom = unpack_flatten_vec3(bottom_positions_array, index);
        end_top = unpack_flatten_vec3(top_positions_array, index);
        end_geometry_normal = unpack_flatten_vec3(normals_array, index);

        miter_broken = break_miter(end_geometry_normal, start_bottom, end_bottom, end_top);
        if let Some(miter_broken) = miter_broken {
            end_geometry_normal = miter_broken;
        }

        /****************************************
         * Geometry descriptors of a "line on terrain,"
         * as opposed to the "shadow volume used to draw
         * the line on terrain":
         * - positions of start and end
         * - start, end, and right-facing planes
         * - segment length and length so far along the line, in meters
         ****************************************/

        let segment_length = start_bottom.distance(end_bottom);
        let length_so_far_high =
            (length_so_far / LINE_LENGTH_HIGH_STEP).floor() * LINE_LENGTH_HIGH_STEP;
        let length_so_far_low = length_so_far - length_so_far_high;

        append_line_segment(
            &mut line_segments,
            start_bottom,
            end_bottom,
            length_so_far_high,
            length_so_far_low,
            segment,
            closed_ring,
        );

        let forward = (end_bottom - start_bottom).normalize();

        let start_up = (start_top - start_bottom).normalize();
        let right_normal = forward.cross(start_up).normalize();

        let start_plane_normal = start_up.cross(start_geometry_normal).normalize();

        let end_up = (end_top - end_bottom).normalize();
        let end_plane_normal = end_geometry_normal.cross(end_up).normalize();

        push_encoded(&mut start_high, &mut start_low, start_bottom);
        push_encoded(&mut end_high, &mut end_low, end_bottom);
        push_normal_and_scalar(
            &mut start_normal_and_length_high,
            start_plane_normal,
            length_so_far_high,
        );
        push_normal_and_scalar(
            &mut end_normal_and_segment_length,
            end_plane_normal,
            segment_length,
        );
        push_normal_and_scalar(
            &mut right_normal_and_line_length,
            right_normal,
            length_so_far_low,
        );

        index += 3;
        length_so_far += segment_length;
    }

    let line_progress = wall_progress.map(|progress| {
        progress
            .windows(2)
            .flat_map(|ends| [ends[0] as f32, ends[1] as f32])
            .collect()
    });

    let attributes = PolylineGeometryAttributes {
        position: volume_box(clamp_to_ground),
        start_high: Some(FloatAttribute::new(start_high, 3)),
        start_low: Some(FloatAttribute::new(start_low, 3)),
        end_high: Some(FloatAttribute::new(end_high, 3)),
        end_low: Some(FloatAttribute::new(end_low, 3)),
        start_normal_and_length_high: Some(FloatAttribute::new(start_normal_and_length_high, 4)),
        end_normal_and_segment_length: Some(FloatAttribute::new(end_normal_and_segment_length, 4)),
        right_normal_and_line_length: FloatAttribute::new(right_normal_and_line_length, 4),
        batch_ids: None,
        batch_index: None,
        line_segments: Some(FloatAttribute::new(line_segments, 4)),
        line_distance_and_ends: None,
        line_progress: line_progress.map(|progress| FloatAttribute::new(progress, 2)),
    };

    (attributes, REFERENCE_INDICES.to_vec(), length_so_far)
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;
    use proptest::test_runner::RngSeed;

    use super::*;
    use crate::polyline::constants::WALL_INITIAL_MAX_HEIGHT;

    /// The seed of PR runs; a deep run sets `PROPTEST_RNG_SEED`.
    const PR_SEED: u64 = 11;

    fn config() -> ProptestConfig {
        let mut config = ProptestConfig::default();
        if config.rng_seed == RngSeed::Random {
            config.rng_seed = RngSeed::Fixed(PR_SEED);
        }
        config
    }

    /// The wall `generate_geometry_attributes` takes: bottom and top
    /// positions, and the normal at each vertex, which points to the right of
    /// the line and splits the turn there in half.
    #[derive(Clone, Debug)]
    struct Wall {
        bottoms: Vec<f64>,
        tops: Vec<f64>,
        normals: Vec<f64>,
        up: Vec3,
        closed_ring: bool,
    }

    impl Wall {
        fn bottom(&self, vertex: usize) -> Vec3 {
            unpack_flatten_vec3(&self.bottoms, vertex * 3)
        }

        fn segment_count(&self) -> usize {
            self.bottoms.len() / 3 - 1
        }

        fn direction(&self, segment: usize) -> Vec3 {
            (self.bottom(segment + 1) - self.bottom(segment)).normalize()
        }

        fn build(&self, clamp_to_ground: bool) -> PolylineGeometryAttributes {
            let (attributes, indices, _) = generate_geometry_attributes(
                &self.bottoms,
                &self.tops,
                &self.normals,
                clamp_to_ground,
                self.closed_ring,
                None,
            );
            assert_eq!(indices, REFERENCE_INDICES);
            attributes
        }
    }

    fn flatten(points: &[Vec3]) -> Vec<f64> {
        points.iter().flat_map(|p| p.to_array()).collect()
    }

    /// Open lines and closed rings around a point of the globe: steps of 1 m
    /// to 10 km in the plane under it, turning by anything but straight back,
    /// so past the 120 degrees at which the miter breaks too.
    fn walls() -> impl Strategy<Value = Wall> {
        let steps = prop::collection::vec((1.0..10_000.0f64, -3.0..3.0f64), 1..6);
        let line = ((-1.4..1.4f64), (-3.1..3.1f64), steps, any::<bool>());
        line.prop_filter_map("a ring's seam turns straight back", |line| {
            let (lat, lng, steps, ring) = line;
            let up = Vec3::new(lat.cos() * lng.cos(), lat.cos() * lng.sin(), lat.sin());
            let east = Vec3::new(-lng.sin(), lng.cos(), 0.);
            let north = up.cross(east);
            let mut heading = 0.;
            let mut position = up * 6_378_137.;
            let mut bottoms = vec![position];
            for (length, turn) in steps {
                heading += turn;
                position += (east * f64::cos(heading) + north * f64::sin(heading)) * length;
                bottoms.push(position);
            }
            let closed_ring = ring && bottoms.len() > 2;
            if closed_ring {
                bottoms.push(bottoms[0]);
            }
            let directions: Vec<Vec3> = bottoms
                .windows(2)
                .map(|ends| (ends[1] - ends[0]).normalize())
                .collect();
            let last = directions.len();
            let normals = (0..bottoms.len())
                .map(|vertex| {
                    let (before, after) = match vertex {
                        _ if closed_ring && (vertex == 0 || vertex == last) => (last - 1, 0),
                        0 => (0, 0),
                        _ if vertex == last => (last - 1, last - 1),
                        _ => (vertex - 1, vertex),
                    };
                    let along = directions[before] + directions[after];
                    (along.length() > 0.05).then(|| along.cross(up).normalize())
                })
                .collect::<Option<Vec<Vec3>>>()?;
            let tops: Vec<Vec3> = bottoms
                .iter()
                .map(|bottom| *bottom + up * WALL_INITIAL_MAX_HEIGHT)
                .collect();
            Some(Wall {
                bottoms: flatten(&bottoms),
                tops: flatten(&tops),
                normals: flatten(&normals),
                up,
                closed_ring,
            })
        })
    }

    fn normal(attribute: &FloatAttribute, segment: usize) -> Vec3 {
        let at = |i: usize| f64::from(attribute.data[segment * 4 + i]);
        Vec3::new(at(0), at(1), at(2))
    }

    fn vec3(high: &FloatAttribute, low: &FloatAttribute, entry: usize) -> Vec3 {
        let at = |a: &FloatAttribute, i: usize| f64::from(a.data[entry * 3 + i]);
        Vec3::new(
            at(high, 0) + at(low, 0),
            at(high, 1) + at(low, 1),
            at(high, 2) + at(low, 2),
        )
    }

    /// The corners a segment's box has in the world, computed from the wall
    /// alone: right side then left side, each start bottom, end bottom, end
    /// top, start top, with the top 1 m up for a ground line.
    fn segment_corners(wall: &Wall, segment: usize, clamp_to_ground: bool) -> [(Vec3, f64); 8] {
        let start = wall.bottom(segment);
        let end = wall.bottom(segment + 1);
        let up = if clamp_to_ground { wall.up } else { Vec3::ZERO };
        let side = |s: f64| [(start, s), (end, s), (end + up, s), (start + up, s)];
        let [a, b, c, d] = side(1.);
        let [e, f, g, h] = side(-1.);
        [a, b, c, d, e, f, g, h]
    }

    proptest! {
        #![proptest_config(config())]

        /// Placing the one box on each segment gives the eight corners of that
        /// segment's volume, in the order the indices name them.
        #[test]
        fn the_box_placed_on_a_segment_is_the_segments_volume(
            wall in walls(),
            clamp_to_ground in any::<bool>(),
        ) {
            let attributes = wall.build(clamp_to_ground);
            let corners = attributes.position.data.as_chunks::<3>().0;
            prop_assert_eq!(corners.len(), 8);

            let (start_high, start_low) =
                (attributes.start_high.unwrap(), attributes.start_low.unwrap());
            let (end_high, end_low) = (attributes.end_high.unwrap(), attributes.end_low.unwrap());
            for segment in 0..wall.segment_count() {
                let expected = segment_corners(&wall, segment, clamp_to_ground);
                for ([along, height, side], (position, expected_side)) in
                    corners.iter().zip(expected)
                {
                    let base = if *along == 0. {
                        vec3(&start_high, &start_low, segment)
                    } else {
                        vec3(&end_high, &end_low, segment)
                    };
                    let placed = base + wall.up * f64::from(*height);
                    // The high and low parts keep a position to centimeters.
                    prop_assert!(placed.distance(position) < 0.02, "{placed} != {position}");
                    prop_assert_eq!(f64::from(*side), expected_side);
                }
            }
        }

        /// The start and end planes are vertical and face into the segment,
        /// which the fragment shader cuts the volume with. Two segments meet
        /// on one plane, a ring's seam included: the one that splits the turn
        /// in half or, past the turn that breaks the miter, the one across it.
        /// The right normal points right, and the lengths add up.
        #[test]
        fn a_segment_is_cut_by_the_planes_it_shares_with_its_neighbors(wall in walls()) {
            const ROUNDING: f64 = 1e-5;
            let attributes = wall.build(false);
            let starts = attributes.start_normal_and_length_high.unwrap();
            let ends = attributes.end_normal_and_segment_length.unwrap();
            let rights = attributes.right_normal_and_line_length;
            let count = wall.segment_count();
            let mut length_so_far = 0.;
            for segment in 0..count {
                let direction = wall.direction(segment);
                let (start, end) = (normal(&starts, segment), normal(&ends, segment));
                prop_assert!(start.dot(direction) > 0.1, "start plane {start}");
                prop_assert!(end.dot(direction) < -0.1, "end plane {end}");
                prop_assert!(start.dot(wall.up).abs() < ROUNDING);
                prop_assert!(end.dot(wall.up).abs() < ROUNDING);

                let right = normal(&rights, segment);
                prop_assert!(right.distance(direction.cross(wall.up)) < ROUNDING);

                let w = segment * 4 + 3;
                let length = wall.bottom(segment).distance(wall.bottom(segment + 1));
                prop_assert!((f64::from(ends.data[w]) - length).abs() < 0.01);
                let so_far = f64::from(starts.data[w]) + f64::from(rights.data[w]);
                prop_assert!((so_far - length_so_far).abs() < 0.01);
                length_so_far += length;

                let next = if segment + 1 < count {
                    segment + 1
                } else if wall.closed_ring {
                    0
                } else {
                    // An open line ends square.
                    prop_assert!(end.distance(-direction) < ROUNDING);
                    continue;
                };
                let next_start = normal(&starts, next);
                prop_assert!(
                    end.cross(next_start).length() < ROUNDING,
                    "{end} and {next_start} are two planes"
                );
                let cos_turn = direction.dot(wall.direction(next));
                let miter = unpack_flatten_vec3(&wall.normals, (segment + 1) * 3);
                if cos_turn > -0.49 {
                    prop_assert!(end.dot(miter).abs() < ROUNDING, "not the miter plane");
                } else if cos_turn < -0.51 {
                    prop_assert!(end.dot(miter).abs() > 1. - ROUNDING, "miter not broken");
                }
            }
        }

        /// A segment costs 96 bytes besides its batch ids, its dash table entry
        /// and its gradient progress, and the box is stored once.
        #[test]
        fn a_segment_is_stored_once(wall in walls()) {
            let attributes = wall.build(false);
            let per_segment = [
                attributes.start_high.unwrap(),
                attributes.start_low.unwrap(),
                attributes.end_high.unwrap(),
                attributes.end_low.unwrap(),
                attributes.start_normal_and_length_high.unwrap(),
                attributes.end_normal_and_segment_length.unwrap(),
                attributes.right_normal_and_line_length,
            ];
            let bytes: usize = per_segment.iter().map(|a| a.data.len() * 4).sum();
            prop_assert_eq!(bytes, wall.segment_count() * 96);
        }
    }
}
