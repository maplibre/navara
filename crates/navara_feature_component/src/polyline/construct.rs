use navara_core::{CRS, Extent, Radians, WGS84_64};
use navara_geometry::{
    FlatPolylineGeometryOptions, LineProgress, PolylineFlags, PolylineGeometryOptions,
    create_flat_polyline_geometry, create_polyline_geometry,
};
use navara_material::PolylineMaterial;
use navara_math::Vec3;

/// `ring` marks a polygon ring: its repeated first vertex is a seam to join,
/// where an open line keeps its end caps even with coincident endpoints.
/// `progress` is what the line's progress along it is measured on.
pub fn construct_polyline_feature(
    material: &PolylineMaterial,
    coords: Vec<f64>,
    crs: &CRS,
    use_rte: bool,
    ring: bool,
    progress: LineProgress,
) -> Option<(Extent<f64, Radians>, navara_geometry::PolylineGeometry)> {
    let mut latlngs = vec![];
    let mut positions = vec![];
    for i in 0..coords.len() / 3 {
        let i = i * 3;
        let vec3 = Vec3::new(coords[i], coords[i + 1], coords[i + 2]);
        latlngs.push(crs.to_lng_lat(WGS84_64, vec3));
        positions.push(crs.to_lle(WGS84_64, vec3, material.height));
    }

    let geometry = create_polyline_geometry(
        WGS84_64,
        PolylineGeometryOptions {
            positions,
            clamp_to_ground: material.clamp_to_ground,
            use_rte,
            ring,
            progress,
            ..Default::default()
        },
    )?;
    // `from_points` panics on no points; a built line has at least two.
    Some((Extent::from_points(&latlngs), geometry))
}

/// Constructs a flat polyline feature geometry suitable for texture rendering.
/// The positions are kept as raw Cartesian coordinates without globe projection.
/// `progress` is the part of the whole line they are, as fractions of its
/// length, when known.
pub fn construct_flat_polyline_feature(
    coords: Vec<f64>,
    material: &PolylineMaterial,
    flags: PolylineFlags,
    progress: Option<[f64; 2]>,
) -> Option<navara_geometry::PolylineGeometry> {
    let mut positions = vec![];
    for i in 0..coords.len() / 3 {
        let i = i * 3;
        positions.push(Vec3::new(coords[i], coords[i + 1], coords[i + 2]));
    }

    debug_assert!(
        flags.ring || flags.ends.is_some(),
        "a tiled line knows which of its ends are its own"
    );
    create_flat_polyline_geometry(FlatPolylineGeometryOptions {
        positions,
        width: material.width,
        ring: flags.ring,
        ends: flags.ends.unwrap_or_default(),
        progress,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn construct(coords: Vec<f64>) -> bool {
        construct_polyline_feature(
            &PolylineMaterial::default(),
            coords,
            &CRS::Geographic,
            true,
            false,
            LineProgress::None,
        )
        .is_some()
    }

    #[test]
    fn fewer_than_two_positions_apart_on_the_ground_make_no_line() {
        assert!(!construct(vec![]));
        assert!(!construct(vec![139.0, 35.0, 0.0]));
        assert!(!construct(vec![139.0, 35.0, 0.0, 139.0, 35.0, 0.0]));
        // Apart only in height.
        assert!(!construct(vec![139.0, 35.0, 0.0, 139.0, 35.0, 100.0]));
        // About 0.5 mm apart.
        let lat = 35.0 + 4.5e-9;
        assert!(!construct(vec![139.0, 35.0, 0.0, 139.0, lat, 0.0]));
        // About 1 m apart.
        assert!(construct(vec![139.0, 35.0, 0.0, 139.0, 35.000009, 0.0]));
    }
}
