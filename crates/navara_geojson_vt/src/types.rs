use std::sync::Arc;

/// Axis-aligned bounding box in normalized [0,1] coordinates.
#[derive(Debug, Clone, Copy)]
pub struct BBox {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

impl BBox {
    pub fn new() -> Self {
        Self {
            min_x: f64::INFINITY,
            min_y: f64::INFINITY,
            max_x: f64::NEG_INFINITY,
            max_y: f64::NEG_INFINITY,
        }
    }

    pub fn extend(&mut self, x: f64, y: f64) {
        self.min_x = self.min_x.min(x);
        self.min_y = self.min_y.min(y);
        self.max_x = self.max_x.max(x);
        self.max_y = self.max_y.max(y);
    }

    pub fn intersects(&self, other: &BBox) -> bool {
        self.min_x <= other.max_x
            && self.max_x >= other.min_x
            && self.min_y <= other.max_y
            && self.max_y >= other.min_y
    }
}

impl Default for BBox {
    fn default() -> Self {
        Self::new()
    }
}

/// A ring of coordinates stored as flat [x, y, z, x, y, z, ...].
///
/// The z-coordinate stores simplification importance values (set by Douglas-Peucker).
#[derive(Debug, Clone)]
pub struct Ring {
    pub coords: Vec<f64>,
    /// Signed area (positive = exterior, negative = hole).
    pub area: f64,
    /// Accumulated distance along the ring (for simplification).
    pub dist: f64,
    /// Geometry size: absolute area for polygon rings, total distance for line rings.
    /// Preserved through clipping for the small-geometry skip check.
    pub size: f64,
    /// Line rings: distance along the original line at the first point, in [0,1]
    /// space. Clipping sets it on every piece it cuts out, so a piece knows where it
    /// lies on the whole line.
    pub line_start: f64,
    /// Line rings: whether the first point is the original line's start, not a
    /// point where clipping cut it.
    pub has_start: bool,
    /// Line rings: whether the last point is the original line's end, not a
    /// point where clipping cut it.
    pub has_end: bool,
}

impl Ring {
    pub fn new() -> Self {
        Self {
            coords: Vec::new(),
            area: 0.0,
            dist: 0.0,
            size: 0.0,
            line_start: 0.0,
            has_start: true,
            has_end: true,
        }
    }

    pub fn len(&self) -> usize {
        self.coords.len() / 3
    }

    pub fn is_empty(&self) -> bool {
        self.coords.is_empty()
    }
}

impl Default for Ring {
    fn default() -> Self {
        Self::new()
    }
}

/// Internal geometry types with coordinates normalized to [0,1].
#[derive(Debug, Clone)]
pub enum InternalGeometry {
    Point([f64; 3]),
    MultiPoint(Vec<f64>),
    LineString(Ring),
    MultiLineString(Vec<Ring>),
    Polygon(Vec<Ring>),
    MultiPolygon(Vec<Vec<Ring>>),
}

/// A GeoJSON feature with coordinates projected to [0,1] space.
#[derive(Debug, Clone)]
pub struct InternalFeature {
    pub geometry: InternalGeometry,
    pub bbox: BBox,
    pub properties: Arc<serde_json::Value>,
    /// Top-level GeoJSON `id` of the source feature, kept apart from `properties`.
    pub id: Option<geojson_lib::feature::Id>,
    pub source_index: usize,
}

/// A line of an output tile, in tile-local space.
#[derive(Debug, Clone, PartialEq)]
pub struct TileLine {
    pub points: Vec<[f64; 2]>,
    /// Distance along the original line at the first point, in tile-local units: a
    /// line the tile clipped out of a longer one starts there, not at zero.
    pub start: f64,
    /// Where the first and the last point lie on the original line, as fractions
    /// of its length in [0,1] space (MapLibre's `line-progress`). They are taken
    /// before simplification drops points, so the pieces of one line that
    /// neighboring tiles clip out of it meet at the same progress. `None`
    /// unless [`crate::Options::line_metrics`] asks for it.
    pub progress: Option<[f64; 2]>,
    /// Whether the first point is the original line's start, not a point where
    /// a tile clip cut it.
    pub has_start: bool,
    /// Whether the last point is the original line's end, not a point where a
    /// tile clip cut it.
    pub has_end: bool,
}

/// A polygon ring in an output tile, in tile-local coordinates.
#[derive(Debug, Clone, PartialEq)]
pub struct TileRing {
    pub points: Vec<[f64; 2]>,
    /// Per point `i`, whether the edge from it to the next point (the last
    /// wrapping to the first) is one a tile clip drew along its clip line,
    /// not the polygon's.
    pub clip_edges: Vec<bool>,
}

impl From<Vec<[f64; 2]>> for TileRing {
    /// A ring no clip cut.
    fn from(points: Vec<[f64; 2]>) -> Self {
        let clip_edges = vec![false; points.len()];
        Self { points, clip_edges }
    }
}

/// Geometry types for output tiles with coordinates in tile-local space.
#[derive(Debug, Clone)]
pub enum TileGeometry {
    Points(Vec<[f64; 2]>),
    Lines(Vec<TileLine>),
    Polygons(Vec<Vec<TileRing>>),
}

/// A feature in an output tile.
#[derive(Debug, Clone)]
pub struct TileFeature {
    pub geometry: TileGeometry,
    pub properties: Arc<serde_json::Value>,
    /// Top-level GeoJSON `id` of the source feature, kept apart from `properties`.
    pub id: Option<geojson_lib::feature::Id>,
}

/// An output tile containing features for a specific tile coordinate.
#[derive(Debug, Clone)]
pub struct Tile {
    pub features: Vec<TileFeature>,
    pub z: u32,
    pub x: u32,
    pub y: u32,
    /// Total number of input points (before simplification filtering).
    pub num_points: u32,
    /// Number of points kept after simplification filtering.
    pub num_simplified: u32,
    /// Tight bounding box of source features in [0,1] normalized space.
    pub features_bbox: Option<BBox>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bbox_intersects_overlapping() {
        let a = BBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 0.5,
            max_y: 0.5,
        };
        let b = BBox {
            min_x: 0.25,
            min_y: 0.25,
            max_x: 0.75,
            max_y: 0.75,
        };
        assert!(a.intersects(&b));
        assert!(b.intersects(&a));
    }

    #[test]
    fn test_bbox_intersects_disjoint() {
        let a = BBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 0.25,
            max_y: 0.25,
        };
        let b = BBox {
            min_x: 0.5,
            min_y: 0.5,
            max_x: 1.0,
            max_y: 1.0,
        };
        assert!(!a.intersects(&b));
        assert!(!b.intersects(&a));
    }

    #[test]
    fn test_bbox_intersects_touching_edge() {
        let a = BBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 0.5,
            max_y: 0.5,
        };
        let b = BBox {
            min_x: 0.5,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 0.5,
        };
        assert!(a.intersects(&b));
        assert!(b.intersects(&a));
    }

    #[test]
    fn test_bbox_intersects_containment() {
        let outer = BBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 1.0,
        };
        let inner = BBox {
            min_x: 0.25,
            min_y: 0.25,
            max_x: 0.75,
            max_y: 0.75,
        };
        assert!(outer.intersects(&inner));
        assert!(inner.intersects(&outer));
    }
}
