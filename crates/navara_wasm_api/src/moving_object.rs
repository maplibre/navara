//! Moving objects: positions sampled over time, packed once for the GPU and
//! evaluated on the CPU with the same rules.
//!
//! An object is shown from `max(availability start, first sample)` to
//! `min(availability end, last sample)`, both inclusive. Between two samples
//! its position is the linear interpolation of their ECEF positions. Samples
//! are ordered by time; of samples with the same time the later one in the
//! input wins, and a sample with a non-finite value is dropped.

use navara_core::{CRS, EncodedVec3, WGS84_64};
use navara_math::Vec3;
use navara_wasm_types::LLE;
use wasm_bindgen::prelude::*;

/// Sample offsets and counts are stored as f32 texels, exact up to 2^24.
pub const MAX_SAMPLES: usize = 1 << 24;

/// A segment shorter than this on the ground keeps the previous heading.
const STILL_METERS: f64 = 1e-3;

/// Floats per sample in [`PackedObjects::sample_texels`]: three RGBA texels.
pub const SAMPLE_FLOATS: usize = 12;
/// Floats per object in [`PackedObjects::record_texels`]: two RGBA texels.
pub const RECORD_FLOATS: usize = 8;

/// `t` as an f32 high half and the f32 rest, which add up to `t` with the
/// precision of about 48 bits, so seconds over decades keep sub-ms steps.
fn split_time(t: f64) -> (f32, f32) {
    let high = t as f32;
    (high, (t - high as f64) as f32)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Track {
    pub first: usize,
    pub count: usize,
    /// Seconds since the epoch; `start > end` never shows the object.
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Default)]
pub struct PackedObjects {
    /// Unix time in ms of the earliest sample; times count from it.
    pub epoch_ms: f64,
    pub tracks: Vec<Track>,
    /// Seconds since the epoch, strictly increasing within a track.
    pub times: Vec<f64>,
    pub ecef: Vec<Vec3>,
    /// Radians clockwise from north of the segment starting at the sample.
    pub headings: Vec<f64>,
    pub max_count: usize,
}

struct Sample {
    time_ms: f64,
    lng: f64,
    lat: f64,
    height: f64,
}

/// Packs the samples of `counts.len()` objects.
///
/// Object `i` owns the next `counts[i]` entries of `times_ms` (Unix ms) and
/// `lng_lat_h` (degrees, degrees, meters), and `availability_ms[2i..2i+2]`
/// bounds when it is shown (non-finite: unbounded).
pub fn pack(
    counts: &[u32],
    times_ms: &[f64],
    lng_lat_h: &[f64],
    availability_ms: &[f64],
) -> Result<PackedObjects, String> {
    // u64: a usize sum wraps on wasm32.
    let total: u64 = counts.iter().map(|&c| c as u64).sum();
    if total != times_ms.len() as u64 {
        return Err(format!(
            "counts add up to {total} samples, times hold {}",
            times_ms.len()
        ));
    }
    if lng_lat_h.len() != times_ms.len() * 3 {
        return Err(format!(
            "{} positions for {} times",
            lng_lat_h.len() as f64 / 3.0,
            times_ms.len()
        ));
    }
    if availability_ms.len() != counts.len() * 2 {
        return Err(format!(
            "{} availability bounds for {} objects",
            availability_ms.len(),
            counts.len()
        ));
    }
    if total > MAX_SAMPLES as u64 {
        return Err(format!("{total} samples exceed the limit of {MAX_SAMPLES}"));
    }

    let mut objects: Vec<Vec<Sample>> = Vec::with_capacity(counts.len());
    let mut epoch_ms = f64::INFINITY;
    let mut cursor = 0;
    for &count in counts {
        let mut samples: Vec<Sample> = (cursor..cursor + count as usize)
            .map(|k| Sample {
                time_ms: times_ms[k],
                lng: lng_lat_h[k * 3],
                lat: lng_lat_h[k * 3 + 1],
                height: lng_lat_h[k * 3 + 2],
            })
            .filter(|s| {
                s.time_ms.is_finite()
                    && s.lng.is_finite()
                    && s.lat.is_finite()
                    && s.height.is_finite()
            })
            .collect();
        cursor += count as usize;
        // Stable, so equal times keep their input order and the last wins.
        samples.sort_by(|a, b| a.time_ms.total_cmp(&b.time_ms));
        let mut kept: Vec<Sample> = Vec::with_capacity(samples.len());
        for s in samples {
            match kept.last_mut() {
                Some(last) if last.time_ms == s.time_ms => *last = s,
                _ => kept.push(s),
            }
        }
        if let Some(first) = kept.first() {
            epoch_ms = epoch_ms.min(first.time_ms);
        }
        objects.push(kept);
    }
    if !epoch_ms.is_finite() {
        epoch_ms = 0.0;
    }

    let mut packed = PackedObjects {
        epoch_ms,
        ..Default::default()
    };
    for (i, samples) in objects.into_iter().enumerate() {
        let first = packed.times.len();
        let count = samples.len();
        packed.max_count = packed.max_count.max(count);
        let frames: Vec<(Vec3, Vec3, Vec3)> = samples
            .iter()
            .map(|s| {
                let p = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(s.lng, s.lat, s.height), 0.0);
                let (lng, lat) = (s.lng.to_radians(), s.lat.to_radians());
                let east = Vec3::new(-lng.sin(), lng.cos(), 0.0);
                let north = Vec3::new(-lat.sin() * lng.cos(), -lat.sin() * lng.sin(), lat.cos());
                (p, east, north)
            })
            .collect();
        for s in &samples {
            packed.times.push((s.time_ms - epoch_ms) / 1000.0);
        }
        packed.ecef.extend(frames.iter().map(|f| f.0));
        packed.headings.extend(segment_headings(&frames));

        let (lo, hi) = (availability_ms[i * 2], availability_ms[i * 2 + 1]);
        let (start, end) = if count == 0 {
            (1.0, 0.0)
        } else {
            let t_first = packed.times[first];
            let t_last = packed.times[first + count - 1];
            (
                if lo.is_finite() {
                    t_first.max((lo - epoch_ms) / 1000.0)
                } else {
                    t_first
                },
                if hi.is_finite() {
                    t_last.min((hi - epoch_ms) / 1000.0)
                } else {
                    t_last
                },
            )
        };
        packed.tracks.push(Track {
            first,
            count,
            start,
            end,
        });
    }
    Ok(packed)
}

/// Headings of the segments starting at each sample. A segment that does not
/// move on the ground takes the heading before it (the first moving one when
/// none is before it); the last sample takes the last segment's.
fn segment_headings(frames: &[(Vec3, Vec3, Vec3)]) -> Vec<f64> {
    let n = frames.len();
    let segments: Vec<Option<f64>> = (0..n.saturating_sub(1))
        .map(|i| {
            let (p, east, north) = frames[i];
            let d = frames[i + 1].0 - p;
            let (e, nn) = (d.dot(east), d.dot(north));
            (e.hypot(nn) >= STILL_METERS).then(|| e.atan2(nn))
        })
        .collect();
    let leading = segments.iter().flatten().next().copied().unwrap_or(0.0);
    let mut out = Vec::with_capacity(n);
    let mut current = leading;
    for s in &segments {
        if let Some(h) = s {
            current = *h;
        }
        out.push(current);
    }
    if n > 0 {
        out.push(current);
    }
    out
}

impl PackedObjects {
    /// Per sample: (RTE high xyz, time high), (RTE low xyz, time low),
    /// (heading, 0, 0, 0).
    pub fn sample_texels(&self) -> Vec<f32> {
        let mut out = Vec::with_capacity(self.times.len() * SAMPLE_FLOATS);
        for ((p, t), h) in self.ecef.iter().zip(&self.times).zip(&self.headings) {
            let e = EncodedVec3::encode_xyz(p.x, p.y, p.z);
            let (t_high, t_low) = split_time(*t);
            out.extend_from_slice(&[
                e.high.x as f32,
                e.high.y as f32,
                e.high.z as f32,
                t_high,
                e.low.x as f32,
                e.low.y as f32,
                e.low.z as f32,
                t_low,
                *h as f32,
                0.0,
                0.0,
                0.0,
            ]);
        }
        out
    }

    /// Per object: (first sample, sample count, start high, end high),
    /// (start low, end low, 0, 0).
    pub fn record_texels(&self) -> Vec<f32> {
        let mut out = Vec::with_capacity(self.tracks.len() * RECORD_FLOATS);
        for t in &self.tracks {
            let (start_high, start_low) = split_time(t.start);
            let (end_high, end_low) = split_time(t.end);
            out.extend_from_slice(&[
                t.first as f32,
                t.count as f32,
                start_high,
                end_high,
                start_low,
                end_low,
                0.0,
                0.0,
            ]);
        }
        out
    }

    /// ECEF position and heading of object `index` at `t` seconds since the
    /// epoch, or `None` when it is not shown then.
    pub fn evaluate(&self, index: usize, t: f64) -> Option<(Vec3, f64)> {
        let track = self.tracks.get(index)?;
        if !(track.start <= t && t <= track.end) {
            return None;
        }
        let times = &self.times[track.first..track.first + track.count];
        let i = times.partition_point(|&x| x <= t).checked_sub(1)?;
        let k = track.first + i;
        if i + 1 == track.count {
            return Some((self.ecef[k], self.headings[k]));
        }
        let u = (t - times[i]) / (times[i + 1] - times[i]);
        Some((self.ecef[k].lerp(self.ecef[k + 1], u), self.headings[k]))
    }
}

/// Samples of moving objects packed for the GPU (see the module docs).
#[wasm_bindgen]
pub struct MovingObjectSamples {
    inner: PackedObjects,
}

#[wasm_bindgen]
impl MovingObjectSamples {
    #[wasm_bindgen(constructor)]
    pub fn new(
        counts: &[u32],
        times_ms: &[f64],
        lng_lat_h: &[f64],
        availability_ms: &[f64],
    ) -> Result<MovingObjectSamples, JsError> {
        pack(counts, times_ms, lng_lat_h, availability_ms)
            .map(|inner| MovingObjectSamples { inner })
            .map_err(|e| JsError::new(&e))
    }

    #[wasm_bindgen(getter, js_name = epochMs)]
    pub fn epoch_ms(&self) -> f64 {
        self.inner.epoch_ms
    }

    #[wasm_bindgen(getter, js_name = objectCount)]
    pub fn object_count(&self) -> u32 {
        self.inner.tracks.len() as u32
    }

    #[wasm_bindgen(getter, js_name = sampleCount)]
    pub fn sample_count(&self) -> u32 {
        self.inner.times.len() as u32
    }

    #[wasm_bindgen(getter, js_name = maxSampleCount)]
    pub fn max_sample_count(&self) -> u32 {
        self.inner.max_count as u32
    }

    #[wasm_bindgen(js_name = sampleTexels)]
    pub fn sample_texels(&self) -> Vec<f32> {
        self.inner.sample_texels()
    }

    #[wasm_bindgen(js_name = recordTexels)]
    pub fn record_texels(&self) -> Vec<f32> {
        self.inner.record_texels()
    }

    /// `[lng, lat, height, heading]` (degrees, degrees, meters, degrees
    /// clockwise from north) of object `index` at `time_ms` (Unix ms), or
    /// `undefined` when it is not shown then.
    #[wasm_bindgen(js_name = positionAt)]
    pub fn position_at(&self, index: u32, time_ms: f64) -> Option<Vec<f64>> {
        let t = (time_ms - self.inner.epoch_ms) / 1000.0;
        let (p, heading) = self.inner.evaluate(index as usize, t)?;
        let lle: LLE = CRS::Geocentric.to_lle(WGS84_64, p, 0.0).into();
        Some(vec![
            lle.lng.to_degrees(),
            lle.lat.to_degrees(),
            lle.height,
            heading.to_degrees(),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::collections::BTreeMap;

    /// Total-ordered f64 key for the oracle's map.
    #[derive(Clone, Copy, PartialEq, PartialOrd)]
    struct Key(f64);
    impl Eq for Key {}
    #[allow(clippy::derive_ord_xor_partial_ord)]
    impl Ord for Key {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            self.0.total_cmp(&other.0)
        }
    }

    /// The spec read independently: CZML LINEAR interpolation of Cartesian
    /// positions, samples merged as Cesium's `mergeNewSamples` does (a sample
    /// at an existing time replaces it), `ExtrapolationType.NONE` outside the
    /// samples and nothing outside the availability.
    fn oracle(
        samples: &[(f64, f64, f64, f64)],
        availability: (f64, f64),
        time_ms: f64,
    ) -> Option<Vec3> {
        let mut merged: BTreeMap<Key, Vec3> = BTreeMap::new();
        for &(t, lng, lat, h) in samples {
            if [t, lng, lat, h].iter().all(|v| v.is_finite()) {
                merged.insert(
                    Key(t),
                    CRS::Geographic.to_vec3(WGS84_64, Vec3::new(lng, lat, h), 0.0),
                );
            }
        }
        if availability.0.is_finite() && time_ms < availability.0 {
            return None;
        }
        if availability.1.is_finite() && time_ms > availability.1 {
            return None;
        }
        let entries: Vec<(f64, Vec3)> = merged.into_iter().map(|(k, v)| (k.0, v)).collect();
        for w in entries.windows(2) {
            let ((t0, p0), (t1, p1)) = (w[0], w[1]);
            if t0 <= time_ms && time_ms <= t1 {
                if time_ms == t1 {
                    return Some(p1);
                }
                return Some(p0 + (p1 - p0) * ((time_ms - t0) / (t1 - t0)));
            }
        }
        match entries.as_slice() {
            [(t, p)] if *t == time_ms => Some(*p),
            _ => None,
        }
    }

    fn pack_one(samples: &[(f64, f64, f64, f64)], availability: (f64, f64)) -> PackedObjects {
        let times: Vec<f64> = samples.iter().map(|s| s.0).collect();
        let positions: Vec<f64> = samples.iter().flat_map(|s| [s.1, s.2, s.3]).collect();
        pack(
            &[samples.len() as u32],
            &times,
            &positions,
            &[availability.0, availability.1],
        )
        .unwrap()
    }

    fn eval_ms(p: &PackedObjects, index: usize, time_ms: f64) -> Option<Vec3> {
        p.evaluate(index, (time_ms - p.epoch_ms) / 1000.0)
            .map(|r| r.0)
    }

    const T0: f64 = 1_602_828_026_000.0;

    #[test]
    fn interpolates_linearly_in_ecef_between_the_samples_around_the_time() {
        let s = [
            (T0, 139.70, 35.66, 0.0),
            (T0 + 10_000.0, 139.71, 35.66, 0.0),
        ];
        let p = pack_one(&s, (f64::NEG_INFINITY, f64::INFINITY));
        let a = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(139.70, 35.66, 0.0), 0.0);
        let b = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(139.71, 35.66, 0.0), 0.0);
        let mid = eval_ms(&p, 0, T0 + 2_500.0).unwrap();
        assert!((mid - (a + (b - a) * 0.25)).length() < 1e-6);
        assert_eq!(eval_ms(&p, 0, T0 + 10_000.0), Some(b));
        assert_eq!(eval_ms(&p, 0, T0), Some(a));
    }

    #[test]
    fn hides_the_object_outside_its_samples_and_its_availability() {
        let s = [
            (T0, 139.70, 35.66, 0.0),
            (T0 + 10_000.0, 139.71, 35.66, 0.0),
        ];
        let p = pack_one(&s, (T0 + 1_000.0, T0 + 5_000.0));
        assert_eq!(eval_ms(&p, 0, T0 - 1.0), None);
        assert_eq!(eval_ms(&p, 0, T0 + 500.0), None);
        assert!(eval_ms(&p, 0, T0 + 1_000.0).is_some());
        assert!(eval_ms(&p, 0, T0 + 5_000.0).is_some());
        assert_eq!(eval_ms(&p, 0, T0 + 5_001.0), None);
        let open = pack_one(&s, (f64::NEG_INFINITY, f64::INFINITY));
        assert_eq!(eval_ms(&open, 0, T0 + 10_001.0), None);
    }

    #[test]
    fn the_later_of_two_samples_at_the_same_time_wins() {
        let s = [
            (T0 + 10_000.0, 139.71, 35.66, 0.0),
            (T0, 139.70, 35.66, 0.0),
            (T0, 139.80, 35.66, 0.0),
        ];
        let p = pack_one(&s, (f64::NEG_INFINITY, f64::INFINITY));
        let won = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(139.80, 35.66, 0.0), 0.0);
        assert_eq!(p.tracks[0].count, 2);
        assert_eq!(eval_ms(&p, 0, T0), Some(won));
    }

    #[test]
    fn drops_non_finite_samples_and_hides_objects_left_without_any() {
        let p = pack(
            &[2, 1],
            &[T0, f64::NAN, T0],
            &[139.7, 35.6, 0.0, 139.7, 35.6, 0.0, f64::INFINITY, 35.6, 0.0],
            &[f64::NAN; 4],
        )
        .unwrap();
        assert_eq!(p.tracks[0].count, 1);
        assert_eq!(p.tracks[1].count, 0);
        assert!(eval_ms(&p, 0, T0).is_some());
        assert_eq!(eval_ms(&p, 1, T0), None);
        assert!(p.tracks[1].start > p.tracks[1].end);
    }

    #[test]
    fn rejects_counts_whose_sum_would_wrap_a_32_bit_size() {
        assert!(pack(&[u32::MAX, 1], &[], &[], &[0.0; 4]).is_err());
    }

    #[test]
    fn rejects_inputs_whose_lengths_disagree() {
        assert!(pack(&[2], &[T0], &[0.0; 3], &[0.0; 2]).is_err());
        assert!(pack(&[1], &[T0], &[0.0; 2], &[0.0; 2]).is_err());
        assert!(pack(&[1], &[T0], &[0.0; 3], &[0.0; 1]).is_err());
    }

    #[test]
    fn heading_follows_the_segment_and_holds_while_still() {
        let s = [
            (T0, 139.70, 35.66, 0.0),
            (T0 + 1_000.0, 139.71, 35.66, 0.0), // east
            (T0 + 2_000.0, 139.71, 35.66, 0.0), // still
            (T0 + 3_000.0, 139.71, 35.67, 0.0), // north
        ];
        let p = pack_one(&s, (f64::NEG_INFINITY, f64::INFINITY));
        let h: Vec<f64> = p.headings.iter().map(|h| h.to_degrees()).collect();
        assert!((h[0] - 90.0).abs() < 0.1, "{h:?}");
        assert!((h[1] - 90.0).abs() < 0.1, "{h:?}");
        assert!(h[2].abs() < 0.1, "{h:?}");
        assert!(h[3].abs() < 0.1, "{h:?}");
    }

    #[test]
    fn texels_carry_rte_halves_that_add_up_to_the_position() {
        let s = [(T0, 139.70, 35.66, 12.0)];
        let p = pack_one(&s, (f64::NEG_INFINITY, f64::INFINITY));
        let t = p.sample_texels();
        let exact = p.ecef[0];
        let sum = Vec3::new(
            t[0] as f64 + t[4] as f64,
            t[1] as f64 + t[5] as f64,
            t[2] as f64 + t[6] as f64,
        );
        assert!((sum - exact).length() < 0.01);
        assert_eq!(
            p.record_texels(),
            vec![0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        );
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        /// The packed samples evaluate as the spec oracle does at every
        /// sample time, between them and around the ends.
        #[test]
        fn evaluation_matches_the_spec_oracle(
            raw in prop::collection::vec(
                (0u32..20, 139.6f64..139.8, 35.6f64..35.7, -10.0f64..100.0),
                0..12,
            ),
            lo in prop::option::of(0u32..20),
            hi in prop::option::of(0u32..20),
            probe in 0u32..80,
        ) {
            let samples: Vec<(f64, f64, f64, f64)> = raw
                .iter()
                .map(|&(t, a, b, h)| (T0 + t as f64 * 1_000.0, a, b, h))
                .collect();
            let availability = (
                lo.map_or(f64::NEG_INFINITY, |v| T0 + v as f64 * 1_000.0),
                hi.map_or(f64::INFINITY, |v| T0 + v as f64 * 1_000.0),
            );
            let p = pack_one(&samples, availability);
            let time = T0 - 1_000.0 + probe as f64 * 250.0;
            let got = eval_ms(&p, 0, time);
            let want = oracle(&samples, availability, time);
            match (got, want) {
                (None, None) => {}
                (Some(g), Some(w)) => prop_assert!((g - w).length() < 1e-4, "{g:?} {w:?}"),
                other => prop_assert!(false, "{other:?} at {time}"),
            }
        }

        /// Every time the texels hold, split into an f32 high and low half,
        /// adds back up to the time within 1 ms over a 10-year span.
        #[test]
        fn texel_times_add_up_to_the_time(
            offsets in prop::collection::vec(0.0f64..315_576_000.0, 1..8),
        ) {
            let mut t: Vec<f64> = offsets.iter().map(|o| T0 + o * 1_000.0).collect();
            t.sort_by(f64::total_cmp);
            t.dedup();
            let samples: Vec<(f64, f64, f64, f64)> =
                t.iter().enumerate().map(|(i, &t)| (t, 139.7 + i as f64 * 1e-3, 35.66, 0.0)).collect();
            let p = pack(
                &[1, (samples.len() - 1) as u32],
                &samples.iter().map(|s| s.0).collect::<Vec<_>>(),
                &samples.iter().flat_map(|s| [s.1, s.2, s.3]).collect::<Vec<_>>(),
                &[f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY],
            )
            .unwrap();
            let texels = p.sample_texels();
            for (k, want) in p.times.iter().enumerate() {
                let got = texels[k * SAMPLE_FLOATS + 3] as f64 + texels[k * SAMPLE_FLOATS + 7] as f64;
                prop_assert!((got - want).abs() < 1e-3, "sample {k}: {got} vs {want}");
            }
            let records = p.record_texels();
            for (i, track) in p.tracks.iter().enumerate() {
                let r = &records[i * RECORD_FLOATS..];
                let start = r[2] as f64 + r[4] as f64;
                let end = r[3] as f64 + r[5] as f64;
                prop_assert!((start - track.start).abs() < 1e-3, "start {start} vs {}", track.start);
                prop_assert!((end - track.end).abs() < 1e-3, "end {end} vs {}", track.end);
            }
        }

        /// Corrupted inputs never panic: they fail with an error or pack.
        #[test]
        fn corrupted_inputs_never_panic(
            counts in prop::collection::vec(0u32..5, 0..4),
            times in prop::collection::vec(prop::num::f64::ANY, 0..12),
            positions in prop::collection::vec(prop::num::f64::ANY, 0..36),
            availability in prop::collection::vec(prop::num::f64::ANY, 0..8),
            probe in prop::num::f64::ANY,
        ) {
            if let Ok(p) = pack(&counts, &times, &positions, &availability) {
                for i in 0..p.tracks.len() {
                    let _ = p.evaluate(i, probe);
                }
                let _ = p.sample_texels();
            }
        }
    }
}
