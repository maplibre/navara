use navara_math::{FloatType, One, Vec3};

use crate::{Float, LLE, Meters, Rad, Radians, XYZ, scale_to_geodetic_surface};

#[derive(Debug, Copy, Clone, PartialEq)]
pub struct Ellipsoid<F: Float> {
    pub a: F,
    pub b: F,
    pub one_over_radii: [F; 3],
    pub one_over_radii_squared: [F; 3],
    pub center_tolerance_squared: F,
}

pub const WGS84_A_64: f64 = 6378137.0;
pub const WGS84_A_32: f32 = 6378137.0;
pub const WGS84_FE_64: f64 = 1.0 / 298.257223563;
#[allow(clippy::excessive_precision)]
pub const WGS84_FE_32: f32 = 1.0 / 298.257223563;
pub const WGS84_B_64: f64 = 6_356_752.314_245_179;
pub const WGS84_B_32: f32 = 6_356_752.5;

pub const ONE_OVER_RADII_64: [f64; 3] = [1. / WGS84_A_64, 1. / WGS84_A_64, 1. / WGS84_B_64];
pub const ONE_OVER_RADII_32: [f32; 3] = [1. / WGS84_A_32, 1. / WGS84_A_32, 1. / WGS84_B_32];

pub const ONE_OVER_RADII_SQUARED_64: [f64; 3] = [
    1. / (WGS84_A_64 * WGS84_A_64),
    1. / (WGS84_A_64 * WGS84_A_64),
    1. / (WGS84_B_64 * WGS84_B_64),
];
pub const ONE_OVER_RADII_SQUARED_32: [f32; 3] = [
    1. / (WGS84_A_32 * WGS84_A_32),
    1. / (WGS84_A_32 * WGS84_A_32),
    1. / (WGS84_B_32 * WGS84_B_32),
];

pub const WGS84_64: Ellipsoid<f64> = Ellipsoid {
    a: WGS84_A_64,
    b: WGS84_B_64,
    one_over_radii: ONE_OVER_RADII_64,
    one_over_radii_squared: ONE_OVER_RADII_SQUARED_64,
    center_tolerance_squared: 0.1,
};

pub const WGS84_32: Ellipsoid<f32> = Ellipsoid {
    a: WGS84_A_32,
    b: WGS84_B_32,
    one_over_radii: ONE_OVER_RADII_32,
    one_over_radii_squared: ONE_OVER_RADII_SQUARED_32,
    center_tolerance_squared: 0.1,
};

pub const UNIT_SPHERE_32: Ellipsoid<f32> = Ellipsoid {
    a: 1.,
    b: 1.,
    one_over_radii: [1., 1., 1.],
    one_over_radii_squared: [1., 1., 1.],
    center_tolerance_squared: 0.1,
};

pub const UNIT_SPHERE_64: Ellipsoid<f64> = Ellipsoid {
    a: 1.,
    b: 1.,
    one_over_radii: [1., 1., 1.],
    one_over_radii_squared: [1., 1., 1.],
    center_tolerance_squared: 0.1,
};

impl<F: Float + One<F>> Ellipsoid<F> {
    /// This ellipsoid with both semi-axes lengthened by `height` (shortened
    /// when negative): close to the surface `height` above it, and on it at
    /// the equator and the poles.
    pub fn offset(&self, height: F) -> Self {
        let a = self.a + height;
        let b = self.b + height;
        Self {
            a,
            b,
            one_over_radii: [F::one() / a, F::one() / a, F::one() / b],
            one_over_radii_squared: [
                F::one() / (a * a),
                F::one() / (a * a),
                F::one() / (b * b),
            ],
            center_tolerance_squared: self.center_tolerance_squared,
        }
    }

    pub fn semi_major_axis(&self) -> F {
        self.a
    }

    pub fn semi_minor_axis(&self) -> F {
        self.b
    }

    pub fn flattening(&self) -> F {
        let a = self.semi_major_axis();
        let b = self.semi_minor_axis();
        (a - b) / a
    }

    pub fn eccentricity(&self) -> F {
        let a = self.semi_major_axis();
        let b = self.semi_minor_axis();
        (a.powi(2) - b.powi(2)).sqrt() / a
    }

    pub fn eccentricity_squared(&self) -> F {
        let a = self.semi_major_axis();
        let b = self.semi_minor_axis();
        F::one() - (b.powi(2) / a.powi(2))
    }

    pub fn lle_to_xyz(&self, lle: LLE<F, Radians>) -> XYZ<F> {
        let a = self.semi_major_axis();
        let e2 = self.eccentricity_squared();
        let h = lle.height.val();
        let lat = lle.lat;
        let lon = lle.lng;

        let n = a / (F::one() - e2 * lat.sin().powi(2)).sqrt();
        let x = (n + h) * lat.cos() * lon.cos();
        let y = (n + h) * lat.cos() * lon.sin();
        let z = (n * (F::one() - e2) + h) * lat.sin();

        XYZ {
            x: Meters::new(x),
            y: Meters::new(y),
            z: Meters::new(z),
        }
    }

    pub fn xyz_to_lle(&self, xyz: XYZ<F>) -> LLE<F, Radians> {
        let a = self.semi_major_axis();
        let b = self.semi_minor_axis();
        let e2 = self.eccentricity_squared();
        let x = xyz.x.val();
        let y = xyz.y.val();
        let z = xyz.z.val();

        let p = (x.powi(2) + y.powi(2)).sqrt();
        let theta = (z * a).atan2(p * b);

        let lon = y.atan2(x);

        // Bowring's formula: use second eccentricity squared (e'²) for numerator
        let e_prime_squared = (a.powi(2) - b.powi(2)) / b.powi(2);
        let lat = (z + e_prime_squared * b * (theta.sin().powi(3)))
            .atan2(p - e2 * a * (theta.cos().powi(3)));

        let n = a / (F::one() - e2 * lat.sin().powi(2)).sqrt();
        let x_surface = n * lat.cos() * lon.cos();
        let y_surface = n * lat.cos() * lon.sin();
        let z_surface = (n * (F::one() - e2)) * lat.sin();

        // Calculate the signed distance from the surface of ellipsoid as height
        let dx = x - x_surface;
        let dy = y - y_surface;
        let dz = z - z_surface;
        let distance = (dx.powi(2) + dy.powi(2) + dz.powi(2)).sqrt();

        // Determine if point is inside or outside the ellipsoid
        // Use the ellipsoid equation: (x/a)² + (y/a)² + (z/b)² compared to 1
        let normalized_x = x / a;
        let normalized_y = y / a;
        let normalized_z = z / b;
        let ellipsoid_value = normalized_x.powi(2) + normalized_y.powi(2) + normalized_z.powi(2);

        // Use sign of (ellipsoid_value - 1) to determine inside/outside
        // If (ellipsoid_value - 1) < 0, point is inside; if > 0, point is outside
        let diff = ellipsoid_value - F::one();
        let h = if diff.is_sign_negative() {
            -distance // Inside ellipsoid: negative height
        } else {
            distance // Outside ellipsoid: positive height
        };

        LLE {
            lat: Rad::new(lat),
            lng: Rad::new(lon),
            height: Meters::new(h),
        }
    }

    // Ref: https://github.com/CesiumGS/cesium/blob/11dd728dfee6c10657f8e1197776fc5a9237ef85/packages/engine/Source/Core/Ellipsoid.js#L333
    pub fn geodetic_surface_normal_from_lle(&self, lle: LLE<F, Radians>) -> XYZ<F> {
        let lng = lle.lng;
        let lat = lle.lat;
        let cos_latitude = lat.cos();

        let x = cos_latitude * lng.cos();
        let y = cos_latitude * lng.sin();
        let z = lat.sin();

        XYZ {
            x: Meters::new(x),
            y: Meters::new(y),
            z: Meters::new(z),
        }
    }

    // Ref: https://github.com/CesiumGS/cesium/blob/11dd728dfee6c10657f8e1197776fc5a9237ef85/packages/engine/Source/Core/Ellipsoid.js#L333
    pub fn geodetic_surface_normal_from_vec3(&self, xyz: XYZ<F>) -> XYZ<F> {
        XYZ {
            x: Meters::new(xyz.x.val() * self.one_over_radii_squared[0]),
            y: Meters::new(xyz.y.val() * self.one_over_radii_squared[1]),
            z: Meters::new(xyz.z.val() * self.one_over_radii_squared[2]),
        }
    }

    // Ref: https://github.com/CesiumGS/cesium/blob/11dd728dfee6c10657f8e1197776fc5a9237ef85/packages/engine/Source/Core/Ellipsoid.js#L591
    pub fn transform_position_to_scaled_space(&self, position: [F; 3]) -> [F; 3] {
        [
            position[0] * self.one_over_radii[0],
            position[1] * self.one_over_radii[1],
            position[2] * self.one_over_radii[2],
        ]
    }
}

impl Ellipsoid<FloatType> {
    // Ref: https://github.com/CesiumGS/cesium/blob/11dd728dfee6c10657f8e1197776fc5a9237ef85/packages/engine/Source/Core/Ellipsoid.js#L538
    pub fn scale_to_geodetic_surface(&self, p: Vec3) -> Option<Vec3> {
        scale_to_geodetic_surface(
            p,
            &self.one_over_radii,
            &self.one_over_radii_squared,
            self.center_tolerance_squared,
        )
    }
}

/// Web Mercator (EPSG:3857), which projects onto a sphere of the ellipsoid's
/// semi-major axis.
impl Ellipsoid<f64> {
    /// Easting and northing in metres, y growing northward, of a longitude and
    /// latitude in degrees. The latitude is not clamped: a pole projects to
    /// infinity, so callers that may reach one clamp it first.
    pub fn to_web_mercator(&self, lng_deg: f64, lat_deg: f64) -> (f64, f64) {
        let lat = lat_deg.to_radians();
        (
            lng_deg.to_radians() * self.a,
            (lat * 0.5 + std::f64::consts::FRAC_PI_4).tan().ln() * self.a,
        )
    }

    /// Longitude and latitude in degrees of a [`Self::to_web_mercator`]
    /// position. The longitude is not wrapped, so an easting past the
    /// antimeridian comes back past ±180°.
    pub fn from_web_mercator(&self, x: f64, y: f64) -> (f64, f64) {
        (
            (x / self.a).to_degrees(),
            (2.0 * (y / self.a).exp().atan() - std::f64::consts::FRAC_PI_2).to_degrees(),
        )
    }

    /// Width of the projected world in metres: the length of the equator.
    pub fn web_mercator_world_width(&self) -> f64 {
        2.0 * std::f64::consts::PI * self.a
    }
}

impl<F: Float + One<F>> LLE<F, Radians> {
    pub fn to_xyz(self, e: Ellipsoid<F>) -> XYZ<F> {
        e.lle_to_xyz(self)
    }
}

impl<F: Float + One<F>> XYZ<F> {
    pub fn to_lle(self, e: Ellipsoid<F>) -> LLE<F, Radians> {
        e.xyz_to_lle(self)
    }
}

#[cfg(test)]
mod tests {
    use approx::assert_abs_diff_eq;
    use navara_math::AbsDiffEqVec3;

    use super::*;
    use crate::Deg;

    #[test]
    fn test_ellipsoid() {
        let e = WGS84_64;
        assert_eq!(e.semi_major_axis(), WGS84_A_64);
        assert_eq!(e.semi_minor_axis(), WGS84_B_64);

        let lle = LLE {
            lat: Rad::new(0.0),
            lng: Rad::new(0.0),
            height: Meters::new(0.0),
        };
        let xyz = lle.to_xyz(e);
        assert_eq!(xyz.x.val(), 6378137.0);
        assert_eq!(xyz.y.val(), 0.0);
        assert_eq!(xyz.z.val(), 0.0);

        let lle = xyz.to_lle(e);
        assert_eq!(lle.lat, Rad::new(0.0));
        assert_eq!(lle.lng, Rad::new(0.0));
        assert_eq!(lle.height, Meters::new(0.0));

        let lle = LLE {
            lat: Deg::new(34.00000048),
            lng: Deg::new(-117.3335693),
            height: Meters::new(251.702),
        };
        let xyz = lle.rad().to_xyz(e);
        assert!((-2430601.8 - xyz.x.val()).abs() < 0.1, "x: {}", xyz.x.val());
        assert!((-4702442.7 - xyz.y.val()).abs() < 0.1, "y: {}", xyz.y.val());
        assert!((3546587.4 - xyz.z.val()).abs() < 0.1, "z: {}", xyz.z.val());
    }

    #[test]
    fn web_mercator_matches_epsg_3857_and_round_trips() {
        // The EPSG:3857 bounds: ±180° spans ±20,037,508.34 m, and the square
        // world's edge of latitude, ±85.0511°, sits at the same northing.
        let (x, y) = WGS84_64.to_web_mercator(180.0, 85.051_128_779_806_59);
        assert_abs_diff_eq!(x, 20_037_508.342_789_244, epsilon = 1e-6);
        assert_abs_diff_eq!(y, 20_037_508.342_789_244, epsilon = 1e-3);
        assert_abs_diff_eq!(WGS84_64.web_mercator_world_width(), 2.0 * x, epsilon = 1e-6);

        for (lng, lat) in [(0.0, 0.0), (139.7, 35.7), (-0.13, 51.5), (200.0, -60.0)] {
            let (x, y) = WGS84_64.to_web_mercator(lng, lat);
            let (lng2, lat2) = WGS84_64.from_web_mercator(x, y);
            assert_abs_diff_eq!(lng2, lng, epsilon = 1e-9);
            assert_abs_diff_eq!(lat2, lat, epsilon = 1e-9);
        }
    }

    #[test]
    fn test_height() {
        let lle = WGS84_32.xyz_to_lle(XYZ {
            x: Meters::new(-3959344.115631663),
            y: Meters::new(3_351_691.3),
            z: Meters::new(3_699_403.3),
        });
        let lng = lle.lng;
        let lat = lle.lat;
        let height = lle.height;

        // Calculated by Cesium
        let expected = (2.439_118_4, 0.622_666_8, 581.0);

        assert_abs_diff_eq!(lng.val(), expected.0, epsilon = 0.0001);
        assert_abs_diff_eq!(lat.val(), expected.1, epsilon = 0.0001);
        assert_abs_diff_eq!(height.val(), expected.2, epsilon = 0.5);
    }

    #[test]
    fn it_should_scale_coordinates_to_geodetic_surface() {
        // X
        let expected = Vec3::new(1.0, 0.0, 0.0);
        let p = Vec3::new(9.0, 0.0, 0.0);
        assert_abs_diff_eq!(
            AbsDiffEqVec3(UNIT_SPHERE_64.scale_to_geodetic_surface(p).unwrap()),
            AbsDiffEqVec3(expected),
            epsilon = Vec3::new(0.00001, 0.00001, 0.00001)
        );
        // Y
        let expected = Vec3::new(0.0, 1.0, 0.0);
        let p = Vec3::new(0.0, 8.0, 0.0);
        assert_abs_diff_eq!(
            AbsDiffEqVec3(UNIT_SPHERE_64.scale_to_geodetic_surface(p).unwrap()),
            AbsDiffEqVec3(expected),
            epsilon = Vec3::new(0.00001, 0.00001, 0.00001)
        );
        // Z
        let expected = Vec3::new(0.0, 0.0, 1.0);
        let p = Vec3::new(0.0, 0.0, 8.0);
        assert_abs_diff_eq!(
            AbsDiffEqVec3(UNIT_SPHERE_64.scale_to_geodetic_surface(p).unwrap()),
            AbsDiffEqVec3(expected),
            epsilon = Vec3::new(0.00001, 0.00001, 0.00001)
        );
        // XYZ
        let expected = Vec3::new(0.45584232, 0.5698029, 0.68376344);
        let p = Vec3::new(4.0, 5.0, 6.0);
        assert_abs_diff_eq!(
            AbsDiffEqVec3(UNIT_SPHERE_64.scale_to_geodetic_surface(p).unwrap()),
            AbsDiffEqVec3(expected),
            epsilon = Vec3::new(0.00001, 0.00001, 0.00001)
        );
    }
}
