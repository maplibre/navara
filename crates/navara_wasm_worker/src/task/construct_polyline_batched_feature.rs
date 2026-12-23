use navara_core::{Extent, Radians};
use navara_feature_component::polyline::{
    construct_flat_polyline_feature, construct_polyline_feature,
};
use navara_geometry::{FloatAttribute, LineProgress, PolylineGeometryAttributes};
use navara_wasm_types::{
    PolylineMaterial,
    polyline::{ConstructedPolylineGeometry, PolylineGeometry, TransferablePolylineBatchedFeature},
};
use wasm_bindgen::prelude::wasm_bindgen;

#[wasm_bindgen(js_name = constructPolylineBatchedFeature)]
pub fn construct_polyline_batched_feature(
    features: TransferablePolylineBatchedFeature,
    material: PolylineMaterial,
    flat: bool,
) -> Option<ConstructedPolylineGeometry> {
    if flat {
        construct_flat_polyline(features, material)
    } else {
        construct_polyline(features, material)
    }
}

fn construct_polyline(
    features: TransferablePolylineBatchedFeature,
    material: PolylineMaterial,
) -> Option<ConstructedPolylineGeometry> {
    let batch = combine_volume_lines(features, &material.into())?;
    Some(
        ConstructedPolylineGeometry::new(
            Some((&batch.extent).into()),
            PolylineGeometry::new(batch.attributes.into(), batch.indices),
        )
        .with_line_progress_range(batch.progress_range),
    )
}

struct VolumeLineBatch {
    extent: Extent<f64, Radians>,
    attributes: PolylineGeometryAttributes,
    indices: Vec<u32>,
    progress_range: Option<[f32; 2]>,
}

/// Builds each line and appends its segments, so that entry `i` of every
/// per-segment attribute and of the segment table is the batch's segment `i`.
/// `None` when no line has a segment.
fn combine_volume_lines(
    mut features: TransferablePolylineBatchedFeature,
    material: &navara_material::PolylineMaterial,
) -> Option<VolumeLineBatch> {
    let crs: navara_core::CRS = (&features.crs).into();

    let mut combined_attributes = PolylineGeometryAttributes::for_volume_batch();
    let mut line_progress = LineProgressCombiner::new(features.has_line_progress());
    let mut indices = vec![];

    let mut combined_extent: Option<Extent<f64, Radians>> = None;

    for idx in 0..features.length {
        let progress = features.line_progress(idx);
        let (geometry, batch_index, batch_id, flags) = features.to_transferable_by_index(idx);

        // TODO: Support RTC for MVT without clamp_to_ground.
        let Some((extent, mut constructed_geometry)) = construct_polyline_feature(
            material,
            geometry,
            &crs,
            flags.ring,
            progress.map_or(LineProgress::None, LineProgress::Mercator),
        ) else {
            continue;
        };

        let segment_count = {
            let attribute = &constructed_geometry.attributes.right_normal_and_line_length;
            attribute.data.len() / attribute.size as usize
        };

        combined_extent = Some(match combined_extent {
            Some(e) => e.union(extent),
            None => extent,
        });

        // Every line's segments are drawn with the same box.
        combined_attributes.position = constructed_geometry.attributes.position;
        indices = constructed_geometry.indices;
        if let (Some(combined), Some(ref mut src)) = (
            combined_attributes.start_normal_and_length_high.as_mut(),
            constructed_geometry.attributes.start_normal_and_length_high,
        ) {
            combined.data.append(&mut src.data);
        }
        if let (Some(combined), Some(ref mut src)) = (
            combined_attributes.end_normal_and_segment_length.as_mut(),
            constructed_geometry
                .attributes
                .end_normal_and_segment_length,
        ) {
            combined.data.append(&mut src.data);
        }
        combined_attributes
            .right_normal_and_line_length
            .data
            .append(
                &mut constructed_geometry
                    .attributes
                    .right_normal_and_line_length
                    .data,
            );

        combined_attributes
            .batch_ids
            .as_mut()
            .unwrap()
            .data
            .extend(std::iter::repeat_n(batch_id.0, segment_count));
        combined_attributes
            .batch_index
            .as_mut()
            .unwrap()
            .data
            .extend(std::iter::repeat_n(batch_index.0, segment_count));

        if let (Some(combined), Some(geo)) = (
            &mut combined_attributes.start_high,
            &mut constructed_geometry.attributes.start_high,
        ) {
            combined.data.append(&mut geo.data);
        }
        if let (Some(combined), Some(geo)) = (
            &mut combined_attributes.start_low,
            &mut constructed_geometry.attributes.start_low,
        ) {
            combined.data.append(&mut geo.data);
        }
        if let (Some(combined), Some(geo)) = (
            &mut combined_attributes.end_high,
            &mut constructed_geometry.attributes.end_high,
        ) {
            combined.data.append(&mut geo.data);
        }
        if let (Some(combined), Some(geo)) = (
            &mut combined_attributes.end_low,
            &mut constructed_geometry.attributes.end_low,
        ) {
            combined.data.append(&mut geo.data);
        }
        if let (Some(combined), Some(geo)) = (
            &mut combined_attributes.line_segments,
            &mut constructed_geometry.attributes.line_segments,
        ) {
            combined.data.append(&mut geo.data);
        }
        line_progress.append(
            constructed_geometry.attributes.line_progress.take(),
            progress,
            segment_count,
            2,
        );
    }

    let (progress, progress_range) = line_progress.finish(2);
    combined_attributes.line_progress = progress;
    Some(VolumeLineBatch {
        extent: combined_extent?,
        attributes: combined_attributes,
        indices,
        progress_range,
    })
}

fn construct_flat_polyline(
    mut features: TransferablePolylineBatchedFeature,
    material: PolylineMaterial,
) -> Option<ConstructedPolylineGeometry> {
    let material: navara_material::PolylineMaterial = material.into();

    let mut combined_attributes = PolylineGeometryAttributes {
        line_distance_and_ends: Some(FloatAttribute::new(vec![], 4)),
        ..PolylineGeometryAttributes::with_batch_id()
    };
    let mut line_progress = LineProgressCombiner::new(features.has_line_progress());
    let mut indices = vec![];
    let mut index_offset = 0;

    for idx in 0..features.length {
        let progress = features.line_progress(idx);
        let (geometry, batch_index, batch_id, flags) = features.to_transferable_by_index(idx);

        let Some(mut constructed_geometry) =
            construct_flat_polyline_feature(geometry, &material, flags, progress)
        else {
            continue;
        };

        let position_length = constructed_geometry.attributes.position.data.len()
            / constructed_geometry.attributes.position.size as usize;
        if position_length == 0 {
            continue;
        }

        combined_attributes
            .position
            .data
            .append(&mut constructed_geometry.attributes.position.data);
        if let (Some(combined), Some(ref mut src)) = (
            combined_attributes.start_normal_and_length_high.as_mut(),
            constructed_geometry.attributes.start_normal_and_length_high,
        ) {
            combined.data.append(&mut src.data);
        }
        if let (Some(combined), Some(ref mut src)) = (
            combined_attributes.end_normal_and_segment_length.as_mut(),
            constructed_geometry
                .attributes
                .end_normal_and_segment_length,
        ) {
            combined.data.append(&mut src.data);
        }
        combined_attributes
            .right_normal_and_line_length
            .data
            .append(
                &mut constructed_geometry
                    .attributes
                    .right_normal_and_line_length
                    .data,
            );
        if let (Some(combined), Some(src)) = (
            &mut combined_attributes.line_distance_and_ends,
            &mut constructed_geometry.attributes.line_distance_and_ends,
        ) {
            combined.data.append(&mut src.data);
        }
        line_progress.append(
            constructed_geometry.attributes.line_progress.take(),
            progress,
            position_length,
            1,
        );

        let mut batch_ids = vec![];
        let mut batch_indices = vec![];
        for _i in 0..position_length {
            batch_ids.push(batch_id.0);
            batch_indices.push(batch_index.0);
        }
        combined_attributes
            .batch_ids
            .as_mut()
            .unwrap()
            .data
            .append(&mut batch_ids);
        combined_attributes
            .batch_index
            .as_mut()
            .unwrap()
            .data
            .append(&mut batch_indices);

        if index_offset == 0 {
            indices.append(&mut constructed_geometry.indices);
        } else {
            for i in constructed_geometry.indices {
                indices.push(i + index_offset);
            }
        }

        index_offset += position_length as u32;
    }

    let (progress, progress_range) = line_progress.finish(1);
    combined_attributes.line_progress = progress;
    // Flat polylines don't have extent since they're in flat coordinates
    Some(
        ConstructedPolylineGeometry::new(
            None,
            PolylineGeometry::new(combined_attributes.into(), indices),
        )
        .with_line_progress_range(progress_range),
    )
}

/// Concatenates the `line_progress` of a batch's lines. A line without one (a
/// polygon outline) takes `LINE_PROGRESS_UNKNOWN` in its entries, which the
/// shaders draw with the gradient's color at progress 0, as MapLibre does. A
/// batch from a source that measures no progress (a vector tile, or a
/// `geojson` source without `lineMetrics`) keeps no attribute, and its lines
/// draw without a gradient. It also keeps the range the batch's known
/// progress covers, from each line's ends, for the gradient's ramp.
struct LineProgressCombiner {
    data: Vec<f32>,
    known: bool,
    range: Option<[f32; 2]>,
}

impl LineProgressCombiner {
    /// `known`: the source measured its lines' progress.
    fn new(known: bool) -> Self {
        Self {
            data: Vec::new(),
            known,
            range: None,
        }
    }

    /// `progress` is the line's built attribute and `ends` where its first
    /// and last position lie on the whole line, when known.
    fn append(
        &mut self,
        progress: Option<FloatAttribute>,
        ends: Option<[f64; 2]>,
        value_count: usize,
        size: usize,
    ) {
        match progress {
            Some(mut progress) => {
                self.known = true;
                self.data.append(&mut progress.data);
                if let Some([start, end]) = ends {
                    let [lo, hi] = self.range.get_or_insert([f32::INFINITY, f32::NEG_INFINITY]);
                    *lo = lo.min(start as f32);
                    *hi = hi.max(end as f32);
                }
            }
            None => self.data.extend(std::iter::repeat_n(
                navara_feature_component::batched_geometry::LINE_PROGRESS_UNKNOWN,
                value_count * size,
            )),
        }
    }

    /// The batch's `line_progress` and the range its known values cover;
    /// neither for a source that measures no progress, and no range for a
    /// batch of polygon outlines only.
    fn finish(self, size: usize) -> (Option<FloatAttribute>, Option<[f32; 2]>) {
        if !self.known {
            return (None, None);
        }
        (Some(FloatAttribute::new(self.data, size as u8)), self.range)
    }
}

#[cfg(test)]
mod tests {
    use navara_geometry::LINE_SEGMENT_TEXELS;

    use super::*;

    /// A fragment reads the segment table at its instance's index, so the
    /// table and every per-segment attribute list the batch's segments in one
    /// order, whatever the lines before them.
    #[test]
    fn a_batch_lists_its_segments_in_one_order() {
        let lines = [
            (7, vec![139., 35., 0., 139.01, 35., 0., 139.01, 35.01, 0.]),
            // One point named twice draws nothing.
            (8, vec![139., 35., 0., 139., 35., 0.]),
            (9, vec![140., 36., 0., 140.02, 36., 0.]),
        ];
        let features = TransferablePolylineBatchedFeature::new(lines.into_iter(), 3);
        let batch = combine_volume_lines(features, &Default::default()).unwrap();

        let attributes = batch.attributes;
        assert_eq!(attributes.batch_ids.unwrap().data, [7., 7., 9.]);
        assert_eq!(attributes.batch_index.unwrap().data, [0, 0, 2]);
        // One box for the whole batch.
        assert_eq!(attributes.position.data.len(), 8 * 3);
        assert_eq!(batch.indices.len(), 36);

        let table = attributes.line_segments.unwrap().data;
        let start_high = attributes.start_high.unwrap().data;
        let start_low = attributes.start_low.unwrap().data;
        assert_eq!(start_high.len(), 3 * 3);
        for (segment, entry) in table.chunks(LINE_SEGMENT_TEXELS * 4).enumerate() {
            let at = segment * 3..segment * 3 + 3;
            assert_eq!(entry[0..3], start_high[at.clone()]);
            assert_eq!(entry[4..7], start_low[at]);
        }
        for attribute in [
            attributes.start_normal_and_length_high.unwrap(),
            attributes.end_normal_and_segment_length.unwrap(),
            attributes.right_normal_and_line_length,
        ] {
            assert_eq!(attribute.data.len(), 3 * 4);
        }
        assert_eq!(attributes.end_high.unwrap().data.len(), 3 * 3);
        assert_eq!(attributes.end_low.unwrap().data.len(), 3 * 3);
    }

    #[test]
    fn line_progress_fills_lines_without_one() {
        let mut combiner = LineProgressCombiner::new(true);
        combiner.append(None, None, 2, 1);
        combiner.append(
            Some(FloatAttribute::new(vec![0.25, 0.5], 1)),
            Some([0.25, 0.5]),
            2,
            1,
        );
        let (combined, range) = combiner.finish(1);
        let combined = combined.unwrap();
        assert_eq!(combined.data, vec![-1., -1., 0.25, 0.5]);
        assert_eq!(combined.size, 1);
        // The outline's unknown progress stays out of the range.
        assert_eq!(range, Some([0.25, 0.5]));
    }

    /// The range spans every line's ends, in any order.
    #[test]
    fn line_progress_range_spans_the_lines() {
        let mut combiner = LineProgressCombiner::new(true);
        for ends in [[0.5, 0.75], [0.125, 0.25], [0.25, 0.5]] {
            let values = vec![ends[0] as f32, ends[1] as f32];
            combiner.append(Some(FloatAttribute::new(values, 1)), Some(ends), 2, 1);
        }
        assert_eq!(combiner.finish(1).1, Some([0.125, 0.75]));
    }

    /// Polygon outlines of a source that measures progress keep the
    /// attribute, so they draw the gradient's start, with no range.
    #[test]
    fn a_batch_of_outlines_keeps_unknown_progress() {
        let mut combiner = LineProgressCombiner::new(true);
        combiner.append(None, None, 2, 2);
        let (combined, range) = combiner.finish(2);
        assert_eq!(combined.unwrap().data, vec![-1.; 4]);
        assert_eq!(range, None);
    }

    #[test]
    fn a_batch_without_measured_progress_has_no_attribute() {
        let mut combiner = LineProgressCombiner::new(false);
        combiner.append(None, None, 3, 2);
        assert_eq!(combiner.finish(2), (None, None));
    }
}
