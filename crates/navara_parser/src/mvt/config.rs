//! ECS-free description of how a matched target layer should be parsed.
//!
//! On the main thread these are derived from the layer's `Appearance`s. Keeping
//! them as plain data (no `navara_material` / `bevy_ecs` dependency) lets the
//! parse core run either inline or inside a Web Worker.

pub use crate::line_placement::{LineAnchors, PointPlacement, PolygonAnchors};
pub use crate::scatter::ScatterPattern;

/// The geometry-appearance kind a parsed group belongs to.
///
/// This mirrors `navara_feature_component::geometry_builder::GeometryAppearanceKind`
/// but is ECS-free so it can live in the lean parse core.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub enum LayerParseKind {
    Point,
    Heatmap,
    Billboard,
    Text,
    Polyline,
    Polygon,
    Scatter,
}

impl LayerParseKind {
    /// Stable numeric tag for crossing the Web Worker boundary.
    pub fn as_u8(self) -> u8 {
        match self {
            LayerParseKind::Point => 0,
            LayerParseKind::Billboard => 1,
            LayerParseKind::Text => 2,
            LayerParseKind::Polyline => 3,
            LayerParseKind::Polygon => 4,
            LayerParseKind::Scatter => 5,
            LayerParseKind::Heatmap => 6,
        }
    }

    /// Whether the kind marks vertices (a point marker or a heatmap kernel)
    /// rather than labeling a line or polygon once.
    pub fn is_marker(self) -> bool {
        matches!(self, LayerParseKind::Point | LayerParseKind::Heatmap)
    }

    /// Inverse of [`LayerParseKind::as_u8`]; returns `None` for unknown tags.
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(LayerParseKind::Point),
            1 => Some(LayerParseKind::Billboard),
            2 => Some(LayerParseKind::Text),
            3 => Some(LayerParseKind::Polyline),
            4 => Some(LayerParseKind::Polygon),
            5 => Some(LayerParseKind::Scatter),
            6 => Some(LayerParseKind::Heatmap),
            _ => None,
        }
    }
}

/// A point-like emitter derived from a `Point`/`Billboard`/`Text` appearance.
///
/// Each coordinate of a point/multipoint geometry is emitted once per enabled
/// emitter, at the emitter's own `height`. The three kinds keep independent
/// heights, so they cannot be collapsed into a single scalar.
///
/// The `from_*` flags mirror the appearance's opt-in `geometry_types`: besides
/// point geometry, an emitter can derive anchors from line-strings and/or
/// polygons, as `placement` (and, for polygons, `kind`) decides.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PointEmitter {
    pub kind: LayerParseKind,
    pub height: f32,
    /// Emit for point/multipoint geometry (the native source).
    #[serde(default = "default_true")]
    pub from_points: bool,
    /// Also emit anchors for line strings, as [`Self::line_anchors`] decides.
    #[serde(default)]
    pub from_lines: bool,
    /// Also emit anchors for polygons, as [`Self::polygon_anchors`] decides.
    #[serde(default)]
    pub from_polygons: bool,
    /// How anchors are derived from line geometry (and polygon rings).
    #[serde(default)]
    pub placement: PointPlacement,
    /// Anchor spacing along a line in pixels at this tile's own zoom. Along-line
    /// placements only; [`PointPlacement::LineCenter`] uses it to size the
    /// anchor's sampled path and scale bands.
    #[serde(default = "default_spacing")]
    pub spacing_px: f32,
    /// How a [`LayerParseKind::Scatter`] emitter scatters instances over
    /// polygons and along lines (with [`LayerParseConfig::line_rows`]).
    #[serde(default)]
    pub scatter: Option<ScatterPattern>,
}

impl PointEmitter {
    /// Where this emitter anchors on a line string: text and billboards label
    /// it once, point markers mark its vertices.
    pub fn line_anchors(&self) -> LineAnchors {
        if self.kind == LayerParseKind::Scatter {
            return LineAnchors::Scatter;
        }
        self.placement.line_anchors(!self.kind.is_marker())
    }

    /// Where this emitter anchors on a polygon: text and billboards label it
    /// once, point markers mark its vertices.
    pub fn polygon_anchors(&self) -> PolygonAnchors {
        if self.kind == LayerParseKind::Scatter {
            return PolygonAnchors::Scatter;
        }
        self.placement.polygon_anchors(!self.kind.is_marker())
    }
}

fn default_true() -> bool {
    true
}

fn default_spacing() -> f32 {
    250.0
}

/// Instructions for parsing the features of a single matched target layer.
///
/// Produced on the main thread by reducing the layer's `Appearance`s to the
/// plain values the geometry walk actually needs.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct LayerParseConfig {
    /// Target layer id used for property/tag storage and entity spawning.
    pub layer_id: String,
    /// Whether polyline/polygon geometry should be clamped to the ground
    /// (projected on the tile center instead of geographic coordinates).
    pub flat: bool,
    /// Point-like emitters (Point/Billboard/Text) and their heights.
    pub point_emitters: Vec<PointEmitter>,
    /// Whether a polyline appearance consumes line geometry.
    pub polyline: bool,
    /// Whether the polyline appearance also renders polygon boundary rings
    /// (outer ring and holes) as closed polylines.
    #[serde(default)]
    pub polyline_from_polygons: bool,
    /// Whether a polygon appearance is present.
    pub polygon: bool,
    /// Optional MVT sublayer name filter.
    pub limit_layers: Option<Vec<String>>,
    /// Which model each instance of a mixed scatter draws; `None` for one model.
    #[serde(default)]
    pub model_rule: Option<crate::scatter::ModelRule>,
    /// How a scatter places instances along lines; `None` when lines draw none.
    #[serde(default)]
    pub line_rows: Option<crate::scatter::LineRows>,
}

impl LayerParseConfig {
    /// Whether this config wants the MVT sublayer with the given name.
    pub fn matches_sublayer(&self, name: &str) -> bool {
        self.limit_layers
            .as_ref()
            .map(|ll| ll.iter().any(|l| l == name))
            .unwrap_or(true)
    }
}
