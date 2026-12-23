use crate::Geometry;
use navara_core::{Aabb, Angle, Ellipsoid, Extent, LLE, Meters, Radians, TileXYZ};
use navara_math::{FloatType, Vec2, Vec3};

/// Represents a UV transformation for mapping a child tile to its parent's texture space.
/// This is used when a child tile is not yet loaded and we want to display the parent's
/// texture in the child's area.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TileUvTransform {
    /// The offset of the child tile in the parent's UV space (top-left corner)
    pub offset: Vec2,
    /// The scale factor to apply to the child's UVs to map to the parent's texture
    pub scale: Vec2,
}

impl Default for TileUvTransform {
    fn default() -> Self {
        Self {
            offset: Vec2::ZERO,
            scale: Vec2::ONE,
        }
    }
}

/// Calculates the UV transformation needed to map a child tile to its parent's texture space.
///
/// When a child tile is not yet loaded, we can use the parent's texture as a temporary
/// placeholder. This function calculates the offset and scale needed to correctly map
/// the child tile's UV coordinates to the appropriate region in the parent's texture.
///
/// # Arguments
///
/// * `child` - The child tile coordinates
/// * `parent_z` - The zoom level of the parent tile
///
/// # Returns
///
/// A `TileUvTransform` containing the offset and scale to apply to the child's UVs
///
/// # Panics
///
/// Panics if the child's zoom level is less than the parent's zoom level
pub fn uv_transform(child: TileXYZ, parent_z: usize) -> TileUvTransform {
    let TileXYZ {
        z: z_c,
        x: x_c,
        y: y_c,
    } = child;
    assert!(
        z_c >= parent_z,
        "child must be deeper than or equal to parent"
    );

    let dz = z_c - parent_z;
    let div = 1u32 << dz;
    let rel_x = x_c as u32 % div;
    // Internal y is XYZ-style (y=0 north); mesh UV has v=0 at south, so invert.
    let rel_y = div - 1 - (y_c as u32 % div);

    let s = 1.0 / div as f64;
    TileUvTransform {
        offset: Vec2::new(rel_x as f64 * s, rel_y as f64 * s),
        scale: Vec2::splat(s),
    }
}

/// Affine UV transform mapping a tile's `[0, 1]` mesh UV (over the `target`
/// extent, with `v = 0` at the south edge) into a `source` tile's texture UV:
/// `texUv = meshUv * scale + offset`.
///
/// Computed in geographic lng/lat, so it is exact when `target` and `source`
/// share a tiling scheme (e.g. WebMercator terrain ↔ WebMercator raster). For a
/// cross-scheme drape (Geographic terrain ↔ WebMercator raster) this gives the
/// correct longitude (x) mapping; the latitude (y) non-linearity is corrected by
/// the composite shader's per-fragment reprojection. Returns the identity
/// transform when the two extents are equal.
pub fn uv_rect_from_extents(
    target: Extent<FloatType, Radians>,
    source: Extent<FloatType, Radians>,
) -> TileUvTransform {
    let target_width = target.east.val() - target.west.val();
    let target_height = target.north.val() - target.south.val();
    let source_width = source.east.val() - source.west.val();
    let source_height = source.north.val() - source.south.val();

    TileUvTransform {
        offset: Vec2::new(
            (target.west.val() - source.west.val()) / source_width,
            (target.south.val() - source.south.val()) / source_height,
        ),
        scale: Vec2::new(target_width / source_width, target_height / source_height),
    }
}

const WM_MAX_LAT: f64 = 1.484_422_229_745_332_4; // atan(sinh(π))

/// WebMercator northing `ln(tan(lat/2 + π/4))` for a latitude in radians,
/// clamped to the valid WebMercator band (~±85.05°) so polar latitudes don't
/// diverge to ±∞.
pub fn mercator_y(lat: f64) -> f64 {
    let lat = lat.clamp(-WM_MAX_LAT, WM_MAX_LAT);
    (lat * 0.5 + std::f64::consts::FRAC_PI_4).tan().ln()
}

/// Inverse of [`mercator_y`]: latitude (radians) for a WebMercator northing.
pub fn mercator_y_to_lat(y: f64) -> f64 {
    2.0 * y.exp().atan() - std::f64::consts::FRAC_PI_2
}

/// Like [`uv_rect_from_extents`] but the latitude (y) axis is computed in the
/// WebMercator projection (`phi = ln(tan(lat/2 + π/4))`) instead of raw
/// latitude. Use this for the **bake** camera that draws a source tile's
/// offscreen scene: the draped vector geometry is laid out in WebMercator planar
/// space, so a coarser ancestor tile's sub-region must be framed by its mercator
/// fraction — matching [`ortho_camera_transform`] for same-grid WM tiles — not
/// its (non-linear) latitude fraction. The geographic [`uv_rect_from_extents`]
/// stays for the composite-shader paste, where reprojection corrects latitude.
pub fn uv_rect_from_extents_mercator(
    target: Extent<f64, Radians>,
    source: Extent<f64, Radians>,
) -> TileUvTransform {
    // Mercator northing; increases monotonically with latitude (south → north).
    // Clamped to the WebMercator valid band (~±85.05°) so a polar Geographic
    // target tile doesn't diverge to ±∞ (it collapses onto the band edge, as
    // raster does).
    let merc = mercator_y;

    let target_width = target.east.val() - target.west.val();
    let source_width = source.east.val() - source.west.val();

    // A target tile entirely outside the WM band (e.g. a Geographic tile in the
    // polar cap ~87°..90°) would clamp both its lat edges onto the same band edge,
    // giving a zero-height rect → a bake OrthographicCamera with top == bottom
    // (1/(top-bottom) = ∞ in its projection matrix). Nudge it to a minimal sliver
    // hugging that edge so the edge vector row is captured and stretched across the
    // cap downstream, matching how the raster path reuses its band-edge row.
    let eps = 1e-6;
    let mut target_south_lat = target.south.val();
    let mut target_north_lat = target.north.val();
    if target_south_lat >= WM_MAX_LAT {
        target_south_lat = WM_MAX_LAT - eps;
        target_north_lat = WM_MAX_LAT;
    } else if target_north_lat <= -WM_MAX_LAT {
        target_north_lat = -WM_MAX_LAT + eps;
        target_south_lat = -WM_MAX_LAT;
    }

    let target_south = merc(target_south_lat);
    let target_north = merc(target_north_lat);
    let source_south = merc(source.south.val());
    let source_north = merc(source.north.val());
    let source_height = source_north - source_south;

    TileUvTransform {
        offset: Vec2::new(
            (target.west.val() - source.west.val()) / source_width,
            (target_south - source_south) / source_height,
        ),
        scale: Vec2::new(
            target_width / source_width,
            (target_north - target_south) / source_height,
        ),
    }
}

/// OrthographicCamera transformation values to align with child tile region
#[derive(Debug, Clone, Copy)]
pub struct OrthoCamTransform {
    pub left: f32,
    pub right: f32,
    pub top: f32,
    pub bottom: f32,
}

/// Returns the projection parameters for an OrthographicCamera
/// to align with the sub-region occupied by `child` in parent tile space.
///
/// * Parent tile coordinates are x,y ∈ [-1, +1] ... width=2, height=2
/// * XYZ coordinate system (origin at top-left) is used.
///
/// This function calculates the parameters needed to zoom an orthographic camera
/// to a specific subtile within a parent tile. The camera will be positioned
/// so that the subtile fills the entire view.
pub fn ortho_camera_transform(child: TileXYZ, parent_z: usize) -> OrthoCamTransform {
    let TileXYZ {
        z: z_c,
        x: x_c,
        y: y_c,
    } = child;
    assert!(z_c >= parent_z, "child must be deeper than parent");

    let dz = z_c - parent_z; // Level difference
    let div = 1u32 << dz; // Parent divided into 2^dz parts

    // Calculate the relative position of the child tile within the parent
    let rel_x = x_c as u32 % div; // Relative x index within parent
    let rel_y = y_c as u32 % div; // Relative y index within parent

    // Calculate the size of each subtile
    let full_min = -1.0;
    let full_max = 1.0;
    let half_size = (full_max - full_min) / div as f32;

    // Calculate the boundaries of the subtile
    // For XYZ coordinate system (origin at top-left), we need to adjust the y-coordinate
    // In XYZ, y increases downward, but in the camera space, y increases upward
    let left = full_min + rel_x as f32 * half_size;
    let right = left + half_size;

    // For y-coordinate, we need to invert the y-axis
    // In XYZ, (0,0) is top-left, but in the example, iy=0 is bottom and iy=1 is top
    // So we need to flip the y-coordinate
    let iy = div - 1 - rel_y; // Convert from XYZ (top-left origin) to example coordinates (bottom-left origin)
    let bottom = full_min + iy as f32 * half_size;
    let top = bottom + half_size;

    OrthoCamTransform {
        left,
        right,
        top,
        bottom,
    }
}

/// Fewest grid steps around the full circle that keep a flat globe's outline
/// round: one step is 2.8° and bulges 2 km above its chord.
// Ref: https://github.com/maplibre/maplibre-gl-js/blob/ae1d25d5aa764a5998bac937bb7ba12a60c294aa/src/geo/projection/vertical_perspective_projection.ts
const FLAT_GLOBE_SEGMENTS: FloatType = 128.;

/// Grid segments per side for a flat tile covering `extent`: `min_segments`,
/// doubled until the grid no longer shows as a polygon. Doubling, rather than
/// taking the larger of the two counts, puts every edge vertex of a tile on
/// the edge of its neighbour one level finer too, so a gap between them is at
/// most one step's bulge.
pub fn flat_tile_segments(extent: &Extent<FloatType, Radians>, min_segments: usize) -> usize {
    let turns = (extent.east - extent.west).val() / std::f64::consts::TAU;
    let round = (turns * FLAT_GLOBE_SEGMENTS).round() as usize;
    let mut segments = min_segments.max(1);
    while segments < round {
        segments *= 2;
    }
    segments
}

/// Construct a flat tile geometry with RTC translation.
/// Returns a tuple of (Geometry, RTC translation vector).
/// Vertices in the geometry are in local space relative to the RTC center.
///
/// `mercator_v` selects the vertex row distribution — see [`tile_triangles`].
pub fn tile_triangles_flat(
    ellipsoid: Ellipsoid<FloatType>,
    extent: &Extent<FloatType, Radians>,
    segments: usize,
    height: FloatType,
    mercator_v: bool,
) -> (Geometry, Vec3) {
    let aabb = Aabb::from_extent_f64(*extent, 0., 0.);
    let tile_center = aabb.center;

    // Generate geometry directly in local RTC space
    let geometry = tile_triangles(
        ellipsoid,
        extent,
        segments,
        &mut |_, _| height,
        &tile_center,
        mercator_v,
    );

    (geometry, tile_center)
}

/// Calculate a tile geometry with optional RTC translation.
///
/// The mesh UV is the uniform grid fraction, so the vertex row distribution
/// defines what `uv.y` means to every texture sampled through it. WebMercator
/// tiles (`mercator_v`) space rows uniformly in Mercator northing: `uv.y` is
/// then the tile's Mercator fraction, matching the v axis of WM raster/DEM
/// tile images and the power-of-two sub-rects of `uv_transform` — a
/// latitude-linear grid would misplace those textures within the tile (worst
/// at low zoom, where a tile spans a large latitude band). Geographic tiles
/// keep the latitude-linear rows their scheme (and the composite shader's
/// Mercator reprojection) assumes.
pub(crate) fn tile_triangles<F: FnMut(usize, usize) -> FloatType>(
    ellipsoid: Ellipsoid<FloatType>,
    extent: &Extent<FloatType, Radians>,
    segments: usize,
    height: &mut F,
    center: &Vec3,
    mercator_v: bool,
) -> Geometry {
    let segments = if segments == 0 { 1 } else { segments };

    let vertices_count = (segments + 1) * (segments + 1);
    let mut vertices = Vec::with_capacity(vertices_count);
    let mut uvs = Vec::with_capacity(vertices_count);
    let mut indices = Vec::with_capacity(segments * segments * 6);

    let dlng = (extent.east - extent.west) / segments as FloatType;
    let merc_south = mercator_y(extent.south.val());
    let merc_north = mercator_y(extent.north.val());
    let lat_at = |j: usize| -> FloatType {
        let f = j as FloatType / segments as FloatType;
        if mercator_v {
            mercator_y_to_lat(merc_south + (merc_north - merc_south) * f)
        } else {
            extent.south.val() + (extent.north.val() - extent.south.val()) * f
        }
    };

    for i in 0..=segments {
        for j in 0..=segments {
            let lle = LLE {
                lng: extent.west + dlng * i as FloatType,
                lat: Angle::new(lat_at(j)),
                height: Meters::new(height(i, j)),
            };
            let xyz = lle.to_xyz(ellipsoid);

            vertices.push((xyz.x.val() - center.x) as f32);
            vertices.push((xyz.y.val() - center.y) as f32);
            vertices.push((xyz.z.val() - center.z) as f32);

            uvs.push(i as f32 / segments as f32);
            uvs.push(j as f32 / segments as f32);

            if i != segments && j != segments {
                let a = i * (segments + 1) + j;
                let b = (i + 1) * (segments + 1) + j;
                let c = b + 1;
                let d = a + 1;

                indices.push(a as u32);
                indices.push(b as u32);
                indices.push(d as u32);
                indices.push(b as u32);
                indices.push(c as u32);
                indices.push(d as u32);
            }
        }
    }

    Geometry {
        vertices,
        uvs,
        indices,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx::assert_relative_eq;

    // Case 1: Parent and child at the same level
    #[test]
    fn identity() {
        let tf = uv_transform(
            TileXYZ {
                z: 10,
                x: 512,
                y: 300,
            },
            10,
        );
        assert_relative_eq!(tf.offset.x, 0.0, epsilon = 1e-6);
        assert_relative_eq!(tf.offset.y, 0.0, epsilon = 1e-6);
        assert_relative_eq!(tf.scale.x, 1.0, epsilon = 1e-6);
        assert_relative_eq!(tf.scale.y, 1.0, epsilon = 1e-6);
    }

    // Case 2: Child one level down (top-right quadrant)
    #[test]
    fn one_level_down() {
        let tf = uv_transform(TileXYZ { z: 4, x: 1, y: 0 }, 3);
        assert_relative_eq!(tf.offset.x, 0.5, epsilon = 1e-6);
        assert_relative_eq!(tf.offset.y, 0.5, epsilon = 1e-6);
        assert_relative_eq!(tf.scale.x, 0.5, epsilon = 1e-6);
        assert_relative_eq!(tf.scale.y, 0.5, epsilon = 1e-6);
    }

    // Case 3: Child two levels down at arbitrary coordinates
    #[test]
    fn two_levels_down() {
        let tf = uv_transform(
            TileXYZ {
                z: 12,
                x: 1365,
                y: 1030,
            },
            10,
        );
        assert_relative_eq!(tf.offset.x, 0.25, epsilon = 1e-6);
        assert_relative_eq!(tf.offset.y, 0.25, epsilon = 1e-6);
        assert_relative_eq!(tf.scale.x, 0.25, epsilon = 1e-6);
        assert_relative_eq!(tf.scale.y, 0.25, epsilon = 1e-6);
    }

    // Tests for ortho_camera_transform

    #[test] // Parent and child at same level
    fn ortho_cam_identity() {
        let t = ortho_camera_transform(TileXYZ { z: 10, x: 5, y: 3 }, 10);
        // When parent and child are at the same level, the camera should view the entire parent tile
        assert_relative_eq!(t.left, -1.0, epsilon = 1e-6);
        assert_relative_eq!(t.right, 1.0, epsilon = 1e-6);
        assert_relative_eq!(t.top, 1.0, epsilon = 1e-6);
        assert_relative_eq!(t.bottom, -1.0, epsilon = 1e-6);
    }

    #[test] // Parent divided into 2×2, top-right quadrant (x=1, y=1)
    fn ortho_cam_quadrant() {
        let t = ortho_camera_transform(TileXYZ { z: 4, x: 1, y: 1 }, 3);
        // For a child at (1, 1) one level down from parent (div=2), we expect:
        // ix=1 (right), iy=0 (bottom) in the example's coordinate system
        // This corresponds to the top-right quadrant in XYZ coordinates
        assert_relative_eq!(t.left, 0.0, epsilon = 1e-6);
        assert_relative_eq!(t.right, 1.0, epsilon = 1e-6);
        assert_relative_eq!(t.top, 0.0, epsilon = 1e-6);
        assert_relative_eq!(t.bottom, -1.0, epsilon = 1e-6);
    }

    #[test] // 2 levels down (div=4), arbitrary example
    fn ortho_cam_two_levels() {
        let t = ortho_camera_transform(
            TileXYZ {
                z: 12,
                x: 1365,
                y: 1030,
            },
            10,
        );

        // Expected values based on the JavaScript example:
        // left = -1 + 1 * 0.5 = -0.5
        // right = left + 0.5 = 0.0
        // bottom = -1 + 1 * 0.5 = -0.5
        // top = bottom + 0.5 = 0.0
        assert_relative_eq!(t.left, -0.5, epsilon = 1e-6);
        assert_relative_eq!(t.right, 0.0, epsilon = 1e-6);
        assert_relative_eq!(t.top, 0.0, epsilon = 1e-6);
        assert_relative_eq!(t.bottom, -0.5, epsilon = 1e-6);
    }

    #[test]
    fn uv_rect_identity_when_equal() {
        use navara_core::LngLat;
        let e = Extent::from_points(&[LngLat::new(0.1, 0.2), LngLat::new(0.3, 0.5)]);
        let tf = uv_rect_from_extents(e, e);
        assert_relative_eq!(tf.offset.x, 0.0, epsilon = 1e-9);
        assert_relative_eq!(tf.offset.y, 0.0, epsilon = 1e-9);
        assert_relative_eq!(tf.scale.x, 1.0, epsilon = 1e-9);
        assert_relative_eq!(tf.scale.y, 1.0, epsilon = 1e-9);
    }

    #[test]
    fn uv_rect_sub_rect() {
        use navara_core::LngLat;
        // source covers lng[0,1] lat[0,1]; target is the NE quarter.
        let source = Extent::from_points(&[LngLat::new(0.0, 0.0), LngLat::new(1.0, 1.0)]);
        let target = Extent::from_points(&[LngLat::new(0.5, 0.5), LngLat::new(1.0, 1.0)]);
        let tf = uv_rect_from_extents(target, source);
        assert_relative_eq!(tf.scale.x, 0.5, epsilon = 1e-9);
        assert_relative_eq!(tf.scale.y, 0.5, epsilon = 1e-9);
        assert_relative_eq!(tf.offset.x, 0.5, epsilon = 1e-9);
        assert_relative_eq!(tf.offset.y, 0.5, epsilon = 1e-9);
    }

    /// The mercator UV rect drives the bake camera, so for two same-grid
    /// WebMercator tiles it must equal [`ortho_camera_transform`]. Uses a
    /// high-latitude tile, where the geographic rect would diverge.
    #[test]
    fn uv_rect_mercator_matches_ortho_camera_transform() {
        use navara_core::{TileXYZ, TilingScheme};
        let scheme = TilingScheme::WebMercator { tms: false };

        // child (terrain) at z=5 inside its parent (vector ancestor) at z=3,
        // up near the WebMercator pole where lat ≠ mercator.
        let child = TileXYZ { x: 9, y: 1, z: 5 };
        let parent = TileXYZ {
            x: child.x >> 2,
            y: child.y >> 2,
            z: 3,
        };

        let tf =
            uv_rect_from_extents_mercator(scheme.tile_extent(child), scheme.tile_extent(parent));
        let cam = ortho_camera_transform(child, parent.z);

        // offset/scale in [0,1] ↔ camera bounds in [-1,1]: l=2o-1, r=2(o+s)-1.
        assert_relative_eq!(2.0 * tf.offset.x as f32 - 1.0, cam.left, epsilon = 1e-5);
        assert_relative_eq!(
            2.0 * (tf.offset.x + tf.scale.x) as f32 - 1.0,
            cam.right,
            epsilon = 1e-5
        );
        assert_relative_eq!(2.0 * tf.offset.y as f32 - 1.0, cam.bottom, epsilon = 1e-5);
        assert_relative_eq!(
            2.0 * (tf.offset.y + tf.scale.y) as f32 - 1.0,
            cam.top,
            epsilon = 1e-5
        );
    }

    /// WebMercator tiles must space their vertex rows uniformly in Mercator
    /// northing so the uniform-grid `uv.y` is the tile's Mercator fraction —
    /// the v axis of WM raster/DEM images. A latitude-linear grid misplaces
    /// the texture within the tile (worst at low zoom: ~17° at z0/z1).
    #[test]
    fn tile_triangles_mercator_v_spaces_rows_in_mercator() {
        use navara_core::{LLE, Meters, TilingScheme, WGS84_64};

        // z1 north tile: lat 0..~85.05°. Its Mercator midpoint is the z2 row
        // boundary atan(sinh(π/2)) ≈ 66.51°, far from the lat midpoint ~42.5°.
        let scheme = TilingScheme::WebMercator { tms: false };
        let extent = scheme.tile_extent(TileXYZ { x: 0, y: 0, z: 1 });
        let (geometry, center) = tile_triangles_flat(WGS84_64, &extent, 2, 0., true);

        let mid_merc = (mercator_y(extent.south.val()) + mercator_y(extent.north.val())) * 0.5;
        let mid_lat = mercator_y_to_lat(mid_merc);
        assert_relative_eq!(mid_lat, (std::f64::consts::FRAC_PI_2).sinh().atan());

        // Vertex (i=0, j=1) is the west-edge middle row; uv.y must be 0.5 and
        // the position must sit at the Mercator-midpoint latitude.
        let expected = LLE {
            lng: extent.west,
            lat: Angle::new(mid_lat),
            height: Meters::new(0.),
        }
        .to_xyz(WGS84_64);
        assert_relative_eq!(geometry.uvs[3], 0.5, epsilon = 1e-6);
        assert_relative_eq!(
            geometry.vertices[3] as f64 + center.x,
            expected.x.val(),
            epsilon = 1.0
        );
        assert_relative_eq!(
            geometry.vertices[4] as f64 + center.y,
            expected.y.val(),
            epsilon = 1.0
        );
        assert_relative_eq!(
            geometry.vertices[5] as f64 + center.z,
            expected.z.val(),
            epsilon = 1.0
        );
    }

    /// Geographic tiles keep the latitude-linear rows their scheme assumes
    /// (the composite shader's Mercator reprojection builds on this).
    #[test]
    fn tile_triangles_geographic_keeps_latitude_linear_rows() {
        use navara_core::{LLE, Meters, TilingScheme, WGS84_64};

        let scheme = TilingScheme::Geographic { tms: false };
        let extent = scheme.tile_extent(TileXYZ { x: 0, y: 0, z: 0 });
        let (geometry, center) = tile_triangles_flat(WGS84_64, &extent, 2, 0., false);

        let mid_lat = (extent.south.val() + extent.north.val()) * 0.5;
        let expected = LLE {
            lng: extent.west,
            lat: Angle::new(mid_lat),
            height: Meters::new(0.),
        }
        .to_xyz(WGS84_64);
        assert_relative_eq!(
            geometry.vertices[3] as f64 + center.x,
            expected.x.val(),
            epsilon = 1.0
        );
        assert_relative_eq!(
            geometry.vertices[4] as f64 + center.y,
            expected.y.val(),
            epsilon = 1.0
        );
        assert_relative_eq!(
            geometry.vertices[5] as f64 + center.z,
            expected.z.val(),
            epsilon = 1.0
        );
    }

    /// Every tile of the levels `zooms` of both schemes, with its extent and
    /// whether its rows are Mercator-spaced. A flat mesh has the same shape at
    /// every longitude, so one column per level stands for all.
    fn first_column_tiles(
        zooms: std::ops::RangeInclusive<usize>,
    ) -> Vec<(TileXYZ, Extent<FloatType, Radians>, bool)> {
        use navara_core::TilingScheme;

        [
            (TilingScheme::WebMercator { tms: false }, true),
            (TilingScheme::Geographic { tms: false }, false),
        ]
        .into_iter()
        .flat_map(|(scheme, mercator_v)| {
            zooms.clone().flat_map(move |z| {
                let scheme = scheme.clone();
                (0..1 << z).map(move |y| {
                    let coords = TileXYZ { x: 0, y, z };
                    (coords, scheme.tile_extent(coords), mercator_v)
                })
            })
        })
        .collect()
    }

    /// The flat globe stays round at every level: no grid edge of a flat tile
    /// cuts deeper than 2 km below the ellipsoid, and no cell diagonal deeper
    /// than 4 km.
    #[test]
    fn flat_tiles_follow_the_ellipsoid_at_every_level() {
        use navara_core::{Meters, WGS84_64, XYZ};

        let mut checked = 0;
        for (coords, extent, mercator_v) in first_column_tiles(0..=8) {
            let segments = flat_tile_segments(&extent, 10);
            let (g, center) = tile_triangles_flat(WGS84_64, &extent, segments, 0., mercator_v);
            let position = |i: u32| {
                let i = i as usize * 3;
                Vec3::new(
                    g.vertices[i] as f64,
                    g.vertices[i + 1] as f64,
                    g.vertices[i + 2] as f64,
                ) + center
            };
            let uv = |i: u32| (g.uvs[i as usize * 2], g.uvs[i as usize * 2 + 1]);
            for [a, b, c] in g.indices.as_chunks::<3>().0 {
                for (from, to) in [(*a, *b), (*b, *c), (*c, *a)] {
                    let middle = (position(from) + position(to)) / 2.;
                    let depth = -WGS84_64
                        .xyz_to_lle(XYZ {
                            x: Meters::new(middle.x),
                            y: Meters::new(middle.y),
                            z: Meters::new(middle.z),
                        })
                        .height
                        .val();
                    let is_grid_edge = uv(from).0 == uv(to).0 || uv(from).1 == uv(to).1;
                    let limit = if is_grid_edge { 2_000. } else { 4_000. };
                    assert!(
                        depth <= limit,
                        "{coords:?} (mercator: {mercator_v}) cuts {depth} m deep"
                    );
                    checked += 1;
                }
            }
        }
        assert!(checked > 0);
    }

    /// Where a coarse tile meets a finer one, the finer edge has a vertex at
    /// each of the coarse edge's, whatever the scheme and `min_segments`, so a
    /// gap between them is at most one step's bulge.
    #[test]
    fn neighbouring_levels_share_their_edge_vertices() {
        use navara_core::TilingScheme;

        for scheme in [
            TilingScheme::WebMercator { tms: false },
            TilingScheme::Geographic { tms: false },
        ] {
            let segments_at = |z, min_segments| {
                let extent = scheme.tile_extent(TileXYZ { x: 0, y: 0, z });
                flat_tile_segments(&extent, min_segments)
            };
            for min_segments in 1..=200 {
                for z in 0..=8 {
                    // The finer edge covers half of the coarse one.
                    let fine = segments_at(z + 1, min_segments) * 2;
                    let coarse = segments_at(z, min_segments);
                    assert_eq!(
                        fine % coarse,
                        0,
                        "{scheme:?} z{z}, min_segments {min_segments}"
                    );
                }
            }
        }
    }

    /// `min_segments` is a floor: a larger one refines every level, and a
    /// level whose tiles are small enough uses it unchanged.
    #[test]
    fn min_segments_is_a_floor_for_flat_tiles() {
        for (coords, extent, _) in first_column_tiles(0..=8) {
            let segments = flat_tile_segments(&extent, 10);
            assert!(segments >= 10, "{coords:?}");
            if coords.z >= 4 {
                assert_eq!(segments, 10, "{coords:?}");
            }
            assert_eq!(flat_tile_segments(&extent, 200), 200, "{coords:?}");
        }
    }

    /// A Geographic terrain tile fully inside the polar cap collapses onto the WM
    /// band edge (target_north == target_south after clamping). The mercator rect
    /// must still have a strictly positive height so the downstream bake camera
    /// doesn't degenerate to top == bottom (division by zero).
    #[test]
    fn uv_rect_mercator_polar_cap_has_positive_height() {
        use navara_core::LngLat;

        // LngLat::new is (lat, lng). Source: the top WM tile row extent (north edge
        // is the band edge).
        let source = Extent::from_points(&[
            LngLat::new(84.0_f64.to_radians(), 0.0),
            LngLat::new(WM_MAX_LAT, 1.0_f64.to_radians()),
        ]);
        // Target: entirely in the polar cap, past the WM band on both lat edges.
        let target = Extent::from_points(&[
            LngLat::new(87.0_f64.to_radians(), 0.0),
            LngLat::new(90.0_f64.to_radians(), 1.0_f64.to_radians()),
        ]);

        let tf = uv_rect_from_extents_mercator(target, source);

        assert!(
            tf.scale.y > 0.0,
            "polar-cap rect must have positive height, got {}",
            tf.scale.y
        );
        assert!(tf.scale.y.is_finite());
        // North cap → sliver hugs the top edge of the source tile, framed in [0, 1].
        assert!(tf.offset.y >= 0.0);
        assert!(tf.offset.y + tf.scale.y <= 1.0 + 1e-9);
        assert!(tf.offset.y >= 1.0 - 1e-3 - 1e-9);
    }
}
