use navara_core::{Ellipsoid, LLE, Meters, xyz_to_vec3};
use navara_math::{EPSILON10, Vec3};
use radians::Radians;

/// Whether two positions are one, as Cesium's `Cartesian3.equalsEpsilon` with
/// `EPSILON10` as both the relative and the absolute epsilon of each component.
fn equals_epsilon10(a: Vec3, b: Vec3) -> bool {
    let equal = |l: f64, r: f64| {
        let diff = (l - r).abs();
        diff <= EPSILON10 || diff <= EPSILON10 * l.abs().max(r.abs())
    };
    equal(a.x, b.x) && equal(a.y, b.y) && equal(a.z, b.z)
}

/// The positions without each one equal to the last one kept, and with
/// `wrap_around` also without the last one when it equals the first (a ring's
/// closing duplicate). A position met again later is kept: a ring may pass
/// through one vertex twice.
// Ref: https://github.com/CesiumGS/cesium/blob/6c2e520420b95bcb6c8eba0f02c76347cee1dd4b/packages/engine/Source/Core/arrayRemoveDuplicates.js
pub fn remove_adjacent_duplicates(positions: &[Vec3], wrap_around: bool) -> Vec<Vec3> {
    let mut kept: Vec<Vec3> = Vec::with_capacity(positions.len());
    for &position in positions {
        if kept
            .last()
            .is_none_or(|&last| !equals_epsilon10(last, position))
        {
            kept.push(position);
        }
    }
    if let [first, .., last] = positions
        && wrap_around
        && equals_epsilon10(*first, *last)
    {
        kept.pop();
    }
    kept
}

pub fn append_flatten_vec3(a: &mut Vec<f64>, b: &Vec3) {
    a.append(&mut b.to_array().to_vec());
}

pub fn append_flatten_vec3_with_index(a: &mut [f32], b: &Vec3, i: usize) {
    a[i] = b.x as f32;
    a[i + 1] = b.y as f32;
    a[i + 2] = b.z as f32;
}

pub fn unpack_flatten_vec3(v: &[f64], i: usize) -> Vec3 {
    Vec3::new(v[i], v[i + 1], v[i + 2])
}

pub fn unpack_flatten_vec3_from_f32(v: &[f32], i: usize) -> Vec3 {
    Vec3::new(v[i] as f64, v[i + 1] as f64, v[i + 2] as f64)
}

pub fn get_position(ellipsoid: Ellipsoid<f64>, cart: &LLE<f64, Radians>, height: f64) -> Vec3 {
    let mut cart = *cart;
    cart.height = Meters::new(height);
    xyz_to_vec3(cart.to_xyz(ellipsoid))
}

pub fn direction(a: Vec3, b: Vec3) -> Vec3 {
    (a - b).normalize()
}

pub fn tangent_direction(a: Vec3, b: Vec3, up: Vec3) -> Vec3 {
    up.cross(direction(a, b).cross(up).normalize())
}

#[cfg(test)]
mod test {
    use navara_math::{EPSILON10, Vec3};

    use super::remove_adjacent_duplicates;

    // standard: Cesium arrayRemoveDuplicates with Cartesian3.equalsEpsilon, its own spec's vectors
    // ref: https://github.com/CesiumGS/cesium/blob/6c2e520420b95bcb6c8eba0f02c76347cee1dd4b/packages/engine/Specs/Core/arrayRemoveDuplicatesSpec.js

    fn v(x: f64, y: f64, z: f64) -> Vec3 {
        Vec3::new(x, y, z)
    }

    #[test]
    fn keeps_positions_without_duplicates() {
        assert_eq!(remove_adjacent_duplicates(&[], false), vec![]);
        assert_eq!(
            remove_adjacent_duplicates(&[Vec3::ZERO], true),
            vec![Vec3::ZERO]
        );
        let positions = [Vec3::ZERO, Vec3::X, Vec3::Y, Vec3::Z];
        for wrap_around in [false, true] {
            assert_eq!(
                remove_adjacent_duplicates(&positions, wrap_around),
                positions
            );
        }
    }

    #[test]
    fn removes_adjacent_duplicates_only() {
        let (a, b, c) = (v(1., 1., 1.), v(2., 2., 2.), v(3., 3., 3.));
        assert_eq!(
            remove_adjacent_duplicates(&[a, a, a, a, b, c, c], false),
            vec![a, b, c]
        );
        assert_eq!(
            remove_adjacent_duplicates(&[a, a, a, a, b, a, c, c], false),
            vec![a, b, a, c]
        );
    }

    #[test]
    fn removes_positions_within_epsilon10() {
        assert_eq!(
            remove_adjacent_duplicates(
                &[v(1., 1., 1.), v(1., 2., 3.), v(1., 2., 3. + EPSILON10)],
                false
            ),
            vec![v(1., 1., 1.), v(1., 2., 3.)]
        );
        assert_eq!(
            remove_adjacent_duplicates(
                &[v(0., 0., 1e6), v(0., 0., 3e6), v(0., 0., 3_000_000.000_2)],
                false
            ),
            vec![v(0., 0., 1e6), v(0., 0., 3e6)]
        );
        // Only the absolute epsilon holds this close to zero.
        let near_zero = v(0., 0., 0.5 * EPSILON10);
        assert_eq!(
            remove_adjacent_duplicates(&[Vec3::ZERO, near_zero, Vec3::Z], false),
            vec![Vec3::ZERO, Vec3::Z]
        );
    }

    #[test]
    fn compares_with_the_last_position_kept() {
        let step = 0.8 * EPSILON10;
        let positions = [0., 1., 2., 3.].map(|i| v(0., 0., 1. + i * step));
        assert_eq!(
            remove_adjacent_duplicates(&positions, false),
            vec![positions[0], positions[2]]
        );
    }

    #[test]
    fn wrap_around_removes_the_closing_duplicate() {
        let (a, b, c) = (v(1., 1., 1.), v(2., 2., 2.), v(3., 3., 3.));
        assert_eq!(
            remove_adjacent_duplicates(&[a, b, c, a], false),
            vec![a, b, c, a]
        );
        assert_eq!(
            remove_adjacent_duplicates(&[a, b, c, a], true),
            vec![a, b, c]
        );
        assert_eq!(
            remove_adjacent_duplicates(&[a, a, b, b, c, a, a], true),
            vec![a, b, c]
        );
    }
}
