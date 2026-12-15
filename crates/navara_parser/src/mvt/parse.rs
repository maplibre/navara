//! ECS-free MVT geometry parse core.
//!
//! Decodes an MVT tile, projects tile coordinates to geographic/center space and
//! aggregates the vertices of each matched target layer into plain `Vec` buffers.
//! No batch-id assignment, tag registration or entity spawning happens here: the
//! output is pure data that the main thread finalizes (or that is transferred out
//! of a Web Worker). See [`parse_mvt_tile`].

use std::sync::Arc;

use geozero::GeomProcessor;
use geozero::mvt::{Message, Tile as MvtTile, process_geom, tile};
use navara_core::{CRS, TileXYZ, WGS84_64};
use navara_geometry::{
    Hierarchy, PolylineFlags, WindingOrder, draped_ring_boundary_runs, open_ring_len,
    pole_of_inaccessibility, tile_ring_boundary_runs,
};
use navara_math::{FloatType, Vec3};

use super::config::{LayerParseConfig, LayerParseKind, LineAnchors, PointEmitter, PolygonAnchors};
use super::pos_converter::PosConverter;
use crate::line_placement::{
    ALWAYS_SHOWN, AlongLine, LinePath, push_anchor_line_data, tangent_to_bearing,
};
use crate::property_path::{number_text, value_at, value_text};
use crate::scatter::{heading_with_model, inside_rings};

// ============================================================================
// Output types
// ============================================================================

/// Plain, ECS-free geometry payload for one parsed group.
///
/// The field layout intentionally mirrors the builder-side accumulators in
/// `navara_feature_component` so finalization is a direct field move.
#[derive(Debug, PartialEq)]
pub enum ParsedGeometry {
    Points {
        /// Geographic coordinates (lon, lat, 0) kept for terrain height updates.
        coords: Vec<Vec3>,
        batch_indices: Vec<u32>,
        /// RTC-encoded positions relative to the tile center (3 f32 per vertex).
        encoded_coords: Vec<f32>,
        /// Tangent bearing at each anchor, in degrees clockwise from north.
        /// Empty unless the emitter placed its anchors along a line.
        bearings: Vec<f32>,
        /// `SCALE_BAND_STRIDE` scalars per anchor — see the `GeomBuf` variant.
        scale_bands: Vec<f32>,
        /// `PATH_SAMPLES` east/north metre offsets per anchor (stride
        /// `2 * PATH_SAMPLES`). Empty unless this is along-line text.
        path_samples: Vec<f32>,
        /// `PATH_META_STRIDE` scalars per anchor — see the `GeomBuf` variant.
        path_meta: Vec<f32>,
    },
    Polylines {
        points: Vec<f64>,
        points_sizes: Vec<u32>,
        batch_indices: Vec<u32>,
        /// Per polyline, its [`PolylineFlags`] byte. A ring's repeated first
        /// vertex is a seam the renderer joins; an open line keeps its end caps
        /// even when its endpoints coincide, and knows which of its ends are
        /// its own rather than cut by the tiler's clip ([`is_own_line_end`]).
        line_flags: Vec<u8>,
    },
    Polygons {
        outer_rings: Vec<f64>,
        outer_ring_sizes: Vec<u32>,
        holes: Vec<f64>,
        holes_total_sizes: Vec<u32>,
        holes_sizes: Vec<u32>,
        holes_boundaries: Vec<u32>,
        expected_winding_orders: Vec<u8>,
        batch_indices: Vec<u32>,
    },
}

impl ParsedGeometry {
    /// Number of geometry items. One global batch id must be generated per item
    /// during finalization; this equals `batch_indices.len()` for every kind.
    pub fn item_count(&self) -> usize {
        match self {
            ParsedGeometry::Points { batch_indices, .. } => batch_indices.len(),
            ParsedGeometry::Polylines { batch_indices, .. } => batch_indices.len(),
            ParsedGeometry::Polygons { batch_indices, .. } => batch_indices.len(),
        }
    }
}

/// One parsed geometry group for a single (layer, kind) pair.
pub struct ParsedLayerGroup {
    pub layer_id: String,
    pub kind: LayerParseKind,
    /// Number of distinct features that produced geometry for this kind.
    pub feature_count: u32,
    /// All per-feature MVT tag pairs concatenated, in commit order.
    pub feature_tags_flat: Vec<u32>,
    /// Per-feature tag counts, parallel to `feature_count`.
    pub feature_tag_sizes: Vec<u32>,
    /// Top-level MVT feature ids, parallel to `feature_tag_sizes`, or empty when
    /// no feature in the group has an id.
    pub feature_ids: Vec<Option<u64>>,
    pub keys: Arc<Vec<String>>,
    pub values: Arc<Vec<tile::Value>>,
    pub geometry: ParsedGeometry,
}

/// Flatten geographic `Vec3` coordinates into a packed `[x, y, z, ...]` buffer.
///
/// Inverse of [`unflatten_vec3`]. Both live here so the pack order is single-
/// sourced: the Web Worker packs point coordinates with this before transfer and
/// the main thread unpacks them with `unflatten_vec3` on completion.
pub fn flatten_vec3(coords: Vec<Vec3>) -> Vec<f64> {
    let mut out = Vec::with_capacity(coords.len() * 3);
    for c in coords {
        out.push(c.x);
        out.push(c.y);
        out.push(c.z);
    }
    out
}

/// Unpack a packed `[x, y, z, ...]` buffer into `Vec3`s. Inverse of [`flatten_vec3`].
///
/// `flat.len()` must be a multiple of 3 — always true for buffers produced by
/// [`flatten_vec3`]; a remainder means the packed streams and their meta got out
/// of sync (version skew or a corrupt tile), which would otherwise surface only
/// as silently mismatched coordinate/batch-index lengths downstream.
pub fn unflatten_vec3(flat: &[f64]) -> Vec<Vec3> {
    debug_assert!(
        flat.len().is_multiple_of(3),
        "packed vec3 stream length {} is not a multiple of 3",
        flat.len()
    );
    flat.as_chunks::<3>()
        .0
        .iter()
        .map(|&[x, y, z]| Vec3::new(x, y, z))
        .collect()
}

// ============================================================================
// Internal per-kind accumulation
// ============================================================================

/// Growing plain buffers for a single geometry kind.
enum GeomBuf {
    Points {
        coords: Vec<Vec3>,
        batch_indices: Vec<u32>,
        encoded_coords: Vec<f32>,
        /// Tangent bearing at each anchor, in degrees clockwise from north.
        /// Empty until the first along-line anchor; from then on the same
        /// length as `coords`, with plain anchors (points, polygon labels)
        /// back-filled by `push_anchor_line_data`.
        bearings: Vec<f32>,
        /// `SCALE_BAND_STRIDE` scalars per anchor: the `(min, max]` ground
        /// metres per screen pixel over which it is shown. Filled exactly when
        /// `bearings` is.
        scale_bands: Vec<f32>,
        /// `PATH_SAMPLES` east/north metre offsets per anchor (stride
        /// `2 * PATH_SAMPLES`), for bending glyphs along the line. Text only.
        path_samples: Vec<f32>,
        /// `PATH_META_STRIDE` scalars per anchor: the metres between adjacent
        /// path samples, then how far the real line runs either side of the
        /// anchor.
        path_meta: Vec<f32>,
    },
    Polylines {
        points: Vec<f64>,
        points_sizes: Vec<u32>,
        batch_indices: Vec<u32>,
        /// Per polyline, `None` for a polygon ring, and for an open line how
        /// far its first and last points lie outside the tile's square. Its
        /// flags wait for the whole MVT layer's clip rectangle.
        end_overshoots: Vec<Option<[f64; 2]>>,
    },
    Polygons {
        outer_rings: Vec<f64>,
        outer_ring_sizes: Vec<u32>,
        holes: Vec<f64>,
        holes_total_sizes: Vec<u32>,
        holes_sizes: Vec<u32>,
        holes_boundaries: Vec<u32>,
        expected_winding_orders: Vec<u8>,
        batch_indices: Vec<u32>,
    },
}

impl GeomBuf {
    fn new(kind: LayerParseKind) -> Self {
        match kind {
            LayerParseKind::Point
            | LayerParseKind::Heatmap
            | LayerParseKind::Billboard
            | LayerParseKind::Text
            | LayerParseKind::Scatter => GeomBuf::Points {
                coords: Vec::new(),
                batch_indices: Vec::new(),
                encoded_coords: Vec::new(),
                bearings: Vec::new(),
                scale_bands: Vec::new(),
                path_samples: Vec::new(),
                path_meta: Vec::new(),
            },
            LayerParseKind::Polyline => GeomBuf::Polylines {
                points: Vec::new(),
                points_sizes: Vec::new(),
                batch_indices: Vec::new(),
                end_overshoots: Vec::new(),
            },
            LayerParseKind::Polygon => GeomBuf::Polygons {
                outer_rings: Vec::new(),
                outer_ring_sizes: Vec::new(),
                holes: Vec::new(),
                holes_total_sizes: Vec::new(),
                holes_sizes: Vec::new(),
                holes_boundaries: Vec::new(),
                expected_winding_orders: Vec::new(),
                batch_indices: Vec::new(),
            },
        }
    }

    /// `clip_overshoot` is the largest overshoot past the tile's square of the
    /// whole MVT layer's lines ([`MvtFeatureProcessor::clip_overshoot`]).
    fn into_parsed(self, clip_overshoot: f64) -> ParsedGeometry {
        match self {
            GeomBuf::Points {
                coords,
                batch_indices,
                encoded_coords,
                bearings,
                scale_bands,
                path_samples,
                path_meta,
            } => ParsedGeometry::Points {
                coords,
                batch_indices,
                encoded_coords,
                bearings,
                scale_bands,
                path_samples,
                path_meta,
            },
            GeomBuf::Polylines {
                points,
                points_sizes,
                batch_indices,
                end_overshoots,
            } => ParsedGeometry::Polylines {
                points,
                points_sizes,
                batch_indices,
                line_flags: end_overshoots
                    .into_iter()
                    .map(|ends| {
                        match ends {
                            None => PolylineFlags::RING,
                            Some([start, end]) => PolylineFlags {
                                ring: false,
                                ends: Some((
                                    is_own_line_end(start, clip_overshoot),
                                    is_own_line_end(end, clip_overshoot),
                                )),
                            },
                        }
                        .to_byte()
                    })
                    .collect(),
            },
            GeomBuf::Polygons {
                outer_rings,
                outer_ring_sizes,
                holes,
                holes_total_sizes,
                holes_sizes,
                holes_boundaries,
                expected_winding_orders,
                batch_indices,
            } => ParsedGeometry::Polygons {
                outer_rings,
                outer_ring_sizes,
                holes,
                holes_total_sizes,
                holes_sizes,
                holes_boundaries,
                expected_winding_orders,
                batch_indices,
            },
        }
    }
}

/// Per-kind group state, tracking per-feature batch indices while accumulating.
struct GroupAccum {
    kind: LayerParseKind,
    feature_count: u32,
    committed: bool,
    current_batch_index: u32,
    feature_tags_flat: Vec<u32>,
    feature_tag_sizes: Vec<u32>,
    feature_ids: Vec<Option<u64>>,
    geom: GeomBuf,
}

impl GroupAccum {
    fn new(kind: LayerParseKind) -> Self {
        Self {
            kind,
            feature_count: 0,
            committed: false,
            current_batch_index: 0,
            feature_tags_flat: Vec::new(),
            feature_tag_sizes: Vec::new(),
            feature_ids: Vec::new(),
            geom: GeomBuf::new(kind),
        }
    }
}

// ============================================================================
// GeomProcessor
// ============================================================================

/// Accumulation state for one matched target layer: its parse config plus one
/// [`GroupAccum`] per geometry kind it has emitted so far.
///
/// Several target layers can share a single MVT sublayer. They are all walked
/// in one pass — the tile is decoded and projected once — and only feature
/// emission fans out into one `LayerAccum` per layer.
struct LayerAccum<'a> {
    config: &'a LayerParseConfig,
    groups: Vec<GroupAccum>,
    /// The current feature's value of the layer's model property
    /// (`ModelRule::property`), as text.
    model_value: Option<String>,
}

impl LayerAccum<'_> {
    /// Ensure a group for `kind` exists, commit the current feature into it on
    /// first use, and return `(group_index, batch_index)`. Returning the index
    /// lets callers address the group directly via `groups[idx]` instead of
    /// re-scanning `groups` for `kind` on every accumulated item.
    fn commit_group(
        &mut self,
        kind: LayerParseKind,
        pending_tags: &[u32],
        pending_id: Option<u64>,
    ) -> (usize, u32) {
        let idx = match self.groups.iter().position(|g| g.kind == kind) {
            Some(idx) => idx,
            None => {
                self.groups.push(GroupAccum::new(kind));
                self.groups.len() - 1
            }
        };
        let group = &mut self.groups[idx];
        if !group.committed {
            group.current_batch_index = group.feature_count;
            group.feature_count += 1;
            group.committed = true;
            group.feature_tags_flat.extend_from_slice(pending_tags);
            group.feature_tag_sizes.push(pending_tags.len() as u32);
            group.feature_ids.push(pending_id);
        }
        (idx, group.current_batch_index)
    }
}

/// Which source geometry a point is being emitted from, selecting the matching
/// opt-in flag on a [`PointEmitter`].
#[derive(Clone, Copy, PartialEq, Eq)]
enum PointSource {
    /// Native point/multipoint geometry.
    Points,
    /// Derived from line-strings.
    Lines,
    /// Derived from polygons.
    Polygons,
}

impl PointSource {
    fn enabled(self, emitter: &PointEmitter) -> bool {
        match self {
            PointSource::Points => emitter.from_points,
            PointSource::Lines => emitter.from_lines,
            PointSource::Polygons => emitter.from_polygons,
        }
    }

    /// Whether `emitter` takes one anchor per vertex of this source.
    fn per_vertex(self, emitter: &PointEmitter) -> bool {
        self.enabled(emitter)
            && match self {
                PointSource::Points => true,
                PointSource::Lines => emitter.line_anchors() == LineAnchors::Vertices,
                PointSource::Polygons => emitter.polygon_anchors() == PolygonAnchors::Vertices,
            }
    }

    /// Whether `emitter` resamples this source's paths along their length.
    fn along_line(self, emitter: &PointEmitter) -> bool {
        self != PointSource::Points && self.enabled(emitter) && emitter.placement.is_along_line()
    }
}

/// Projection modes a layer's geometry can be expressed in. Indexes the
/// processor's per-mode vertex buffers and consumer tables, so layers sharing a
/// mode also share the projected vertices instead of re-projecting per layer.
const GEOGRAPHIC: usize = 0;
const FLAT: usize = 1;
const PROJECTIONS: usize = 2;

/// Projection mode index for a config (`flat` drapes on the tile center).
fn projection_of(config: &LayerParseConfig) -> usize {
    if config.flat { FLAT } else { GEOGRAPHIC }
}

/// The text of feature `tags`' value for `key`, matched against a scatter
/// model's `values`: strings as they are, numbers in their shortest
/// decimal form (`3`, `2.5`), booleans as `true`/`false`.
fn tag_text(tags: &[u32], keys: &[String], values: &[tile::Value], key: &str) -> Option<String> {
    let value = tags
        .as_chunks::<2>()
        .0
        .iter()
        .find(|[k, _]| keys.get(*k as usize).is_some_and(|k| k == key))
        .and_then(|[_, v]| values.get(*v as usize))?;
    if let Some(s) = &value.string_value {
        return Some(s.clone());
    }
    value
        .double_value
        .map(number_text)
        // Format an f32 as f32: widening first gives `0.10000000149011612`.
        .or(value.float_value.map(|f| {
            if f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{}", f as i64)
            } else {
                format!("{f}")
            }
        }))
        .or(value.int_value.map(|i| i.to_string()))
        .or(value.uint_value.map(|u| u.to_string()))
        .or(value.sint_value.map(|i| i.to_string()))
        .or(value.bool_value.map(|b| b.to_string()))
}

/// The text of the value at `path` in feature `tags`, as [`tag_text`] gives
/// it. The first key names a tag; each further key reads into the JSON object
/// that the value so far holds as a string, since vector tiles store nested
/// objects as JSON text. `None` when a key is missing, a value on the way is
/// not a JSON object, or the value at the end is not a string, number or
/// boolean.
fn path_text(
    tags: &[u32],
    keys: &[String],
    values: &[tile::Value],
    path: &[String],
) -> Option<String> {
    let (first, rest) = path.split_first()?;
    let text = tag_text(tags, keys, values, first)?;
    if rest.is_empty() {
        return Some(text);
    }
    value_text(&value_at(&serde_json::Value::String(text), rest)?)
}

/// A scatter instance's heading, carried as an anchor's bearing, and the scale band it
/// is drawn over: up to `fade_out_mpp` ground meters per pixel, always when
/// `None`.
fn instance_line(bearing: f32, fade_out_mpp: Option<f32>) -> AlongLine {
    AlongLine {
        bearing,
        scale_band: fade_out_mpp.map_or(ALWAYS_SHOWN, |mpp| [0.0, mpp]),
        path: None,
    }
}

/// Nominal CSS pixels across a vector tile. MVT geometry arrives in `extent`
/// units, so `extent / TILE_SIZE_PX` turns a pixel spacing into tile units —
/// the ratio MapLibre calls `tilePixelRatio` when resolving `symbol-spacing`.
const TILE_SIZE_PX: f64 = 512.0;

/// Zoom levels past the tile's own for which along-line anchors are generated.
///
/// Spacing is resolved on screen, per anchor, so a tile needs anchors dense
/// enough for the closest it is drawn: up to a zoom or so past its own in a
/// flat view, further in a pitched one, and at any depth once overscaled past
/// the source's `maxZoom`. The gap on screen stays under twice `spacing` while
/// the tile is drawn no more than `FINER_LEVELS + 1` zooms past its own;
/// beyond that anchors sit further apart than `spacing` asks. Each level
/// doubles the anchor count.
const FINER_LEVELS: i32 = 2;

/// How far `(x, y)` lies outside the tile's square `[0, extent]²`, in extent
/// units along the axis it is farthest out; negative inside the square.
fn overshoot((x, y): (f64, f64), extent: f64) -> f64 {
    (-x).max(-y).max(x - extent).max(y - extent)
}

/// Whether a line end lying `overshoot` past the tile's square is an end of the
/// line itself rather than a point where the tiler's clip cut it. A vector tile
/// does not say which. This assumes a tiler clips all lines of a layer on one
/// rectangle, their buffer past the square, so the farthest any line
/// coordinate of the layer lies out, `clip_overshoot`, is that buffer once the
/// clip cut a line, and a cut lies on the rectangle. Points and polygons are
/// left out: a tiler may give them a larger buffer (Planetiler sets one per
/// feature). Where a tiler gives lines of one layer different buffers, the cut
/// points of the lines with the smaller one are capped; the bake hides those
/// caps wherever it clips the source to its tile. An end inside the rectangle
/// is the line's own, also in the buffer or on the tile's edge. An end of the
/// line lying exactly on the rectangle is taken as a cut. So is, in a layer
/// whose lines the clip cut nowhere, an end lying as far out as the farthest
/// line coordinate. MVT coordinates are integers, so "on" is exact.
fn is_own_line_end(overshoot: f64, clip_overshoot: f64) -> bool {
    overshoot < clip_overshoot
}

/// Vertex buffers for a single projection mode, shared by every layer using it.
#[derive(Default)]
struct RingBufs {
    /// Pre-projected coordinates for the current linestring/ring.
    projected: Vec<FloatType>,
    /// Polygon outer ring.
    outer_ring: Vec<FloatType>,
    /// Polygon hole rings, built during `linestring_end`.
    holes: Vec<Hierarchy>,
}

/// A [`GeomProcessor`] that walks MVT geometry commands and aggregates vertices
/// into per-(layer, kind) plain buffers, projecting coordinates via
/// [`PosConverter`].
struct MvtFeatureProcessor<'a> {
    layers: Vec<LayerAccum<'a>>,
    converter: &'a PosConverter,
    /// The tile, for the world-anchored scatter pattern.
    xyz: TileXYZ,
    rtc_center: Vec3,

    /// Vertex buffers per projection mode ([`GEOGRAPHIC`] / [`FLAT`]).
    rings: [RingBufs; PROJECTIONS],

    /// Tags of the feature currently being processed (committed lazily per kind).
    pending_tags: Option<Vec<u32>>,
    /// The current feature's top-level MVT id, committed with its tags.
    pending_id: Option<u64>,
    /// The sublayer's tag keys and values, which `pending_tags` index.
    keys: &'a [String],
    values: &'a [tile::Value],
    /// Whether we are inside a point/multipoint geometry.
    in_point: bool,
    /// Whether `linestring_end` should push to rings (polygon) vs a polyline.
    in_polygon: bool,
    /// Raw (unprojected) vertices of the current linestring/ring, collected
    /// only when a point emitter derives from line/polygon geometry. Points
    /// always project geographically, so the flat-projected buffer cannot be
    /// reused for them.
    raw_ring: Vec<(f64, f64)>,
    /// Raw rings of the current polygon (outer first), kept until the polygon
    /// ends when an emitter labels it once at its pole of inaccessibility.
    polygon_rings: Vec<Vec<(f64, f64)>>,
    /// The farthest any line coordinate of the MVT layer walked so far lies
    /// outside the tile's square ([`overshoot`]), at least zero: the clip
    /// rectangle of the layer's lines once the walk ends ([`is_own_line_end`]).
    clip_overshoot: f64,
    /// [`overshoot`] of the current linestring's first and last vertices.
    line_end_overshoots: [f64; 2],
    /// Whether the current linestring has had its first vertex.
    line_started: bool,

    // --- Dispatch tables, derived from the configs once per MVT sublayer. ---
    /// Every layer's point emitters as `(layer index, emitter)` pairs.
    emitters: Vec<(usize, PointEmitter)>,
    /// Layer indices consuming line geometry as polylines, per projection mode.
    line_consumers: [Vec<usize>; PROJECTIONS],
    /// Layer indices consuming polygon geometry as fills, per projection mode.
    polygon_consumers: [Vec<usize>; PROJECTIONS],
    /// Layer indices deriving boundary polylines from polygon rings.
    ring_polyline_consumers: Vec<usize>,
    /// Whether any layer needs the projection mode at that index filled.
    projection_used: [bool; PROJECTIONS],
    /// Whether any point emitter derives from native point geometry.
    derive_points_from_points: bool,
    /// Whether any point emitter derives from line-string vertices.
    derive_points_from_lines: bool,
    /// Whether any of those emitters wants one anchor *per vertex*. When every
    /// line emitter places along the line instead, the per-vertex walk is
    /// skipped entirely rather than projecting each vertex for nobody.
    derive_points_per_vertex_from_lines: bool,
    /// Whether any of those emitters places anchors along the line.
    derive_points_along_lines: bool,
    /// Whether any of those emitters labels each line once, at its start.
    derive_line_start_points: bool,
    /// Whether any point emitter derives from polygons.
    derive_points_from_polygons: bool,
    /// Whether any of those emitters wants one anchor per ring vertex.
    derive_points_per_vertex_from_polygons: bool,
    /// Whether any of those emitters places anchors along the rings.
    derive_points_along_rings: bool,
    /// Whether any of those emitters labels each polygon once.
    derive_polygon_label_points: bool,
    /// Whether any of those emitters scatters instances over polygons.
    derive_polygon_scatter: bool,
    /// Whether any of those emitters places instances along lines.
    derive_line_scatter: bool,
    /// Whether any layer derives boundary polylines from polygons, which
    /// requires splitting rings at tile-clip edges (the raw ring is collected
    /// alongside `projected` for the split).
    derive_boundary_runs: bool,
    /// Memo of `height -> world position` for the coordinate being emitted, so
    /// emitters sharing a height (the common case across layers) pay for the
    /// geographic-to-cartesian conversion once.
    height_cache: Vec<(f32, Vec3)>,
}

impl<'a> MvtFeatureProcessor<'a> {
    fn new(
        converter: &'a PosConverter,
        xyz: TileXYZ,
        configs: &[&'a LayerParseConfig],
        rtc_center: Vec3,
        (keys, values): (&'a [String], &'a [tile::Value]),
    ) -> Self {
        let mut emitters = Vec::new();
        let mut line_consumers: [Vec<usize>; PROJECTIONS] = Default::default();
        let mut polygon_consumers: [Vec<usize>; PROJECTIONS] = Default::default();
        let mut ring_polyline_consumers = Vec::new();
        let mut projection_used = [false; PROJECTIONS];
        let mut derive_points_from_points = false;
        let mut derive_points_from_lines = false;
        let mut derive_points_per_vertex_from_lines = false;
        let mut derive_points_along_lines = false;
        let mut derive_line_start_points = false;
        let mut derive_points_from_polygons = false;
        let mut derive_points_per_vertex_from_polygons = false;
        let mut derive_points_along_rings = false;
        let mut derive_polygon_label_points = false;
        let mut derive_polygon_scatter = false;
        let mut derive_line_scatter = false;
        let mut derive_boundary_runs = false;

        for (index, config) in configs.iter().enumerate() {
            let projection = projection_of(config);
            for emitter in &config.point_emitters {
                emitters.push((index, *emitter));
                derive_points_from_points |= emitter.from_points;
                derive_points_from_lines |= emitter.from_lines;
                derive_points_per_vertex_from_lines |= PointSource::Lines.per_vertex(emitter);
                derive_points_along_lines |= PointSource::Lines.along_line(emitter);
                derive_line_start_points |=
                    emitter.from_lines && emitter.line_anchors() == LineAnchors::Start;
                derive_points_from_polygons |= emitter.from_polygons;
                derive_points_per_vertex_from_polygons |= PointSource::Polygons.per_vertex(emitter);
                derive_points_along_rings |= PointSource::Polygons.along_line(emitter);
                derive_polygon_label_points |= emitter.from_polygons
                    && emitter.polygon_anchors() == PolygonAnchors::LabelPoint;
                derive_polygon_scatter |=
                    emitter.from_polygons && emitter.polygon_anchors() == PolygonAnchors::Scatter;
                derive_line_scatter |= emitter.from_lines
                    && emitter.line_anchors() == LineAnchors::Scatter
                    && config.line_rows.is_some();
            }
            if config.polyline {
                line_consumers[projection].push(index);
                projection_used[projection] = true;
            }
            if config.polygon {
                polygon_consumers[projection].push(index);
                projection_used[projection] = true;
            }
            if config.polyline_from_polygons {
                ring_polyline_consumers.push(index);
                projection_used[projection] = true;
                derive_boundary_runs = true;
            }
        }

        Self {
            layers: configs
                .iter()
                .map(|config| LayerAccum {
                    config,
                    groups: Vec::new(),
                    model_value: None,
                })
                .collect(),
            converter,
            xyz,
            rtc_center,
            rings: Default::default(),
            pending_tags: None,
            pending_id: None,
            keys,
            values,
            in_point: false,
            in_polygon: false,
            raw_ring: Vec::new(),
            polygon_rings: Vec::new(),
            clip_overshoot: 0.0,
            line_end_overshoots: [0.0; 2],
            line_started: false,
            emitters,
            line_consumers,
            polygon_consumers,
            ring_polyline_consumers,
            projection_used,
            derive_points_from_points,
            derive_points_from_lines,
            derive_points_per_vertex_from_lines,
            derive_points_along_lines,
            derive_line_start_points,
            derive_points_from_polygons,
            derive_points_per_vertex_from_polygons,
            derive_points_along_rings,
            derive_polygon_label_points,
            derive_polygon_scatter,
            derive_line_scatter,
            derive_boundary_runs,
            height_cache: Vec::new(),
        }
    }

    fn begin_feature(&mut self, tags: Vec<u32>, id: Option<u64>) {
        self.pending_id = id;
        for layer in &mut self.layers {
            for group in &mut layer.groups {
                group.committed = false;
            }
            let property = layer
                .config
                .model_rule
                .as_ref()
                .and_then(|r| r.property.as_deref());
            layer.model_value = property.and_then(|p| path_text(&tags, self.keys, self.values, p));
        }
        self.pending_tags = Some(tags);
    }

    /// The heading layer `index` sends for an instance of heading `bearing`
    /// and random number `seed` of the current feature, its model in whole
    /// turns; `None` when no model of the layer is placed in the feature.
    fn instance_heading(&self, index: usize, bearing: f32, seed: u64) -> Option<f32> {
        let layer = &self.layers[index];
        match &layer.config.model_rule {
            None => Some(bearing),
            Some(rule) => rule
                .pick(layer.model_value.as_deref(), seed)
                .map(|model| heading_with_model(bearing, model)),
        }
    }

    /// Commit the current feature into layer `index`'s group for `kind`.
    /// Borrows the pending tags and the target layer disjointly (distinct
    /// fields) so the tags are appended without an intermediate clone.
    fn commit(&mut self, index: usize, kind: LayerParseKind) -> (usize, u32) {
        let Self {
            layers,
            pending_tags,
            pending_id,
            ..
        } = self;
        layers[index].commit_group(kind, pending_tags.as_deref().unwrap_or(&[]), *pending_id)
    }

    /// Push one already-projected point into layer `index`'s group for `kind`.
    fn push_point(
        &mut self,
        index: usize,
        kind: LayerParseKind,
        coords: Vec3,
        world_pos: Vec3,
        line: Option<AlongLine>,
    ) {
        let rtc = [
            (world_pos.x - self.rtc_center.x) as f32,
            (world_pos.y - self.rtc_center.y) as f32,
            (world_pos.z - self.rtc_center.z) as f32,
        ];
        let (group_index, batch_index) = self.commit(index, kind);
        if let GeomBuf::Points {
            coords: c,
            batch_indices,
            encoded_coords,
            bearings,
            scale_bands,
            path_samples,
            path_meta,
        } = &mut self.layers[index].groups[group_index].geom
        {
            push_anchor_line_data(
                c.len(),
                bearings,
                scale_bands,
                path_samples,
                path_meta,
                line,
            );
            c.push(coords);
            batch_indices.push(batch_index);
            encoded_coords.extend_from_slice(&rtc);
        }
    }

    /// Whether any point emitter derives points from `source`, resolved from
    /// the flags computed once per MVT sublayer.
    fn derives_points(&self, source: PointSource) -> bool {
        match source {
            PointSource::Points => self.derive_points_from_points,
            PointSource::Lines => self.derive_points_from_lines,
            PointSource::Polygons => self.derive_points_from_polygons,
        }
    }

    /// Project a single tile coordinate and emit it for every emitter (of every
    /// layer) that opted into `source`. The projection and the per-height world
    /// position are computed once and reused, so a second layer costs one push
    /// per emitter rather than a second projection.
    fn emit_points(&mut self, x: f64, y: f64, source: PointSource) {
        // Bail before projecting: a layer whose point material opts out of this
        // source (`geometryTypes` without the matching type) must not pay a
        // projection per coordinate.
        if !self.derives_points(source) {
            return;
        }
        let (px, py) = self.converter.project_point(x, y);
        let coords = Vec3::new(px, py, 0.0 as FloatType);
        let extent = self.converter.extent();
        // heatmap: a vertex in the tile's buffer belongs
        // to the neighbouring tile, which adds its kernel.
        let inside_tile = (0.0..extent).contains(&x) && (0.0..extent).contains(&y);
        self.height_cache.clear();
        for i in 0..self.emitters.len() {
            let (index, emitter) = self.emitters[i];
            // Along-line emitters resample whole paths and polygon labels need
            // the whole polygon, so both are driven separately
            // (`emit_line_placed_points`, `emit_polygon_label_points`).
            if !source.per_vertex(&emitter) {
                continue;
            }
            if emitter.kind == LayerParseKind::Heatmap && !inside_tile {
                continue;
            }
            // A scatter point belongs to the one drawn tile holding it.
            if let Some(scatter) = emitter.scatter {
                let xyz = (self.xyz.z as u32, self.xyz.x as u32, self.xyz.y as u32);
                let [x0, y0, x1, y1] = scatter.drawn_rect(xyz, self.converter.extent());
                if x < x0 || x >= x1 || y < y0 || y >= y1 {
                    continue;
                }
            }
            let world_pos = match self.height_cache.iter().find(|(h, _)| *h == emitter.height) {
                Some(&(_, world_pos)) => world_pos,
                None => {
                    let world_pos = CRS::Geographic.to_vec3(WGS84_64, coords, emitter.height);
                    self.height_cache.push((emitter.height, world_pos));
                    world_pos
                }
            };
            let line = if let Some(scatter) = emitter.scatter {
                let bearing = scatter.heading_at(coords.x, coords.y);
                match self.instance_heading(index, bearing, u64::from(bearing.to_bits())) {
                    Some(heading) => Some(instance_line(heading, None)),
                    None => continue,
                }
            } else {
                None
            };
            self.push_point(index, emitter.kind, coords, world_pos, line);
        }
    }

    /// Emit derived points for the raw vertices collected for the current
    /// linestring/ring, honoring each emitter's `from_lines`/`from_polygons`.
    /// Polygon rings skip the closing duplicate vertex when present, except
    /// for heatmap emitters, which count it as MapLibre does.
    fn emit_derived_ring_points(&mut self, is_polygon_ring: bool) {
        let source = if is_polygon_ring {
            PointSource::Polygons
        } else {
            PointSource::Lines
        };
        if !self.derives_points(source) || self.raw_ring.is_empty() {
            return;
        }
        let ring = std::mem::take(&mut self.raw_ring);
        let count = if is_polygon_ring {
            open_ring_len(&ring, |p| *p)
        } else {
            ring.len()
        };
        let per_vertex = if is_polygon_ring {
            self.derive_points_per_vertex_from_polygons
        } else {
            self.derive_points_per_vertex_from_lines
        };
        if per_vertex {
            for &(x, y) in &ring[..count] {
                self.emit_points(x, y, source);
            }
            // standard: maplibre-gl-js heatmap_bucket.ts (circle_bucket.ts
            // `addFeature`) over vector-tile-js `loadGeometry`, which closes
            // each ring by repeating its first point: a heatmap adds a second
            // kernel there, which a marker would only draw over itself.
            if is_polygon_ring && count > 0 {
                self.emit_label_point(ring[0], |e| {
                    e.kind == LayerParseKind::Heatmap && source.per_vertex(e)
                });
            }
        }
        // Along-line placement needs the vertices as a connected path, which is
        // exactly what `raw_ring` still holds here. A polygon ring is walked
        // around and back to its start, skipping the edges tile clipping cut,
        // which would otherwise run labels along the tile's outline.
        if !is_polygon_ring {
            if self.derive_line_scatter {
                self.emit_line_scatter(&ring[..count]);
            }
            if self.derive_points_along_lines {
                self.emit_line_placed_points(&ring[..count], source);
            }
            if self.derive_line_start_points {
                self.emit_label_point(ring[0], |e| {
                    e.from_lines && e.line_anchors() == LineAnchors::Start
                });
            }
        } else if self.derive_points_along_rings {
            let extent = self.converter.extent();
            for run in tile_ring_boundary_runs(ring[..count].iter().copied(), extent) {
                let path: Vec<(f64, f64)> = run.iter().map(|&i| ring[i]).collect();
                self.emit_line_placed_points(&path, source);
            }
        }
        if is_polygon_ring && (self.derive_polygon_label_points || self.derive_polygon_scatter) {
            self.polygon_rings.push(ring[..count].to_vec());
        }
        // Hand the buffer (and its capacity) back for the next ring.
        self.raw_ring = ring;
        self.raw_ring.clear();
    }

    /// Emit one anchor for the polygon just closed, at its pole of
    /// inaccessibility, for every emitter that labels polygons once.
    ///
    /// The search stops within a pixel at this tile's own zoom, as MapLibre's
    /// does. Each tile holds only its clipped piece of a polygon and labels
    /// that piece; a label landing in the tile's buffer belongs to the
    /// neighbour's piece and is dropped, as along-line anchors are.
    fn emit_polygon_label_points(&mut self) {
        let rings = std::mem::take(&mut self.polygon_rings);
        let extent = self.converter.extent();
        if let Some(point) = pole_of_inaccessibility(&rings, extent / TILE_SIZE_PX) {
            self.emit_label_point(point, |e| {
                e.from_polygons && e.polygon_anchors() == PolygonAnchors::LabelPoint
            });
        }
        // Hand the buffer (and its capacity) back; `polygon_begin` clears it.
        self.polygon_rings = rings;
    }

    /// Scatter instances over the polygon just closed, for every emitter that
    /// does (`PolygonAnchors::Scatter`). Instances in the tile's buffer belong to
    /// the neighbouring tile, which scatters its own piece of the polygon.
    fn emit_polygon_scatter(&mut self) {
        let rings = std::mem::take(&mut self.polygon_rings);
        let extent = self.converter.extent();
        let mut bounds = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for &(x, y) in rings.iter().flatten() {
            bounds = [
                bounds[0].min(x),
                bounds[1].min(y),
                bounds[2].max(x),
                bounds[3].max(y),
            ];
        }
        let xyz = (self.xyz.z as u32, self.xyz.x as u32, self.xyz.y as u32);
        for i in 0..self.emitters.len() {
            let (index, emitter) = self.emitters[i];
            let Some(scatter) = emitter.scatter.filter(|_| {
                emitter.from_polygons && emitter.polygon_anchors() == PolygonAnchors::Scatter
            }) else {
                continue;
            };
            // A feature no model is placed in (its property matches none)
            // has no instances: skip scattering it.
            let layer = &self.layers[index];
            if let Some(rule) = &layer.config.model_rule
                && !rule.grows_any(layer.model_value.as_deref())
            {
                continue;
            }
            let mut instances = Vec::new();
            scatter.instances_in(
                xyz,
                extent,
                bounds,
                |x, y| inside_rings(&rings, x, y),
                |instance| instances.push(instance),
            );
            for instance in instances {
                let Some(heading) = self.instance_heading(index, instance.bearing, instance.seed)
                else {
                    continue;
                };
                let (px, py) = self.converter.project_point(instance.x, instance.y);
                let coords = Vec3::new(px, py, 0.0 as FloatType);
                let world_pos = CRS::Geographic.to_vec3(WGS84_64, coords, emitter.height);
                self.push_point(
                    index,
                    emitter.kind,
                    coords,
                    world_pos,
                    Some(instance_line(heading, Some(instance.fade_out_mpp))),
                );
            }
        }
        // Hand the rings back: a later pass (label points) reads them too, and
        // `polygon_begin` clears them for the next polygon.
        self.polygon_rings = rings;
    }

    /// Place instances in rows along the line string `verts`, for every
    /// scatter emitter with [`LayerParseConfig::line_rows`]. Instances in the
    /// tile's buffer belong to the neighbouring tile.
    fn emit_line_scatter(&mut self, verts: &[(f64, f64)]) {
        let extent = self.converter.extent();
        let xyz = (self.xyz.z as u32, self.xyz.x as u32, self.xyz.y as u32);
        for i in 0..self.emitters.len() {
            let (index, emitter) = self.emitters[i];
            let layer = &self.layers[index];
            let (Some(scatter), Some(rows)) = (emitter.scatter, &layer.config.line_rows) else {
                continue;
            };
            if !emitter.from_lines
                || layer
                    .config
                    .model_rule
                    .as_ref()
                    .is_some_and(|rule| !rule.grows_any(layer.model_value.as_deref()))
            {
                continue;
            }
            let mut instances = Vec::new();
            scatter.instances_along(xyz, extent, rows, verts, |instance| {
                instances.push(instance)
            });
            for instance in instances {
                let Some(heading) = self.instance_heading(index, instance.bearing, instance.seed)
                else {
                    continue;
                };
                let (px, py) = self.converter.project_point(instance.x, instance.y);
                let coords = Vec3::new(px, py, 0.0 as FloatType);
                let world_pos = CRS::Geographic.to_vec3(WGS84_64, coords, emitter.height);
                self.push_point(
                    index,
                    emitter.kind,
                    coords,
                    world_pos,
                    Some(instance_line(heading, Some(instance.fade_out_mpp))),
                );
            }
        }
    }

    /// Emit one anchor at `(x, y)` (tile units) for every emitter `wants`
    /// picks: a feature's single label, at a polygon's label point or a line's
    /// start. Dropped when it lands in the tile's buffer, as MapLibre drops a
    /// symbol outside its tile: there it belongs to the neighbouring tile's
    /// piece of the feature, or is where tile clipping cut the line rather than
    /// where the line starts.
    fn emit_label_point(&mut self, (x, y): (f64, f64), wants: impl Fn(&PointEmitter) -> bool) {
        let extent = self.converter.extent();
        if !(0.0..extent).contains(&x) || !(0.0..extent).contains(&y) {
            return;
        }
        let (px, py) = self.converter.project_point(x, y);
        let coords = Vec3::new(px, py, 0.0 as FloatType);
        for i in 0..self.emitters.len() {
            let (index, emitter) = self.emitters[i];
            if !wants(&emitter) {
                continue;
            }
            let world_pos = CRS::Geographic.to_vec3(WGS84_64, coords, emitter.height);
            self.push_point(index, emitter.kind, coords, world_pos, None);
        }
    }

    /// Emit anchors spaced along a path for every emitter whose placement
    /// resamples `source`'s paths.
    ///
    /// The cumulative arc length is built once and shared across emitters;
    /// emitters differing only in `spacing_px` then cost one walk each.
    fn emit_line_placed_points(&mut self, verts: &[(f64, f64)], source: PointSource) {
        let Some(path) = LinePath::new(verts) else {
            return; // Degenerate: fewer than two vertices, or all coincide.
        };

        let extent = self.converter.extent();
        let tile_px_ratio = extent / TILE_SIZE_PX;

        for i in 0..self.emitters.len() {
            let (index, emitter) = self.emitters[i];
            if !source.along_line(&emitter) {
                continue;
            }
            let spacing_px = emitter.spacing_px as f64;
            let finest = spacing_px * tile_px_ratio / 2f64.powi(FINER_LEVELS);
            // Only text bends its glyphs along the line; a sprite is one quad
            // at the anchor and needs nothing but the tangent bearing.
            let wants_path = emitter.kind == LayerParseKind::Text;

            for anchor in path.anchors(emitter.placement, finest, wants_path) {
                let (pos, tangent) = path.sample(anchor.s);
                // An anchor in the tile's buffer belongs to the neighbouring
                // tile, which labels its own piece of the line. MapLibre drops
                // these the same way (`addSymbolAtAnchor`).
                if !(0.0..extent).contains(&pos.0) || !(0.0..extent).contains(&pos.1) {
                    continue;
                }
                let (px, py) = self.converter.project_point(pos.0, pos.1);
                let coords = Vec3::new(px, py, 0.0 as FloatType);
                let world_pos = CRS::Geographic.to_vec3(WGS84_64, coords, emitter.height);

                // Mercator's scale distortion is latitude-dependent, so the
                // conversion uses this anchor's own latitude rather than the
                // tile's — a tile spans several degrees at low zoom.
                let meters_per_unit = self.converter.ground_meters_per_unit(coords.y);
                let line = AlongLine {
                    bearing: tangent_to_bearing(tangent),
                    scale_band: anchor.scale_band(meters_per_unit, spacing_px),
                    path: wants_path
                        .then(|| path.anchor_path(anchor.s, anchor.path_spacing, meters_per_unit)),
                };
                self.push_point(index, emitter.kind, coords, world_pos, Some(line));
            }
        }
    }

    /// Push one polyline into layer `index`'s polyline group. `end_overshoots`
    /// is `None` for a polygon boundary, whose repeated first vertex is a seam
    /// to join rather than two ends to cap, and how far an open line's ends lie
    /// outside the tile's square otherwise.
    fn push_polyline(&mut self, index: usize, points: Vec<f64>, end_overshoots: Option<[f64; 2]>) {
        if points.is_empty() {
            return;
        }
        let (group_index, batch_index) = self.commit(index, LayerParseKind::Polyline);
        if let GeomBuf::Polylines {
            points: p,
            points_sizes,
            batch_indices,
            end_overshoots: ends,
        } = &mut self.layers[index].groups[group_index].geom
        {
            points_sizes.push(points.len() as u32);
            p.extend(points);
            batch_indices.push(batch_index);
            ends.push(end_overshoots);
        }
    }

    /// Emit the current linestring as a polyline for every layer consuming line
    /// geometry. Each projection buffer moves into its last consumer, so a
    /// single layer per projection stays copy-free.
    fn accumulate_polyline(&mut self) {
        for projection in 0..PROJECTIONS {
            let count = self.line_consumers[projection].len();
            for i in 0..count {
                let index = self.line_consumers[projection][i];
                let points = if i + 1 == count {
                    std::mem::take(&mut self.rings[projection].projected)
                } else {
                    self.rings[projection].projected.clone()
                };
                self.push_polyline(index, points, Some(self.line_end_overshoots));
            }
        }
    }

    /// Classify the current ring's tile-clip edges into the vertex runs that
    /// survive. Non-draped boundaries render as real geometry, so edges
    /// introduced by tile clipping must not be drawn: they would trace the tile
    /// outline through polygon interiors. The runs depend only on the raw ring,
    /// so they are computed once per ring and shared by every geographic
    /// consumer.
    fn ring_boundary_runs(&self) -> Vec<Vec<usize>> {
        if !self.derive_boundary_runs || self.rings[GEOGRAPHIC].projected.is_empty() {
            return Vec::new();
        }
        debug_assert_eq!(
            self.raw_ring.len() * 3,
            self.rings[GEOGRAPHIC].projected.len()
        );
        // Strip a closing duplicate so run indices address unique vertices.
        let n = open_ring_len(&self.raw_ring, |p| *p);
        tile_ring_boundary_runs(self.raw_ring[..n].iter().copied(), self.converter.extent())
    }

    /// The current ring's vertex runs for draped consumers, without the edges
    /// the tiler's clip cut (see [`draped_ring_boundary_runs`]). A bake then
    /// draws an opaque layer's sources unclipped where they overlap.
    fn draped_ring_runs(&self) -> Vec<Vec<usize>> {
        if !self.derive_boundary_runs || self.rings[FLAT].projected.is_empty() {
            return Vec::new();
        }
        debug_assert_eq!(self.raw_ring.len() * 3, self.rings[FLAT].projected.len());
        let n = open_ring_len(&self.raw_ring, |p| *p);
        let extent = self.converter.extent();
        draped_ring_boundary_runs(self.raw_ring[..n].iter().copied(), extent)
    }

    /// Accumulate the current projected ring's boundary polylines for layer
    /// `index` (polygon-boundary derivation): `runs` from
    /// [`Self::ring_boundary_runs`] for a non-draped (geographic) layer,
    /// `draped_runs` from [`Self::draped_ring_runs`] for a draped one. A run
    /// that is the whole ring closes it (MVT rings close via `ClosePath`
    /// without repeating the first vertex); a run the clip cut has no own end
    /// to cap. The ring is copied, never moved: the polygon fill still
    /// consumes it afterwards.
    fn accumulate_ring_polyline(
        &mut self,
        index: usize,
        runs: &[Vec<usize>],
        draped_runs: &[Vec<usize>],
    ) {
        let projection = projection_of(self.layers[index].config);
        if self.rings[projection].projected.is_empty() {
            return;
        }
        let draped = projection != GEOGRAPHIC;
        for run in if draped { draped_runs } else { runs } {
            let mut points = Vec::with_capacity(run.len() * 3);
            for &i in run {
                points.extend_from_slice(&self.rings[projection].projected[i * 3..i * 3 + 3]);
            }
            let cut = draped && run.first() != run.last();
            self.push_polyline(index, points, cut.then_some([f64::INFINITY; 2]));
        }
    }

    /// Push one polygon (outer ring plus holes) into layer `index`'s polygon group.
    fn push_polygon(&mut self, index: usize, outer: Vec<FloatType>, holes: Vec<Hierarchy>) {
        let winding_order = if self.layers[index].config.flat {
            WindingOrder::CounterClockwise
        } else {
            WindingOrder::Clockwise
        };
        let (group_index, batch_index) = self.commit(index, LayerParseKind::Polygon);
        if let GeomBuf::Polygons {
            outer_rings,
            outer_ring_sizes,
            holes: hole_buf,
            holes_total_sizes,
            holes_sizes,
            holes_boundaries,
            expected_winding_orders,
            batch_indices,
        } = &mut self.layers[index].groups[group_index].geom
        {
            outer_ring_sizes.push(outer.len() as u32);
            outer_rings.extend(outer);
            expected_winding_orders.push(winding_order as u8);

            let mut total_hole_size: u32 = 0;
            let hole_count = holes.len() as u32;
            for hole in &holes {
                let hole_size = hole.outer_ring.len() as u32;
                hole_buf.extend_from_slice(&hole.outer_ring);
                holes_sizes.push(hole_size);
                expected_winding_orders.push(hole.expected_winding_order as u8);
                total_hole_size += hole_size;
            }
            holes_total_sizes.push(total_hole_size);
            holes_boundaries.push(hole_count);
            batch_indices.push(batch_index);
        }
    }

    /// Emit the current polygon for every layer consuming polygon geometry.
    /// Each projection's rings move into that projection's last consumer.
    fn accumulate_polygon(&mut self) {
        for projection in 0..PROJECTIONS {
            let count = self.polygon_consumers[projection].len();
            if !self.rings[projection].outer_ring.is_empty() {
                for i in 0..count {
                    let index = self.polygon_consumers[projection][i];
                    let (outer, holes) = if i + 1 == count {
                        (
                            std::mem::take(&mut self.rings[projection].outer_ring),
                            std::mem::take(&mut self.rings[projection].holes),
                        )
                    } else {
                        (
                            self.rings[projection].outer_ring.clone(),
                            self.rings[projection].holes.clone(),
                        )
                    };
                    self.push_polygon(index, outer, holes);
                }
            }
            self.rings[projection].outer_ring.clear();
            self.rings[projection].holes.clear();
        }
    }
}

impl GeomProcessor for MvtFeatureProcessor<'_> {
    fn multi_dim(&self) -> bool {
        true
    }

    fn coordinate(
        &mut self,
        x: f64,
        y: f64,
        _z: Option<f64>,
        _m: Option<f64>,
        _t: Option<f64>,
        _tm: Option<u64>,
        _idx: usize,
    ) -> geozero::error::Result<()> {
        if self.in_point {
            self.emit_points(x, y, PointSource::Points);
        } else {
            if !self.in_polygon {
                let overshoot = overshoot((x, y), self.converter.extent());
                self.clip_overshoot = self.clip_overshoot.max(overshoot);
                if !self.line_started {
                    self.line_end_overshoots[0] = overshoot;
                    self.line_started = true;
                }
                self.line_end_overshoots[1] = overshoot;
            }
            if self.projection_used[GEOGRAPHIC] {
                let (gx, gy) = self.converter.project_point(x, y);
                self.rings[GEOGRAPHIC]
                    .projected
                    .extend_from_slice(&[gx, gy, 0.0]);
            }
            if self.projection_used[FLAT] {
                let (cx, cy) = self.converter.project_point_on_center(x, y);
                self.rings[FLAT].projected.extend_from_slice(&[cx, cy, 0.0]);
            }
            // Keep the raw vertex around for point derivation (points always
            // project geographically regardless of `flat`) and for splitting
            // non-draped boundary polylines at tile-clip edges.
            if if self.in_polygon {
                self.derive_points_from_polygons || self.derive_boundary_runs
            } else {
                self.derive_points_from_lines
            } {
                self.raw_ring.push((x, y));
            }
        }
        Ok(())
    }

    fn point_begin(&mut self, _idx: usize) -> geozero::error::Result<()> {
        self.in_point = true;
        Ok(())
    }

    fn point_end(&mut self, _idx: usize) -> geozero::error::Result<()> {
        self.in_point = false;
        Ok(())
    }

    fn multipoint_begin(&mut self, _size: usize, _idx: usize) -> geozero::error::Result<()> {
        self.in_point = true;
        Ok(())
    }

    fn multipoint_end(&mut self, _idx: usize) -> geozero::error::Result<()> {
        self.in_point = false;
        Ok(())
    }

    fn linestring_begin(
        &mut self,
        _tagged: bool,
        size: usize,
        _idx: usize,
    ) -> geozero::error::Result<()> {
        for projection in 0..PROJECTIONS {
            self.rings[projection].projected.clear();
            if self.projection_used[projection] {
                self.rings[projection].projected.reserve(size * 3);
            }
        }
        self.raw_ring.clear();
        self.line_started = false;
        Ok(())
    }

    fn linestring_end(&mut self, _tagged: bool, _idx: usize) -> geozero::error::Result<()> {
        if self.in_polygon {
            // Derived representations read the ring before it moves into the
            // polygon buffers.
            let runs = self.ring_boundary_runs();
            let draped_runs = self.draped_ring_runs();
            for i in 0..self.ring_polyline_consumers.len() {
                let index = self.ring_polyline_consumers[i];
                self.accumulate_ring_polyline(index, &runs, &draped_runs);
            }
            self.emit_derived_ring_points(true);
            for projection in 0..PROJECTIONS {
                if !self.projection_used[projection] {
                    continue;
                }
                let ring = std::mem::take(&mut self.rings[projection].projected);
                if self.rings[projection].outer_ring.is_empty() {
                    self.rings[projection].outer_ring = ring;
                } else {
                    self.rings[projection].holes.push(Hierarchy {
                        outer_ring: ring,
                        holes: None,
                        expected_winding_order: if projection == FLAT {
                            WindingOrder::Clockwise
                        } else {
                            WindingOrder::CounterClockwise
                        },
                    });
                }
            }
        } else {
            self.emit_derived_ring_points(false);
            self.accumulate_polyline();
        }
        Ok(())
    }

    fn polygon_begin(
        &mut self,
        _tagged: bool,
        _size: usize,
        _idx: usize,
    ) -> geozero::error::Result<()> {
        self.in_polygon = true;
        for projection in 0..PROJECTIONS {
            self.rings[projection].outer_ring.clear();
            self.rings[projection].holes.clear();
        }
        self.polygon_rings.clear();
        Ok(())
    }

    fn polygon_end(&mut self, _tagged: bool, _idx: usize) -> geozero::error::Result<()> {
        if self.derive_polygon_scatter {
            self.emit_polygon_scatter();
        }
        if self.derive_polygon_label_points {
            self.emit_polygon_label_points();
        }
        self.accumulate_polygon();
        self.in_polygon = false;
        Ok(())
    }
}

// ============================================================================
// Entry points
// ============================================================================

/// Parse an MVT tile into plain per-(layer, kind) geometry groups.
///
/// `rtc_center` is the tile-relative center used to encode point positions; the
/// caller computes it from the tile extent (or `Vec3::ZERO` when unknown).
/// `configs` describes each matched target layer. Every config matching an MVT
/// sublayer is served from the same walk: the sublayer is decoded and projected
/// once and only feature emission fans out per layer, so pointing several layers
/// at one source costs geometry buffers, not a repeated parse.
pub fn parse_mvt_tile(
    mvt_bin: &[u8],
    xyz: TileXYZ,
    rtc_center: Vec3,
    configs: &[LayerParseConfig],
) -> Vec<ParsedLayerGroup> {
    if configs.is_empty() {
        return Vec::new();
    }
    let Ok(tile) = MvtTile::decode(mvt_bin) else {
        return Vec::new();
    };

    let mut result = Vec::new();
    for mvt_layer in tile.layers {
        parse_layer(mvt_layer, xyz, rtc_center, configs, &mut result);
    }
    result
}

/// Select the configs of every target layer that wants this MVT sublayer.
///
/// A layer id appearing twice keeps only its last config: the same layer cannot
/// render the same features twice, and the finalize side resolves a group's
/// appearances by last matching id.
fn matching_configs<'a>(
    configs: &'a [LayerParseConfig],
    sublayer: &str,
) -> Vec<&'a LayerParseConfig> {
    let mut matched: Vec<&LayerParseConfig> = Vec::new();
    for config in configs {
        if !config.matches_sublayer(sublayer) {
            continue;
        }
        match matched.iter().position(|c| c.layer_id == config.layer_id) {
            Some(existing) => matched[existing] = config,
            None => matched.push(config),
        }
    }
    matched
}

fn parse_layer(
    mut mvt_layer: tile::Layer,
    xyz: TileXYZ,
    rtc_center: Vec3,
    configs: &[LayerParseConfig],
    out: &mut Vec<ParsedLayerGroup>,
) {
    let matched = matching_configs(configs, &mvt_layer.name);
    if matched.is_empty() {
        return;
    }

    let extent = mvt_layer.extent.unwrap_or(4096);
    let converter = PosConverter::new(xyz, extent);

    let keys = Arc::new(std::mem::take(&mut mvt_layer.keys));
    let values = Arc::new(std::mem::take(&mut mvt_layer.values));

    let mut processor =
        MvtFeatureProcessor::new(&converter, xyz, &matched, rtc_center, (&keys, &values));
    for feature in &mut mvt_layer.features {
        let tags = std::mem::take(&mut feature.tags);
        let id = feature.id;
        processor.begin_feature(tags, id);
        let _ = process_geom(feature, &mut processor);
    }

    let clip_overshoot = processor.clip_overshoot;
    for layer in processor.layers {
        for group in layer.groups {
            let geometry = group.geom.into_parsed(clip_overshoot);
            if geometry.item_count() == 0 {
                continue;
            }
            out.push(ParsedLayerGroup {
                layer_id: layer.config.layer_id.clone(),
                kind: group.kind,
                feature_count: group.feature_count,
                feature_tags_flat: group.feature_tags_flat,
                feature_tag_sizes: group.feature_tag_sizes,
                // Drop the all-`None` vector so id-less tiles carry nothing extra.
                feature_ids: if group.feature_ids.iter().any(Option::is_some) {
                    group.feature_ids
                } else {
                    Vec::new()
                },
                keys: Arc::clone(&keys),
                values: Arc::clone(&values),
                geometry,
            });
        }
    }
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod test {
    use super::*;
    use crate::line_placement::{PATH_META_STRIDE, PATH_SAMPLES, PointPlacement};

    /// Encode a zigzag integer (MVT spec parameter encoding).
    fn zigzag(n: i32) -> u32 {
        ((n << 1) ^ (n >> 31)) as u32
    }

    /// Build an MVT command integer.
    fn command(id: u32, count: u32) -> u32 {
        (count << 3) | id
    }

    fn point_feature(x: i32, y: i32, tags: Vec<u32>) -> tile::Feature {
        tile::Feature {
            id: None,
            tags,
            r#type: Some(tile::GeomType::Point as i32),
            geometry: vec![command(1, 1), zigzag(x), zigzag(y)],
        }
    }

    fn multipoint_feature(points: &[(i32, i32)], tags: Vec<u32>) -> tile::Feature {
        let mut geometry = Vec::new();
        if !points.is_empty() {
            geometry.push(command(1, points.len() as u32));
            let mut prev = (0i32, 0i32);
            for &(x, y) in points {
                geometry.push(zigzag(x - prev.0));
                geometry.push(zigzag(y - prev.1));
                prev = (x, y);
            }
        }
        tile::Feature {
            id: None,
            tags,
            r#type: Some(tile::GeomType::Point as i32),
            geometry,
        }
    }

    fn linestring_feature(points: &[(i32, i32)], tags: Vec<u32>) -> tile::Feature {
        let mut geometry = Vec::new();
        if let Some(&(x0, y0)) = points.first() {
            geometry.push(command(1, 1));
            geometry.push(zigzag(x0));
            geometry.push(zigzag(y0));
            if points.len() > 1 {
                geometry.push(command(2, (points.len() - 1) as u32));
                let mut prev = (x0, y0);
                for &(x, y) in &points[1..] {
                    geometry.push(zigzag(x - prev.0));
                    geometry.push(zigzag(y - prev.1));
                    prev = (x, y);
                }
            }
        }
        tile::Feature {
            id: None,
            tags,
            r#type: Some(tile::GeomType::Linestring as i32),
            geometry,
        }
    }

    fn polygon_feature(ring: &[(i32, i32)], tags: Vec<u32>) -> tile::Feature {
        let mut geometry = Vec::new();
        if let Some(&(x0, y0)) = ring.first() {
            geometry.push(command(1, 1));
            geometry.push(zigzag(x0));
            geometry.push(zigzag(y0));
            if ring.len() > 1 {
                geometry.push(command(2, (ring.len() - 1) as u32));
                let mut prev = (x0, y0);
                for &(x, y) in &ring[1..] {
                    geometry.push(zigzag(x - prev.0));
                    geometry.push(zigzag(y - prev.1));
                    prev = (x, y);
                }
            }
            geometry.push(command(7, 1)); // ClosePath
        }
        tile::Feature {
            id: None,
            tags,
            r#type: Some(tile::GeomType::Polygon as i32),
            geometry,
        }
    }

    /// A polygon feature with an outer ring followed by hole rings.
    fn polygon_with_holes_feature(rings: &[&[(i32, i32)]], tags: Vec<u32>) -> tile::Feature {
        let mut geometry = Vec::new();
        // Every MoveTo/LineTo is relative to the cursor, which carries over
        // from the previous ring's last vertex.
        let mut cursor = (0, 0);
        for ring in rings {
            if let Some(&(x0, y0)) = ring.first() {
                geometry.push(command(1, 1));
                geometry.push(zigzag(x0 - cursor.0));
                geometry.push(zigzag(y0 - cursor.1));
                cursor = (x0, y0);
                if ring.len() > 1 {
                    geometry.push(command(2, (ring.len() - 1) as u32));
                    for &(x, y) in &ring[1..] {
                        geometry.push(zigzag(x - cursor.0));
                        geometry.push(zigzag(y - cursor.1));
                        cursor = (x, y);
                    }
                }
                geometry.push(command(7, 1));
            }
        }
        tile::Feature {
            id: None,
            tags,
            r#type: Some(tile::GeomType::Polygon as i32),
            geometry,
        }
    }

    fn make_layer(name: &str, features: Vec<tile::Feature>) -> tile::Layer {
        tile::Layer {
            version: 2,
            name: name.to_string(),
            features,
            keys: vec!["name".to_string(), "class".to_string()],
            values: vec![],
            extent: Some(4096),
        }
    }

    fn encode_tile(layers: Vec<tile::Layer>) -> Vec<u8> {
        use geozero::mvt::Tile;
        Message::encode_to_vec(&Tile { layers })
    }

    fn xyz() -> TileXYZ {
        TileXYZ { x: 0, y: 0, z: 0 }
    }

    fn point_emitter() -> super::super::config::PointEmitter {
        super::super::config::PointEmitter {
            kind: LayerParseKind::Point,
            height: 0.0,
            from_points: true,
            from_lines: false,
            from_polygons: false,
            placement: PointPlacement::Point,
            spacing_px: 250.0,
            scatter: None,
        }
    }

    fn point_config() -> LayerParseConfig {
        LayerParseConfig {
            layer_id: "layer".to_string(),
            flat: false,
            point_emitters: vec![point_emitter()],
            polyline: false,
            polyline_from_polygons: false,
            polygon: false,
            limit_layers: None,
            model_rule: None,
            line_rows: None,
        }
    }

    fn polyline_config() -> LayerParseConfig {
        LayerParseConfig {
            layer_id: "layer".to_string(),
            flat: false,
            point_emitters: vec![],
            polyline: true,
            polyline_from_polygons: false,
            polygon: false,
            limit_layers: None,
            model_rule: None,
            line_rows: None,
        }
    }

    fn polygon_config() -> LayerParseConfig {
        LayerParseConfig {
            layer_id: "layer".to_string(),
            flat: false,
            point_emitters: vec![],
            polyline: false,
            polyline_from_polygons: false,
            polygon: true,
            limit_layers: None,
            model_rule: None,
            line_rows: None,
        }
    }

    #[test]
    fn parses_points_with_per_feature_batch_indices() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                point_feature(10, 20, vec![0, 0]),
                point_feature(30, 40, vec![0, 1]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[point_config()]);
        assert_eq!(groups.len(), 1);
        let g = &groups[0];
        assert_eq!(g.kind, LayerParseKind::Point);
        assert_eq!(g.feature_count, 2);
        assert_eq!(g.feature_tags_flat, vec![0, 0, 0, 1]);
        assert_eq!(g.feature_tag_sizes, vec![2, 2]);
        match &g.geometry {
            ParsedGeometry::Points {
                coords,
                batch_indices,
                encoded_coords,
                ..
            } => {
                assert_eq!(coords.len(), 2);
                assert_eq!(batch_indices, &vec![0, 1]);
                assert_eq!(encoded_coords.len(), 6);
            }
            _ => panic!("expected points"),
        }
    }

    /// standard: maplibre-gl-js circle_bucket.ts `isOutsideTile` (inherited by
    /// the heatmap bucket), ref:
    /// https://github.com/maplibre/maplibre-gl-js/blob/main/src/data/bucket/circle_bucket.ts
    /// A heatmap keeps only the points in `[0, extent)`: one in the tile's
    /// buffer is the neighbouring tile's kernel, and adding it here too would
    /// count it twice. Point markers keep the buffer points.
    #[test]
    fn heatmap_drops_points_outside_the_tile_and_markers_keep_them() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                point_feature(10, 20, vec![0, 0]),
                point_feature(-10, 20, vec![0, 1]),
                point_feature(4096, 30, vec![0, 2]),
                point_feature(4095, 4095, vec![0, 3]),
            ],
        )]);
        let count = |kind| {
            let mut config = point_config();
            config.point_emitters[0].kind = kind;
            let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
            match &groups[0].geometry {
                ParsedGeometry::Points { coords, .. } => (coords.len(), groups[0].feature_count),
                _ => panic!("expected points"),
            }
        };
        assert_eq!(count(LayerParseKind::Point), (4, 4));
        assert_eq!(count(LayerParseKind::Heatmap), (2, 2));
    }

    #[test]
    fn keeps_the_top_level_feature_id_apart_from_tags() {
        let mut with_id = point_feature(10, 20, vec![0, 0]);
        with_id.id = Some(u64::MAX);
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![with_id, point_feature(30, 40, vec![0, 1])],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[point_config()]);
        assert_eq!(groups[0].feature_ids, vec![Some(u64::MAX), None]);
        assert_eq!(groups[0].feature_tags_flat, vec![0, 0, 0, 1]);
    }

    #[test]
    fn omits_feature_ids_when_no_feature_has_one() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![point_feature(10, 20, vec![0, 0])],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[point_config()]);
        assert!(groups[0].feature_ids.is_empty());
    }

    #[test]
    fn multipoint_shares_batch_index() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![multipoint_feature(&[(1, 1), (2, 2), (3, 3)], vec![0, 0])],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[point_config()]);
        let g = &groups[0];
        assert_eq!(g.feature_count, 1);
        match &g.geometry {
            ParsedGeometry::Points {
                coords,
                batch_indices,
                ..
            } => {
                assert_eq!(coords.len(), 3);
                assert_eq!(batch_indices, &vec![0, 0, 0]);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn parses_polylines() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                linestring_feature(&[(0, 0), (10, 10)], vec![0, 0]),
                linestring_feature(&[(20, 20), (30, 30), (40, 40)], vec![0, 1]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[polyline_config()]);
        let g = &groups[0];
        assert_eq!(g.kind, LayerParseKind::Polyline);
        match &g.geometry {
            ParsedGeometry::Polylines {
                points,
                points_sizes,
                batch_indices,
                ..
            } => {
                assert_eq!(points_sizes, &vec![6, 9]); // 2 pts * 3, 3 pts * 3
                assert_eq!(points.len(), 15);
                assert_eq!(batch_indices, &vec![0, 1]);
            }
            _ => panic!("expected polylines"),
        }
        // Native linestrings are open. With nothing outside the tile, the
        // start on its edge is a clip point.
        assert_eq!(
            polyline_flags(&groups),
            [open_line(false, true), open_line(true, true)]
        );
    }

    /// The flags of every polyline of the only group.
    fn polyline_flags(groups: &[ParsedLayerGroup]) -> Vec<PolylineFlags> {
        match &groups[0].geometry {
            ParsedGeometry::Polylines { line_flags, .. } => line_flags
                .iter()
                .map(|&byte| PolylineFlags::from_byte(byte))
                .collect(),
            _ => panic!("expected polylines"),
        }
    }

    fn open_line(start: bool, end: bool) -> PolylineFlags {
        PolylineFlags {
            ring: false,
            ends: Some((start, end)),
        }
    }

    fn flat_polyline_config() -> LayerParseConfig {
        LayerParseConfig {
            flat: true,
            ..polyline_config()
        }
    }

    /// A tiler clips a layer's lines on one rectangle, its buffer past the
    /// tile's square: an end on that rectangle is a clip point, and every
    /// other end is the line's own, also in the buffer or on the tile's edge.
    #[test]
    fn line_ends_off_the_clip_rectangle_are_the_lines_own() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                // Clipped 64 units west of the tile, at the buffer.
                linestring_feature(&[(-64, 100), (200, 100)], vec![]),
                // Ends in the buffer and on the tile's edges.
                linestring_feature(&[(-20, 300), (200, 300)], vec![]),
                linestring_feature(&[(0, 500), (4096, 500)], vec![]),
                // Clipped south of the tile, at the buffer.
                linestring_feature(&[(1000, 1000), (2000, 4160)], vec![]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[flat_polyline_config()]);
        assert_eq!(
            polyline_flags(&groups),
            [
                open_line(false, true),
                open_line(true, true),
                open_line(true, true),
                open_line(true, false),
            ]
        );
    }

    /// Without a buffer the clip rectangle is the tile's square, so an end on
    /// its edge is a clip point.
    #[test]
    fn without_a_buffer_an_end_on_the_tile_edge_is_a_clip_point() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                linestring_feature(&[(0, 100), (200, 100)], vec![]),
                linestring_feature(&[(1000, 2000), (1000, 4096)], vec![]),
                linestring_feature(&[(100, 200), (300, 400)], vec![]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[flat_polyline_config()]);
        assert_eq!(
            polyline_flags(&groups),
            [
                open_line(false, true),
                open_line(true, false),
                open_line(true, true),
            ]
        );
    }

    /// A tiler may give a layer's points and polygons a larger buffer than its
    /// lines (Planetiler sets one per feature), so only the lines mark the
    /// clip rectangle: a line cut at its buffer stays a clip point beside a
    /// point lying further out.
    #[test]
    fn points_and_polygons_further_out_leave_line_clip_points_uncapped() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                linestring_feature(&[(-64, 200), (200, 200)], vec![]),
                point_feature(-1024, 100, vec![]),
                polygon_feature(&[(-512, 300), (100, 300), (100, 400), (-512, 400)], vec![]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[flat_polyline_config()]);
        assert_eq!(polyline_flags(&groups), [open_line(false, true)]);
    }

    /// With no line cut, the farthest line coordinate out marks the rectangle,
    /// and an end lying there is taken as a cut, whatever lies further out
    /// among the layer's polygons.
    #[test]
    fn a_layer_with_no_line_cut_takes_an_end_at_its_farthest_line_coordinate_as_a_cut() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                linestring_feature(&[(-30, 100), (-30, 200)], vec![]),
                linestring_feature(&[(-10, 300), (200, 300)], vec![]),
                polygon_feature(&[(-64, 300), (100, 300), (100, 400), (-64, 400)], vec![]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[flat_polyline_config()]);
        assert_eq!(
            polyline_flags(&groups),
            [open_line(false, false), open_line(true, true)]
        );
    }

    /// A piece of a line left by [`clip_line`], with whether the clip cut it
    /// at its first and last points.
    struct ClippedLine {
        points: Vec<(i32, i32)>,
        cut: (bool, bool),
    }

    /// Clips `line` to the square `[lo, hi]²` as a tiler clips a tile's lines
    /// to its buffer: each run inside becomes a piece, and a point where a
    /// segment crosses the square's boundary lies on it, rounded to the
    /// integer grid.
    fn clip_line(line: &[(i32, i32)], lo: i32, hi: i32) -> Vec<ClippedLine> {
        let (lo, hi) = (f64::from(lo), f64::from(hi));
        let at = |(x0, y0): (i32, i32), (x1, y1): (i32, i32), t: f64| {
            let lerp = |a: i32, b: i32| (f64::from(a) + t * f64::from(b - a)).round() as i32;
            (lerp(x0, x1), lerp(y0, y1))
        };
        let mut pieces = Vec::new();
        let mut piece: Option<ClippedLine> = None;
        for segment in line.windows(2) {
            let (p0, p1) = (segment[0], segment[1]);
            // Liang-Barsky: the parameter range of the segment inside the square.
            let (mut t0, mut t1) = (0.0f64, 1.0f64);
            let dx = f64::from(p1.0 - p0.0);
            let dy = f64::from(p1.1 - p0.1);
            let mut inside = true;
            for (p, q) in [
                (-dx, f64::from(p0.0) - lo),
                (dx, hi - f64::from(p0.0)),
                (-dy, f64::from(p0.1) - lo),
                (dy, hi - f64::from(p0.1)),
            ] {
                if p == 0.0 {
                    inside &= q >= 0.0;
                } else if p < 0.0 {
                    t0 = t0.max(q / p);
                } else {
                    t1 = t1.min(q / p);
                }
            }
            if !inside || t0 > t1 {
                pieces.extend(piece.take());
                continue;
            }
            let current = piece.get_or_insert_with(|| ClippedLine {
                points: vec![if t0 > 0.0 { at(p0, p1, t0) } else { p0 }],
                cut: (t0 > 0.0, false),
            });
            current
                .points
                .push(if t1 < 1.0 { at(p0, p1, t1) } else { p1 });
            if t1 < 1.0 {
                current.cut.1 = true;
                pieces.extend(piece.take());
            }
        }
        pieces.extend(piece);
        pieces.retain(|piece| piece.points.len() >= 2);
        pieces
    }

    mod clip_rectangle_props {
        //! A draped line gets the whole cap of each of its own ends; only an
        //! end where the tiler's clip cut the line goes without one. In a
        //! vector tile an end is a cut when it lies on the clip rectangle of
        //! the tile layer's lines (the farthest any line coordinate of the
        //! layer lies outside the tile); every other end, also one in the
        //! buffer or on the tile's edge, is the line's own.
        //! Lines clipped by a test-side clipper at a random buffer, in layers
        //! where the clip cut a line and in layers where it cut none, beside a
        //! point or polygon lying further out than the lines' buffer. The
        //! clipper's own record of what it cut is the oracle.

        use proptest::prelude::*;
        use proptest::test_runner::RngSeed;

        use super::*;

        /// The seed of PR runs; a deep run sets `PROPTEST_RNG_SEED`.
        const PR_SEED: u64 = 7;
        const EXTENT: i32 = 4096;

        fn config() -> ProptestConfig {
            let mut config = ProptestConfig::default();
            if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
                config.rng_seed = RngSeed::Fixed(PR_SEED);
            }
            config
        }

        fn point() -> impl Strategy<Value = (i32, i32)> {
            (-1000..EXTENT + 1000, -1000..EXTENT + 1000)
        }

        fn overshoot_of((x, y): (i32, i32)) -> i32 {
            (-x).max(-y).max(x - EXTENT).max(y - EXTENT)
        }

        /// A point or a polygon further out than the lines' buffer.
        #[derive(Debug, Clone)]
        enum Other {
            Point { reach: i32, y: i32 },
            Polygon { reach: i32, y: i32 },
        }

        #[derive(Debug, Clone)]
        struct Case {
            buffer: i32,
            lines: Vec<Vec<(i32, i32)>>,
            other: Option<Other>,
        }

        /// With `cut`, the first line crosses the tile's west edge, so the
        /// clip cuts at least one end; without it every line is moved inside
        /// the buffer, so the clip cuts nothing. The second line ends in the
        /// buffer band west of the tile.
        fn case() -> impl Strategy<Value = Case> {
            (1..=256i32, any::<bool>()).prop_flat_map(|(buffer, cut)| {
                let other = prop_oneof![
                    Just(None),
                    (1..2000i32, 0..EXTENT).prop_map(|(reach, y)| Some(Other::Point { reach, y })),
                    (1..2000i32, 0..EXTENT - 100)
                        .prop_map(|(reach, y)| Some(Other::Polygon { reach, y })),
                ];
                (
                    0..EXTENT,
                    (0..EXTENT, 0..buffer, 0..EXTENT),
                    prop::collection::vec(prop::collection::vec(point(), 2..6), 0..6),
                    other,
                )
                    .prop_map(
                        move |(crossing_y, (from_y, reach, to_y), random, other)| {
                            let mut lines = vec![vec![(EXTENT / 2, from_y), (-reach, to_y)]];
                            if cut {
                                lines.push(vec![(-3000, crossing_y), (EXTENT / 2, crossing_y)]);
                                lines.extend(random);
                            } else {
                                let inside = |v: i32| v.clamp(-buffer, EXTENT + buffer);
                                lines.extend(random.into_iter().map(|line| {
                                    line.into_iter()
                                        .map(|(x, y)| (inside(x), inside(y)))
                                        .collect()
                                }));
                            }
                            Case {
                                buffer,
                                lines,
                                other,
                            }
                        },
                    )
            })
        }

        proptest! {
            #![proptest_config(config())]

            #[test]
            fn clip_points_are_never_own_ends(case in case()) {
                let Case { buffer, lines, other } = case;
                let pieces: Vec<ClippedLine> = lines
                    .iter()
                    .flat_map(|line| clip_line(line, -buffer, EXTENT + buffer))
                    .collect();
                let mut features: Vec<tile::Feature> = pieces
                    .iter()
                    .map(|piece| linestring_feature(&piece.points, vec![]))
                    .collect();
                match other {
                    Some(Other::Point { reach, y }) => {
                        features.push(point_feature(-buffer - reach, y, vec![]));
                    }
                    Some(Other::Polygon { reach, y }) => {
                        let x = -buffer - reach;
                        features.push(polygon_feature(
                            &[(x, y), (100, y), (100, y + 100), (x, y + 100)],
                            vec![],
                        ));
                    }
                    None => {}
                }
                let bin = encode_tile(vec![make_layer("l", features)]);
                let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[flat_polyline_config()]);
                let flags = polyline_flags(&groups);
                prop_assert_eq!(flags.len(), pieces.len());

                // The documented limitation: an own end where the lines' clip
                // rectangle lies reads as a cut. That is the buffer when the
                // clip cut a line, and the farthest line coordinate out when
                // it cut none.
                let any_cut = pieces.iter().any(|piece| piece.cut.0 || piece.cut.1);
                let rectangle = if any_cut {
                    buffer
                } else {
                    pieces
                        .iter()
                        .flat_map(|piece| piece.points.iter().copied())
                        .map(overshoot_of)
                        .max()
                        .unwrap_or(0)
                        .max(0)
                };
                for (piece, flags) in pieces.iter().zip(&flags) {
                    let (own_start, own_end) = flags.ends.unwrap();
                    let ends = [
                        (piece.cut.0, piece.points[0], own_start),
                        (piece.cut.1, *piece.points.last().unwrap(), own_end),
                    ];
                    for (cut, end, own) in ends {
                        if cut {
                            prop_assert!(!own, "the clip cut {:?}, read as an own end", end);
                        } else if overshoot_of(end) != rectangle {
                            prop_assert!(own, "{:?} is the line's own end, read as a cut", end);
                        } else {
                            prop_assert!(!own, "{:?} lies on the clip rectangle", end);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn parses_single_ring_polygon() {
        // Clockwise ring (MVT convention for outer rings).
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![0, 0],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[polygon_config()]);
        let g = &groups[0];
        assert_eq!(g.kind, LayerParseKind::Polygon);
        assert_eq!(g.feature_count, 1);
        match &g.geometry {
            ParsedGeometry::Polygons {
                outer_ring_sizes,
                holes_boundaries,
                expected_winding_orders,
                batch_indices,
                ..
            } => {
                assert_eq!(outer_ring_sizes.len(), 1);
                assert_eq!(holes_boundaries, &vec![0]);
                assert_eq!(batch_indices, &vec![0]);
                assert_eq!(
                    expected_winding_orders,
                    &vec![WindingOrder::Clockwise as u8]
                );
            }
            _ => panic!("expected polygons"),
        }
    }

    #[test]
    fn multipolygon_shares_batch_index() {
        // Two exterior rings in a single feature (a multipolygon) accumulate as
        // two outer rings that share the feature's batch index.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_with_holes_feature(
                &[
                    &[(0, 0), (100, 0), (100, 100), (0, 100)],
                    &[(200, 200), (300, 200), (300, 300), (200, 300)],
                ],
                vec![0, 0],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[polygon_config()]);
        let g = &groups[0];
        assert_eq!(g.feature_count, 1);
        match &g.geometry {
            ParsedGeometry::Polygons {
                outer_ring_sizes,
                batch_indices,
                ..
            } => {
                assert_eq!(outer_ring_sizes.len(), 2);
                assert_eq!(batch_indices, &vec![0, 0]);
            }
            _ => panic!("expected polygons"),
        }
    }

    #[test]
    fn limit_layers_selects_sublayer() {
        let bin = encode_tile(vec![
            make_layer("roads", vec![point_feature(1, 1, vec![])]),
            make_layer("buildings", vec![point_feature(2, 2, vec![])]),
        ]);
        let mut config = point_config();
        config.limit_layers = Some(vec!["buildings".to_string()]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        // Only the "buildings" sublayer matches.
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].geometry.item_count(), 1);
    }

    #[test]
    fn empty_configs_returns_nothing() {
        let bin = encode_tile(vec![make_layer("l", vec![point_feature(1, 1, vec![])])]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[]);
        assert!(groups.is_empty());
    }

    #[test]
    fn polyline_from_polygons_derives_closed_boundary_ring() {
        let mut config = polyline_config();
        config.polyline_from_polygons = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(10, 10), (100, 10), (100, 100), (10, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        let g = &groups[0];
        assert_eq!(g.kind, LayerParseKind::Polyline);
        assert_eq!(g.feature_count, 1);
        match &g.geometry {
            ParsedGeometry::Polylines {
                points,
                points_sizes,
                batch_indices,
                line_flags,
                ..
            } => {
                // 4 ring vertices + closing vertex, 3 components each.
                assert_eq!(points_sizes, &vec![15]);
                assert_eq!(batch_indices, &vec![0]);
                // The derived boundary is closed: first vertex repeats at the end.
                assert_eq!(points[..3], points[points.len() - 3..]);
                // Marked a ring, so that repeat is a seam to join rather than
                // two coincident end caps.
                assert_eq!(line_flags, &vec![1]);
            }
            _ => panic!("expected polylines"),
        }
    }

    #[test]
    fn polyline_from_polygons_drops_border_coincident_clip_edges() {
        let mut config = polyline_config();
        config.polyline_from_polygons = true;
        // A buffer-less tileset clamps clipped vertices exactly onto the tile
        // border: the two edges lying on x = 0 and y = 0 are clip artifacts
        // and must not be stroked, leaving one open run over the real edges.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        match &groups[0].geometry {
            ParsedGeometry::Polylines { points_sizes, .. } => {
                // One open run of 3 vertices: (100,0) -> (100,100) -> (0,100).
                assert_eq!(points_sizes, &vec![9]);
            }
            _ => panic!("expected polylines"),
        }
    }

    /// Stacking two non-draped boundary layers on one source (the outline
    /// recipe) classifies the ring's clip edges once and hands both layers the
    /// same runs.
    #[test]
    fn stacked_boundary_layers_get_identical_clip_edge_runs() {
        let mut first = polyline_config();
        first.layer_id = "first".to_string();
        first.polyline = false;
        first.polyline_from_polygons = true;
        let mut second = first.clone();
        second.layer_id = "second".to_string();

        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[first, second]);

        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].layer_id, "first");
        assert_eq!(groups[1].layer_id, "second");
        match (&groups[0].geometry, &groups[1].geometry) {
            (
                ParsedGeometry::Polylines {
                    points: a,
                    points_sizes: a_sizes,
                    ..
                },
                ParsedGeometry::Polylines {
                    points: b,
                    points_sizes: b_sizes,
                    ..
                },
            ) => {
                // Same single open run both layers see when parsed alone.
                assert_eq!(a_sizes, &vec![9]);
                assert_eq!(a_sizes, b_sizes);
                assert_eq!(a, b);
            }
            _ => panic!("expected polylines"),
        }
    }

    #[test]
    fn polyline_from_polygons_emits_ring_per_hole() {
        let mut config = polyline_config();
        config.polyline = false;
        config.polyline_from_polygons = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_with_holes_feature(
                &[
                    &[(0, 0), (100, 0), (100, 100), (0, 100)],
                    &[(20, 20), (20, 80), (80, 80), (80, 20)],
                ],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        let g = &groups[0];
        assert_eq!(g.kind, LayerParseKind::Polyline);
        match &g.geometry {
            ParsedGeometry::Polylines {
                points_sizes,
                batch_indices,
                ..
            } => {
                // Outer ring + hole ring share the feature's batch index.
                assert_eq!(points_sizes.len(), 2);
                assert_eq!(batch_indices, &vec![0, 0]);
            }
            _ => panic!("expected polylines"),
        }
    }

    #[test]
    fn non_draped_boundary_drops_tile_clip_edges() {
        // Two vertices sit in the tile's clip buffer (x = -64); the edge
        // between them is a clip artifact and must not render as geometry.
        let mut config = polyline_config();
        config.polyline = false;
        config.polyline_from_polygons = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(-64, 10), (100, 10), (100, 100), (-64, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        match &groups[0].geometry {
            ParsedGeometry::Polylines {
                points,
                points_sizes,
                ..
            } => {
                // One open run over the four real vertices instead of a
                // closed five-vertex ring.
                assert_eq!(points_sizes, &vec![12]);
                assert_ne!(points[..3], points[points.len() - 3..]);
            }
            _ => panic!("expected polylines"),
        }
    }

    #[test]
    fn draped_boundary_drops_the_clip_edges_and_keeps_buffer_edges() {
        // A bake draws an opaque draped layer's sources unclipped where they
        // overlap, so a clip edge would show inside the neighbouring tile:
        // the boundary drops it and becomes one open run, cut at both ends.
        // The slanted real edge in the buffer stays, as its stroke may reach
        // into the tile.
        let mut config = polyline_config();
        config.flat = true;
        config.polyline = false;
        config.polyline_from_polygons = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(-30, 10), (100, 10), (100, 100), (-64, 100), (-64, 20)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config.clone()]);
        assert_eq!(groups.len(), 1);
        match &groups[0].geometry {
            ParsedGeometry::Polylines {
                points,
                points_sizes,
                line_flags,
                ..
            } => {
                // (-64, 20) → (-30, 10) → (100, 10) → (100, 100) → (-64, 100).
                assert_eq!(points_sizes, &vec![15]);
                assert_ne!(points[..3], points[points.len() - 3..]);
                let cut = PolylineFlags {
                    ring: false,
                    ends: Some((false, false)),
                };
                assert_eq!(line_flags, &vec![cut.to_byte()]);
            }
            _ => panic!("expected polylines"),
        }

        // A building in the buffer whose east wall lies on the tile's west
        // side keeps the wall: it is the polygon's, and the tile west of this
        // one, which draws the rest of the building, cuts it there. Only the
        // west wall, past the side, goes.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(-9, 611), (0, 612), (0, 636), (-9, 636)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config.clone()]);
        match &groups[0].geometry {
            ParsedGeometry::Polylines {
                points_sizes,
                line_flags,
                ..
            } => {
                // (-9, 611) → (0, 612) → (0, 636) → (-9, 636).
                assert_eq!(points_sizes, &vec![12]);
                let cut = PolylineFlags {
                    ring: false,
                    ends: Some((false, false)),
                };
                assert_eq!(line_flags, &vec![cut.to_byte()]);
            }
            _ => panic!("expected polylines"),
        }

        // A ring inside the tile stays one closed ring.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(10, 10), (100, 10), (100, 100), (10, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        match &groups[0].geometry {
            ParsedGeometry::Polylines {
                points,
                points_sizes,
                line_flags,
                ..
            } => {
                assert_eq!(points_sizes, &vec![15]);
                assert_eq!(points[..3], points[points.len() - 3..]);
                assert_eq!(line_flags, &vec![PolylineFlags::RING.to_byte()]);
            }
            _ => panic!("expected polylines"),
        }
    }

    #[test]
    fn polygon_config_without_derivation_ignores_polygon_boundaries() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[polyline_config()]);
        assert!(groups.is_empty());
    }

    #[test]
    fn point_emitter_from_polygons_derives_ring_vertices() {
        let mut config = point_config();
        config.point_emitters[0].from_polygons = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        let g = &groups[0];
        assert_eq!(g.kind, LayerParseKind::Point);
        match &g.geometry {
            ParsedGeometry::Points { coords, .. } => {
                // 4 distinct ring vertices; the closing duplicate is skipped.
                assert_eq!(coords.len(), 4);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn heatmap_emitter_from_polygons_adds_a_second_kernel_at_the_ring_start() {
        // standard: maplibre-gl-js circle_bucket.ts `addFeature` over
        // vector-tile-js `loadGeometry`, which repeats a ring's first point.
        let mut config = point_config();
        config.point_emitters[0].kind = LayerParseKind::Heatmap;
        config.point_emitters[0].from_polygons = true;
        let ring = [(0, 0), (100, 0), (100, 100), (0, 100)];
        let bin = encode_tile(vec![make_layer("l", vec![polygon_feature(&ring, vec![])])]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].kind, LayerParseKind::Heatmap);
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => {
                assert_eq!(coords.len(), 5);
                assert_eq!(coords[4], coords[0]);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn trees_emitter_scatters_inside_polygons_with_a_heading_each() {
        let mut config = point_config();
        let emitter = &mut config.point_emitters[0];
        emitter.kind = LayerParseKind::Scatter;
        emitter.from_polygons = true;
        emitter.scatter = Some(crate::scatter::ScatterPattern {
            density: 300.0,
            max_per_tile: 4096,
            target: None,
            heading: None,
        });
        // The western half of a z14 tile in Paris.
        let tile = TileXYZ {
            x: 8296,
            y: 5636,
            z: 14,
        };
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (2048, 0), (2048, 4096), (0, 4096)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, tile, Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].kind, LayerParseKind::Scatter);
        let ParsedGeometry::Points {
            coords, bearings, ..
        } = &groups[0].geometry
        else {
            panic!("expected points");
        };
        assert!(coords.len() > 100, "{} trees", coords.len());
        assert_eq!(bearings.len(), coords.len());
        let converter = PosConverter::new(tile, 4096);
        let (mid_lng, _) = converter.project_point(2048.0, 0.0);
        let (west_lng, _) = converter.project_point(0.0, 0.0);
        for c in coords {
            assert!(c.x >= west_lng && c.x < mid_lng, "tree at {} outside", c.x);
        }
    }

    #[test]
    fn scatter_and_label_on_one_polygon_both_emit() {
        // The scatter pass runs first and must leave the rings for the label.
        let mut config = polygon_anchor_config(LayerParseKind::Text, PointPlacement::Point);
        let mut scatter = point_emitter();
        scatter.kind = LayerParseKind::Scatter;
        scatter.from_points = false;
        scatter.from_polygons = true;
        scatter.scatter = Some(crate::scatter::ScatterPattern {
            density: 300.0,
            max_per_tile: 4096,
            target: None,
            heading: None,
        });
        config.point_emitters.push(scatter);
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(1000, 1000), (2000, 1000), (2000, 2000), (1000, 2000)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        let count = |kind| {
            groups
                .iter()
                .filter(|g| g.kind == kind)
                .map(|g| match &g.geometry {
                    ParsedGeometry::Points { coords, .. } => coords.len(),
                    _ => panic!("expected points"),
                })
                .sum::<usize>()
        };
        assert_eq!(count(LayerParseKind::Text), 1);
        assert!(count(LayerParseKind::Scatter) > 0);
    }

    #[test]
    fn float_tags_match_as_their_shortest_f32_text() {
        let keys = vec!["h".to_string()];
        let text = |f: f32| {
            let values = vec![tile::Value {
                float_value: Some(f),
                ..Default::default()
            }];
            tag_text(&[0, 0], &keys, &values, "h")
        };
        assert_eq!(text(0.1).as_deref(), Some("0.1"));
        assert_eq!(text(2.5).as_deref(), Some("2.5"));
        assert_eq!(text(3.0).as_deref(), Some("3"));
    }

    // A path reads into nested objects, which vector tiles store as JSON
    // text: in the tag's string, and in strings nested again.
    #[test]
    fn a_path_reads_into_the_json_text_of_a_tag() {
        let keys = vec!["attrs".to_string(), "class".to_string()];
        let text_of = |attrs: &str, path: &[&str]| {
            let values = vec![
                tile::Value {
                    string_value: Some(attrs.to_string()),
                    ..Default::default()
                },
                tile::Value {
                    int_value: Some(3),
                    ..Default::default()
                },
            ];
            let path: Vec<String> = path.iter().map(|k| k.to_string()).collect();
            path_text(&[0, 0, 1, 1], &keys, &values, &path)
        };
        let attrs = r#"{"species":"oak","age":3.0,"old":true,"tree":{"leaf":"needle"},"inner":"{\"kind\":\"pine\"}"}"#;
        assert_eq!(text_of(attrs, &["class"]).as_deref(), Some("3"));
        assert_eq!(text_of(attrs, &["attrs"]).as_deref(), Some(attrs));
        assert_eq!(
            text_of(attrs, &["attrs", "species"]).as_deref(),
            Some("oak")
        );
        assert_eq!(text_of(attrs, &["attrs", "age"]).as_deref(), Some("3"));
        assert_eq!(text_of(attrs, &["attrs", "old"]).as_deref(), Some("true"));
        assert_eq!(
            text_of(attrs, &["attrs", "tree", "leaf"]).as_deref(),
            Some("needle")
        );
        assert_eq!(
            text_of(attrs, &["attrs", "inner", "kind"]).as_deref(),
            Some("pine")
        );
        // A missing key, an object at the end, a key into a number, or text
        // that is not JSON match nothing.
        assert_eq!(text_of(attrs, &["attrs", "missing"]), None);
        assert_eq!(text_of(attrs, &["attrs", "tree"]), None);
        assert_eq!(text_of(attrs, &["class", "x"]), None);
        assert_eq!(text_of("oak", &["attrs", "species"]), None);
        assert_eq!(text_of(attrs, &[]), None);
    }

    #[test]
    fn scatter_places_rows_along_lines_facing_the_line() {
        let mut config = point_config();
        let emitter = &mut config.point_emitters[0];
        emitter.kind = LayerParseKind::Scatter;
        emitter.from_points = false;
        emitter.from_lines = true;
        emitter.scatter = Some(crate::scatter::ScatterPattern {
            density: 300.0,
            max_per_tile: 4096,
            target: None,
            heading: Some(0.0),
        });
        config.line_rows = Some(crate::scatter::LineRows {
            spacing: 10.0,
            offsets: vec![-5.0, 5.0],
        });
        // A z16 tile in Paris, about 400 m across, crossed west to east,
        // the line running on into the buffer at both ends.
        let tile = TileXYZ {
            x: 33186,
            y: 22546,
            z: 16,
        };
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(-200, 2048), (4296, 2048)], vec![])],
        )]);
        let groups = parse_mvt_tile(&bin, tile, Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        let ParsedGeometry::Points {
            coords, bearings, ..
        } = &groups[0].geometry
        else {
            panic!("expected points");
        };
        // About 40 a row, two rows.
        assert!((70..=90).contains(&coords.len()), "{}", coords.len());
        let converter = PosConverter::new(tile, 4096);
        let (west, north) = converter.project_point(0.0, 0.0);
        let (east, _) = converter.project_point(4096.0, 0.0);
        let (_, on_line) = converter.project_point(0.0, 2048.0);
        let mut rows = [0, 0];
        for (c, &bearing) in coords.iter().zip(bearings) {
            assert!(c.x >= west && c.x < east, "instance in the buffer");
            // The line runs east: the right row (south) faces east, the
            // left row (north) west.
            let left = c.y > on_line;
            assert!(c.y < north);
            let facing = if left { 270.0 } else { 90.0 };
            assert!((bearing - facing).abs() < 0.02, "{bearing}");
            rows[usize::from(left)] += 1;
        }
        assert_eq!(rows[0], rows[1]);
    }

    #[test]
    fn point_emitter_from_lines_derives_line_vertices() {
        let mut config = point_config();
        config.point_emitters[0].from_lines = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (50, 50), (100, 0)], vec![])],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => {
                assert_eq!(coords.len(), 3);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn point_placed_labels_mark_a_line_once_at_its_start_inside_the_tile() {
        // As MapLibre places a symbol at a point on a line: once, at the first
        // vertex, and not at all when that vertex is in the tile's buffer,
        // where clipping cut the line rather than where it starts.
        let mut config = point_config();
        config.point_emitters[0].kind = LayerParseKind::Billboard;
        config.point_emitters[0].from_points = false;
        config.point_emitters[0].from_lines = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                linestring_feature(&[(10, 10), (50, 50), (100, 0)], vec![]),
                linestring_feature(&[(-20, 100), (50, 100), (90, 120)], vec![]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 1);
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => assert_eq!(coords.len(), 1),
            _ => panic!("expected points"),
        }
    }

    /// A config whose single emitter places anchors along lines, with
    /// `spacing_px` scaled so the finest level repeats every `finest_tile` tile
    /// units at the test tile's extent (4096 over a nominal 512px tile, i.e. 8
    /// tile units per pixel).
    fn line_placed_config(placement: PointPlacement, finest_tile: f64) -> LayerParseConfig {
        let mut config = point_config();
        config.point_emitters[0].from_points = false;
        config.point_emitters[0].from_lines = true;
        config.point_emitters[0].placement = placement;
        config.point_emitters[0].spacing_px = (finest_tile * 2f64.powi(FINER_LEVELS) / 8.0) as f32;
        config
    }

    #[test]
    fn line_placement_nests_anchors_around_the_midpoint() {
        // 1000 tile units along the equator, finest level every 100: positions
        // at 100..900, each shown up to the coarsest level it belongs to.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 2048), (1000, 2048)], vec![])],
        )]);
        let groups = parse_mvt_tile(
            &bin,
            xyz(),
            Vec3::ZERO,
            &[line_placed_config(PointPlacement::Line, 100.0)],
        );
        assert_eq!(groups.len(), 1);
        match &groups[0].geometry {
            ParsedGeometry::Points {
                coords,
                scale_bands,
                ..
            } => {
                assert_eq!(coords.len(), 9);
                let max: Vec<f32> = (0..9).map(|a| scale_bands[a * 2 + 1]).collect();
                assert!((0..9).all(|a| scale_bands[a * 2] == 0.0));
                // The finest level is `FINER_LEVELS` zooms past the tile's
                // own, in ground metres per pixel at the equator.
                let finest = (40_075_016.685_578_49 / 512.0 / 2f64.powi(FINER_LEVELS)) as f32;
                for a in [1, 3, 5, 7] {
                    assert!((max[a] - finest).abs() < finest * 1e-4, "{max:?}");
                }
                for a in [0, 2, 6, 8] {
                    assert!((max[a] - 2.0 * finest).abs() < finest * 1e-4, "{max:?}");
                }
                assert_eq!(max[4], f32::INFINITY);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn line_placement_drops_anchors_in_the_tile_buffer() {
        // The line starts 64 units into the left neighbour's side of the
        // buffer. Of the 21 positions every 50 units along its 1064, the first
        // lands at x = -32: the neighbouring tile's to draw, not this one's.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(-64, 100), (1000, 100)], vec![])],
        )]);
        let groups = parse_mvt_tile(
            &bin,
            xyz(),
            Vec3::ZERO,
            &[line_placed_config(PointPlacement::Line, 50.0)],
        );
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => {
                assert_eq!(coords.len(), 20);
                // Tile x 0 is longitude -180 at z0.
                assert!(coords.iter().all(|c| c.x > -180.0), "{coords:?}");
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn line_placement_falls_back_to_the_midpoint_for_short_lines() {
        // Shorter than one interval: a named road still deserves its one label
        // rather than none at all.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (50, 0)], vec![])],
        )]);
        let groups = parse_mvt_tile(
            &bin,
            xyz(),
            Vec3::ZERO,
            &[line_placed_config(PointPlacement::Line, 1000.0)],
        );
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => assert_eq!(coords.len(), 1),
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn line_center_placement_emits_one_anchor_however_long_the_line() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (4000, 0)], vec![])],
        )]);
        let groups = parse_mvt_tile(
            &bin,
            xyz(),
            Vec3::ZERO,
            &[line_placed_config(PointPlacement::LineCenter, 100.0)],
        );
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => assert_eq!(coords.len(), 1),
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn line_placement_bearings_follow_the_line() {
        // An L: east along the first leg, then south down the second. Tile y
        // grows downward, so +y is south and the bearings are 90° and 180°.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(
                &[(0, 0), (1000, 0), (1000, 600)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(
            &bin,
            xyz(),
            Vec3::ZERO,
            &[line_placed_config(PointPlacement::Line, 400.0)],
        );
        match &groups[0].geometry {
            ParsedGeometry::Points {
                coords, bearings, ..
            } => {
                // Anchors at arc length 400, 800, 1200 of 1600.
                assert_eq!(coords.len(), 3);
                assert_eq!(bearings.len(), 3);
                assert!((bearings[0] - 90.0).abs() < 1e-3, "{:?}", bearings);
                assert!((bearings[1] - 90.0).abs() < 1e-3, "{:?}", bearings);
                assert!((bearings[2] - 180.0).abs() < 1e-3, "{:?}", bearings);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn point_placement_emits_no_bearings() {
        let mut config = point_config();
        config.point_emitters[0].from_lines = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (50, 50), (100, 0)], vec![])],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        match &groups[0].geometry {
            ParsedGeometry::Points {
                coords, bearings, ..
            } => {
                assert_eq!(coords.len(), 3);
                assert!(bearings.is_empty());
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn line_placement_samples_a_path_for_text_only() {
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (2000, 0)], vec![])],
        )]);

        // A text emitter bends its glyphs along the line, so it gets a path.
        let mut text = line_placed_config(PointPlacement::Line, 500.0);
        text.point_emitters[0].kind = LayerParseKind::Text;
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[text]);
        match &groups[0].geometry {
            ParsedGeometry::Points {
                coords,
                path_samples,
                path_meta,
                ..
            } => {
                // Positions at 500/1000/1500; the midpoint belongs to three
                // levels, and gets an anchor with its own path for each.
                assert_eq!(coords.len(), 5);
                assert_eq!(path_meta.len(), 5 * PATH_META_STRIDE);
                assert_eq!(path_samples.len(), 5 * 2 * PATH_SAMPLES);
                // The line runs due east, so every sample sits on the east
                // axis with zero northing, and the eastings increase by one
                // step. Samples are relative to the anchor, so the middle pair
                // straddles zero.
                let first = &path_samples[..2 * PATH_SAMPLES];
                for k in 0..PATH_SAMPLES {
                    assert!(first[k * 2 + 1].abs() < 1e-3, "northing at {k}");
                }
                let step = path_meta[0];
                assert!(step > 0.0);
                for k in 1..PATH_SAMPLES {
                    let d = first[k * 2] - first[(k - 1) * 2];
                    assert!(
                        (d - step).abs() < step * 1e-3,
                        "spacing at {k}: {d} vs {step}"
                    );
                }
                // The distance to the nearer end runs 500/1000/1000/1000/500
                // — the outer two have half the room for a label.
                let extent: Vec<f32> = (0..5)
                    .map(|a| path_meta[a * PATH_META_STRIDE + 1])
                    .collect();
                assert!(extent[0] > 0.0);
                assert!((extent[0] - extent[4]).abs() < extent[0] * 1e-3);
                for a in 1..4 {
                    assert!((extent[a] - extent[0] * 2.0).abs() < extent[0] * 1e-3);
                }
                // Each midpoint anchor's path spans its own level: 1x, 2x, 4x.
                let steps: Vec<f32> = (1..4).map(|a| path_meta[a * PATH_META_STRIDE]).collect();
                assert!((steps[1] - steps[0] * 2.0).abs() < steps[0] * 1e-3);
                assert!((steps[2] - steps[0] * 4.0).abs() < steps[0] * 1e-3);
            }
            _ => panic!("expected points"),
        }

        // A sprite is one quad at the anchor: the tangent bearing is all it
        // needs, and a path would be pure waste.
        let sprite = line_placed_config(PointPlacement::Line, 500.0);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[sprite]);
        match &groups[0].geometry {
            ParsedGeometry::Points {
                bearings,
                path_samples,
                path_meta,
                ..
            } => {
                assert_eq!(bearings.len(), 3);
                assert!(path_samples.is_empty());
                assert!(path_meta.is_empty());
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn line_placement_extrapolates_a_path_past_the_line_ends() {
        // The line is far shorter than one path span, so most samples fall off
        // its ends. They must continue along the end tangent rather than pile
        // up on the endpoint, which would give the shader a zero-length segment
        // to normalize.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (40, 0)], vec![])],
        )]);
        let mut config = line_placed_config(PointPlacement::Line, 2000.0);
        config.point_emitters[0].kind = LayerParseKind::Text;
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        match &groups[0].geometry {
            ParsedGeometry::Points {
                path_samples,
                path_meta,
                ..
            } => {
                let step = path_meta[0];
                for k in 1..PATH_SAMPLES {
                    let d = path_samples[k * 2] - path_samples[(k - 1) * 2];
                    assert!(
                        (d - step).abs() < step * 1e-3,
                        "extrapolated spacing at {k}: {d} vs {step}"
                    );
                }
            }
            _ => panic!("expected points"),
        }
    }

    /// A config whose single `kind` emitter derives from polygons only.
    fn polygon_anchor_config(kind: LayerParseKind, placement: PointPlacement) -> LayerParseConfig {
        let mut config = line_placed_config(placement, 100.0);
        config.point_emitters[0].kind = kind;
        config.point_emitters[0].from_lines = false;
        config.point_emitters[0].from_polygons = true;
        config
    }

    /// Longitude of tile x `x` on the z0 test tile (extent 4096).
    fn lon_of(x: f64) -> f64 {
        x * 360.0 / 4096.0 - 180.0
    }

    #[test]
    fn labels_mark_each_polygon_once_at_its_pole() {
        // Two squares of one multipolygon feature: one anchor each, at its
        // center, with no along-line data.
        for kind in [LayerParseKind::Text, LayerParseKind::Billboard] {
            let bin = encode_tile(vec![make_layer(
                "l",
                vec![polygon_with_holes_feature(
                    &[
                        &[(1000, 1000), (2000, 1000), (2000, 2000), (1000, 2000)],
                        &[(3000, 1000), (3500, 1000), (3500, 1500), (3000, 1500)],
                    ],
                    vec![],
                )],
            )]);
            let config = polygon_anchor_config(kind, PointPlacement::Point);
            let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
            match &groups[0].geometry {
                ParsedGeometry::Points {
                    coords, bearings, ..
                } => {
                    assert_eq!(coords.len(), 2, "{kind:?}");
                    assert!(bearings.is_empty());
                    let unit = lon_of(1.0) - lon_of(0.0);
                    assert!((coords[0].x - lon_of(1500.0)).abs() < unit);
                    assert!((coords[1].x - lon_of(3250.0)).abs() < unit);
                }
                _ => panic!("expected points"),
            }
        }
    }

    #[test]
    fn polygon_label_avoids_holes() {
        // The hole fills all but a strip on the right, centred on x = 1900.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_with_holes_feature(
                &[
                    &[(1000, 1000), (2000, 1000), (2000, 2000), (1000, 2000)],
                    &[(1050, 1050), (1050, 1950), (1800, 1950), (1800, 1050)],
                ],
                vec![],
            )],
        )]);
        let config = polygon_anchor_config(LayerParseKind::Text, PointPlacement::Point);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        match &groups[0].geometry {
            ParsedGeometry::Points { coords, .. } => {
                assert_eq!(coords.len(), 1);
                let unit = lon_of(1.0) - lon_of(0.0);
                assert!((coords[0].x - lon_of(1900.0)).abs() < 20.0 * unit);
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn polygon_label_in_the_tile_buffer_is_dropped() {
        // The neighbouring tile holds the rest of this polygon and labels it.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(-400, 1000), (-100, 1000), (-100, 1300), (-400, 1300)],
                vec![],
            )],
        )]);
        let config = polygon_anchor_config(LayerParseKind::Text, PointPlacement::Point);
        assert!(parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]).is_empty());
    }

    #[test]
    fn line_placement_walks_polygon_rings_but_not_clip_edges() {
        // The left edge lies on the tile border, where clipping drew it: no
        // anchor may sit on it. The other three sides are real boundary.
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 1000), (1000, 1000), (1000, 2000), (0, 2000)],
                vec![],
            )],
        )]);
        let config = polygon_anchor_config(LayerParseKind::Text, PointPlacement::Line);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        match &groups[0].geometry {
            ParsedGeometry::Points {
                coords, bearings, ..
            } => {
                assert!(coords.len() > 4, "{} anchors", coords.len());
                assert_eq!(bearings.len(), coords.len());
                let unit = lon_of(1.0) - lon_of(0.0);
                for c in coords {
                    assert!(c.x > lon_of(0.0) + unit, "anchor on the clip edge");
                }
            }
            _ => panic!("expected points"),
        }
    }

    #[test]
    fn point_emitter_can_opt_out_of_native_points() {
        let mut config = point_config();
        config.point_emitters[0].from_points = false;
        config.point_emitters[0].from_lines = true;
        let bin = encode_tile(vec![make_layer("l", vec![point_feature(1, 1, vec![])])]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert!(groups.is_empty());
    }

    #[test]
    fn derived_polyline_and_polygon_share_source_feature() {
        // A polygon feature rendered as both fill and boundary produces one
        // group per kind, each with its own batch index space.
        let mut config = polygon_config();
        config.polyline_from_polygons = true;
        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![0, 0],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[config]);
        assert_eq!(groups.len(), 2);
        let kinds: Vec<_> = groups.iter().map(|g| g.kind).collect();
        assert!(kinds.contains(&LayerParseKind::Polygon));
        assert!(kinds.contains(&LayerParseKind::Polyline));
        for g in &groups {
            assert_eq!(g.feature_count, 1);
            assert_eq!(g.feature_tags_flat, vec![0, 0]);
        }
    }

    /// Two target layers on the same source must both render: one MVT sublayer
    /// feeds every matching config from a single walk.
    #[test]
    fn multiple_layers_share_one_sublayer() {
        let mut points = point_config();
        points.layer_id = "points".to_string();
        let mut polygons = polygon_config();
        polygons.layer_id = "polygons".to_string();

        let bin = encode_tile(vec![make_layer(
            "l",
            vec![
                point_feature(10, 20, vec![0, 0]),
                polygon_feature(&[(0, 0), (100, 0), (100, 100), (0, 100)], vec![0, 1]),
            ],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[points, polygons]);

        assert_eq!(groups.len(), 2);
        let point_group = groups
            .iter()
            .find(|g| g.layer_id == "points")
            .expect("point layer");
        assert_eq!(point_group.kind, LayerParseKind::Point);
        assert_eq!(point_group.geometry.item_count(), 1);
        // Batch indices are per group, so the polygon feature does not shift the
        // point layer's numbering.
        assert_eq!(point_group.feature_count, 1);
        assert_eq!(point_group.feature_tags_flat, vec![0, 0]);

        let polygon_group = groups
            .iter()
            .find(|g| g.layer_id == "polygons")
            .expect("polygon layer");
        assert_eq!(polygon_group.kind, LayerParseKind::Polygon);
        assert_eq!(polygon_group.geometry.item_count(), 1);
        assert_eq!(polygon_group.feature_count, 1);
        assert_eq!(polygon_group.feature_tags_flat, vec![0, 1]);
    }

    /// Two layers reading the same geometry kind each get their own group with
    /// identical vertices — the tile is walked and projected only once.
    #[test]
    fn layers_sharing_a_kind_get_identical_geometry() {
        let mut first = polyline_config();
        first.layer_id = "first".to_string();
        let mut second = polyline_config();
        second.layer_id = "second".to_string();

        let bin = encode_tile(vec![make_layer(
            "l",
            vec![linestring_feature(&[(0, 0), (10, 10), (20, 5)], vec![0, 0])],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[first, second]);

        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].layer_id, "first");
        assert_eq!(groups[1].layer_id, "second");
        match (&groups[0].geometry, &groups[1].geometry) {
            (
                ParsedGeometry::Polylines {
                    points: a,
                    points_sizes: a_sizes,
                    ..
                },
                ParsedGeometry::Polylines {
                    points: b,
                    points_sizes: b_sizes,
                    ..
                },
            ) => {
                assert_eq!(a_sizes, &vec![9]);
                assert_eq!(a, b);
                assert_eq!(a_sizes, b_sizes);
            }
            _ => panic!("expected polylines"),
        }
    }

    /// A clamped layer and a non-clamped layer project the same source ring
    /// differently, so each projection mode keeps its own vertex buffer.
    #[test]
    fn layers_with_different_projections_keep_their_own_vertices() {
        let mut geographic = polygon_config();
        geographic.layer_id = "geographic".to_string();
        let mut flat = polygon_config();
        flat.layer_id = "flat".to_string();
        flat.flat = true;

        let bin = encode_tile(vec![make_layer(
            "l",
            vec![polygon_feature(
                &[(0, 0), (100, 0), (100, 100), (0, 100)],
                vec![],
            )],
        )]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[geographic, flat]);

        assert_eq!(groups.len(), 2);
        let ring_of = |layer_id: &str| match &groups
            .iter()
            .find(|g| g.layer_id == layer_id)
            .expect("layer")
            .geometry
        {
            ParsedGeometry::Polygons {
                outer_rings,
                expected_winding_orders,
                ..
            } => (outer_rings.clone(), expected_winding_orders.clone()),
            _ => panic!("expected polygons"),
        };
        let (geographic_ring, geographic_winding) = ring_of("geographic");
        let (flat_ring, flat_winding) = ring_of("flat");

        assert_eq!(geographic_ring.len(), flat_ring.len());
        assert_ne!(geographic_ring, flat_ring);
        assert_eq!(geographic_winding, vec![WindingOrder::Clockwise as u8]);
        assert_eq!(flat_winding, vec![WindingOrder::CounterClockwise as u8]);
    }

    /// `limit_layers` stays per layer: each target layer sees only the MVT
    /// sublayers it asked for, even when they share a source.
    #[test]
    fn per_layer_sublayer_filters_apply_independently() {
        let mut roads = point_config();
        roads.layer_id = "roads".to_string();
        roads.limit_layers = Some(vec!["roads".to_string()]);
        let mut buildings = point_config();
        buildings.layer_id = "buildings".to_string();
        buildings.limit_layers = Some(vec!["buildings".to_string()]);
        let mut everything = point_config();
        everything.layer_id = "everything".to_string();

        let bin = encode_tile(vec![
            make_layer("roads", vec![point_feature(1, 1, vec![])]),
            make_layer("buildings", vec![point_feature(2, 2, vec![])]),
        ]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[roads, buildings, everything]);

        let items_for = |layer_id: &str| -> usize {
            groups
                .iter()
                .filter(|g| g.layer_id == layer_id)
                .map(|g| g.geometry.item_count())
                .sum()
        };
        assert_eq!(items_for("roads"), 1);
        assert_eq!(items_for("buildings"), 1);
        // The unfiltered layer takes both sublayers, as one group each.
        assert_eq!(items_for("everything"), 2);
        assert_eq!(groups.len(), 4);
    }

    /// The same layer id listed twice renders once: a layer cannot draw its own
    /// features twice, and the finalize side resolves appearances by last id.
    #[test]
    fn duplicate_layer_ids_render_once() {
        let bin = encode_tile(vec![make_layer("l", vec![point_feature(10, 20, vec![])])]);
        let groups = parse_mvt_tile(
            &bin,
            xyz(),
            Vec3::ZERO,
            &[point_config(), point_config(), polygon_config()],
        );
        // Three configs, one layer id: only the last one parses, and it wants
        // polygons, so a point-only tile yields nothing.
        assert!(groups.is_empty());
    }

    /// Emitters of different layers that share a height reuse one cartesian
    /// conversion, but different heights must still produce different positions.
    #[test]
    fn point_layers_keep_independent_heights() {
        let mut ground = point_config();
        ground.layer_id = "ground".to_string();
        let mut raised = point_config();
        raised.layer_id = "raised".to_string();
        raised.point_emitters[0].height = 1000.0;

        let bin = encode_tile(vec![make_layer("l", vec![point_feature(10, 20, vec![])])]);
        let groups = parse_mvt_tile(&bin, xyz(), Vec3::ZERO, &[ground, raised]);

        assert_eq!(groups.len(), 2);
        let encoded_of = |layer_id: &str| match &groups
            .iter()
            .find(|g| g.layer_id == layer_id)
            .expect("layer")
            .geometry
        {
            ParsedGeometry::Points {
                coords,
                encoded_coords,
                ..
            } => (coords.clone(), encoded_coords.clone()),
            _ => panic!("expected points"),
        };
        let (ground_coords, ground_encoded) = encoded_of("ground");
        let (raised_coords, raised_encoded) = encoded_of("raised");

        // The geographic coordinate is shared; only the encoded (height-bearing)
        // position differs.
        assert_eq!(ground_coords, raised_coords);
        assert_ne!(ground_encoded, raised_encoded);
    }

    #[test]
    fn unflatten_vec3_round_trips_flatten_vec3() {
        let coords = vec![Vec3::new(1., 2., 3.), Vec3::new(4., 5., 6.)];
        assert_eq!(unflatten_vec3(&flatten_vec3(coords.clone())), coords);
    }

    /// A stream whose length isn't a multiple of 3 means the packed streams and
    /// meta got out of sync; fail fast in debug instead of silently dropping the
    /// remainder.
    #[test]
    #[should_panic(expected = "not a multiple of 3")]
    #[cfg(debug_assertions)]
    fn unflatten_vec3_rejects_truncated_stream() {
        unflatten_vec3(&[1., 2., 3., 4.]);
    }
}
