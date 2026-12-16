//! The surface zoom, tilt and rotation measure to where the frontend
//! measured nothing at the center of the view: the ground under the camera
//! ([`CameraGround`]), not the ellipsoid, also over terrain below the
//! ellipsoid (the sea floor); and camera events that place the camera below
//! the ellipsoid while a terrain layer exists.

use super::collision::{Ground, RIDGE_LNG, height, rig_over, set_camera};
use super::*;

/// A sea floor 3,500 m below the ellipsoid, as in the Nankai Trough.
const SEA_FLOOR: f64 = -3500.;
const TOKYO_BAY: (f64, f64) = (139.841, 35.5718);

/// `setCamera` over Tokyo Bay at heading -70° and `pitch`, `height` meters
/// above the ellipsoid (below it too): as a camera 1 km from a target it
/// looks at, which a camera event places below the ellipsoid.
fn camera_at(lng: f64, height: f64, pitch: f64) -> CameraEvent {
    let distance = 1000.;
    CameraEvent::Change {
        position: Some(Vec3::new(
            lng,
            TOKYO_BAY.1,
            height + distance * pitch.to_radians().sin(),
        )),
        orientation: Some(CameraOrientation {
            heading: Some(-70.),
            pitch: Some(pitch),
            roll: Some(0.),
        }),
        distance: Some(distance),
    }
}

/// A camera about `above` meters over level ground at `ground`, at `pitch`,
/// with collision detection `on` or off.
fn over(ground: f64, above: f64, pitch: f64, on: bool) -> ZoomRig {
    let mut rig = rig_over(
        Ground::Flat(ground),
        camera_at(TOKYO_BAY.0, ground + above, pitch),
    );
    rig.controller().enable_collision_detection = on;
    rig.frame(1000. / 60.);
    rig
}

/// Distance along the view ray of `camera`, looking down, to level ground
/// `ground` meters above the ellipsoid within a few hundred meters (the
/// Earth's curvature lowers ground 100 m away by less than a millimeter).
fn ahead_to(camera: &Transform, ground: f64) -> f64 {
    let lle = vec3_to_xyz(camera.translation).to_lle(WGS84_64);
    let up = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_lle(lle));
    let down = -camera.forward().dot(up);
    let above = lle.height.val() - ground;
    assert!(
        down > 0. && above > 0.,
        "the camera does not look down at the ground"
    );
    above / down
}

/// A notch of deltaY 100 moves the camera by [`ZOOM_REFERENCE_FRACTION`] of
/// `distance` (within 0.1%).
fn assert_notch_of(moved: f64, distance: f64, context: &str) {
    let expected = ZOOM_REFERENCE_FRACTION * distance;
    assert!(
        (moved.abs() - expected).abs() < 1e-3 * expected,
        "{context}: moved {moved} m, expected {expected} m for a distance of {distance} m"
    );
}

fn collision(on: bool) -> &'static str {
    if on { "collision on" } else { "collision off" }
}

/// Looking up from 50 m above the sea floor (3,450 m below the ellipsoid),
/// with nothing measured ahead, a zoom-in scales with the height above the
/// floor, which it moves away from: it moved 28.6% of the depth below the
/// ellipsoid (987 m).
#[test]
fn a_zoom_looking_up_over_the_sea_floor_scales_with_the_height_above_it() {
    for on in [true, false] {
        let mut rig = over(SEA_FLOOR, 50., 20., on);
        let above = height(&rig.camera()) - SEA_FLOOR;
        rig.send_zoom_point(None);
        let (before, after) = rig.wheel(-100., 60.);
        assert_notch_of(moved_forward(&before, &after), above, collision(on));
    }
}

/// Spec change (#1105 scaled it by the height above the ellipsoid, 1,700 m):
/// looking up from 50 m above land 1,650 m above the ellipsoid, with
/// nothing measured ahead, a zoom-in scales with the height above the
/// ground.
#[test]
fn a_zoom_looking_up_over_land_scales_with_the_height_above_the_ground() {
    for on in [true, false] {
        let mut rig = over(1650., 50., 20., on);
        let above = height(&rig.camera()) - 1650.;
        rig.send_zoom_point(None);
        let (before, after) = rig.wheel(-100., 60.);
        assert_notch_of(moved_forward(&before, &after), above, collision(on));
    }
}

/// Spec change (it kept the near plane distance from the ground below and
/// did not move): looking up from the near plane distance above the sea
/// floor, where collision detection keeps the camera, with nothing measured
/// ahead, a zoom-in moves away from the floor as far as from 10 m above it.
#[test]
fn a_zoom_looking_up_from_the_near_plane_above_the_ground_moves() {
    for on in [true, false] {
        let mut rig = over(SEA_FLOOR, 1., 20., on);
        let above = height(&rig.camera()) - SEA_FLOOR;
        assert!(
            (above - rig.near()).abs() < 0.1,
            "the camera is {above} m up"
        );
        rig.send_zoom_point(None);
        let (before, after) = rig.wheel(-100., 60.);
        let moved = moved_forward(&before, &after);
        assert!(
            moved >= 2.86,
            "{}: a notch moved the camera {moved} m",
            collision(on)
        );
        assert_notch_of(moved, PASS_THROUGH_MIN_DISTANCE, collision(on));
    }
}

/// Looking down at the sea floor from 50 m above it, with nothing measured
/// (a hole while tiles load), a zoom-out scales with the distance along the
/// view ray to the floor: it moved 28.6% of the distance back along the
/// view ray to the ellipsoid above (1.5 km).
#[test]
fn a_zoom_with_nothing_measured_over_the_sea_floor_scales_with_the_floor_ahead() {
    for on in [true, false] {
        let mut rig = over(SEA_FLOOR, 50., -41., on);
        let camera = rig.camera();
        rig.send_zoom_point(None);
        let (before, after) = rig.wheel(100., 60.);
        assert_notch_of(
            moved_forward(&before, &after),
            ahead_to(&camera, SEA_FLOOR),
            collision(on),
        );
    }
}

/// With collision detection, a camera 3 m above the sea floor is not below
/// the surface: a zoom with nothing measured moves without the 10 m least
/// step of a camera below it.
#[test]
fn with_collision_detection_a_camera_near_the_sea_floor_zooms_without_the_least_step() {
    let mut rig = over(SEA_FLOOR, 3., -41., true);
    let camera = rig.camera();
    let ahead = ahead_to(&camera, SEA_FLOOR);
    assert!(ahead < PASS_THROUGH_MIN_DISTANCE);
    rig.send_zoom_point(None);
    let (before, after) = rig.wheel(100., 60.);
    assert_notch_of(moved_forward(&before, &after), ahead, "zoom-out");
}

/// `rotateAroundAxis` without an axis, 50 m above the sea floor, turns
/// about the point of the floor at the center of the view: it turned about
/// a point 5.3 km ahead, 3.4 km under the floor.
#[test]
fn a_rotation_over_the_sea_floor_turns_about_the_floor_ahead() {
    for on in [true, false] {
        let mut rig = over(SEA_FLOOR, 50., -41., on);
        let camera = rig.camera();
        rig.rotate_around_center(0.01);
        let pivot = rig.orbit().fixed_rotation_pivot.expect("no pivot");
        let distance = (pivot - camera.translation).length();
        let expected = ahead_to(&camera, SEA_FLOOR);
        assert!(
            (distance - expected).abs() < 1e-3 * expected,
            "{}: turned about a point {distance} m away, expected {expected} m",
            collision(on)
        );
        assert!(
            (height(&Transform::from_translation(pivot)) - SEA_FLOOR).abs() < 0.01,
            "{}: the pivot is not on the floor",
            collision(on)
        );
    }
}

/// A tilt that measured nothing (a hole while tiles load), 50 m above the
/// sea floor, takes the point of the floor ahead as its pivot: it took one
/// 5.3 km ahead, 3.4 km under the floor.
#[test]
fn a_tilt_with_nothing_measured_over_the_sea_floor_turns_about_the_floor_ahead() {
    for on in [true, false] {
        let mut rig = over(SEA_FLOOR, 50., -41., on);
        let camera = rig.camera();
        rig.send_point(None);
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(MouseButton::Right);
        rig.app.world_mut().write_message(MouseMotion {
            delta: [0., 1.].into(),
        });
        rig.frame(1000. / 60.);
        let (point, distance) = rig.controller().gesture_anchor.expect("no pivot");
        let expected = ahead_to(&camera, SEA_FLOOR);
        assert!(
            (distance - expected).abs() < 1e-3 * expected,
            "{}: took a pivot {distance} m away, expected {expected} m",
            collision(on)
        );
        assert!(
            (height(&Transform::from_translation(point)) - SEA_FLOOR).abs() < 0.1,
            "{}: the pivot is not on the floor",
            collision(on)
        );
    }
}

/// A tilt that measured nothing from just above the sea floor turns about
/// the floor point on the view ray, nearer than twice the near plane.
#[test]
fn a_tilt_with_nothing_measured_just_above_the_sea_floor_turns_about_the_floor() {
    let mut rig = over(SEA_FLOOR, 1.2, -41., false);
    let camera = rig.camera();
    rig.send_point(None);
    rig.app
        .world_mut()
        .resource_mut::<ButtonInput<MouseButton>>()
        .press(MouseButton::Right);
    rig.app.world_mut().write_message(MouseMotion {
        delta: [0., 1.].into(),
    });
    rig.frame(1000. / 60.);
    let (point, _) = rig.controller().gesture_anchor.expect("no pivot");
    let along = (point - camera.translation).dot(camera.forward());
    let expected = ahead_to(&camera, SEA_FLOOR);
    assert!(expected < 2. * rig.near());
    assert!(
        (along - expected).abs() < 0.02,
        "took a pivot {along} m along the view ray, expected {expected} m"
    );
}

/// The ground measured stays the ground under the camera while the camera
/// stands within 10 m sideways of where it was measured, however far it
/// moved up or down; farther (a programmatic move in the frame), it is
/// unknown, however high above the ground it was measured from.
#[test]
fn the_ground_measured_holds_within_ten_meters_sideways() {
    let at = CRS::Geographic.to_vec3(
        WGS84_64,
        Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, SEA_FLOOR + 5000.),
        0.,
    );
    let lle = vec3_to_xyz(at).to_lle(WGS84_64);
    let up = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_lle(lle));
    let east = Vec3::Z.cross(up).normalize();
    let ground = CameraGround {
        height: Some(SEA_FLOOR),
        at,
    };
    let under = |ground: CameraGround, offset: Vec3| {
        super::super::ground_under(&ground, &Transform::from_translation(at + offset))
    };
    assert_eq!(under(ground, up * 1000.), Some(SEA_FLOOR));
    assert_eq!(under(ground, -up * 4000.), Some(SEA_FLOOR));
    assert_eq!(under(ground, east * 9.), Some(SEA_FLOOR));
    assert_eq!(under(ground, east * 11.), None);
    assert_eq!(under(ground, east * 4500.), None);
    assert_eq!(under(CameraGround::default(), Vec3::ZERO), None);
}

/// A `setCamera` 4.5 km sideways, from 5,000 m above the sea floor onto
/// 100 m above the ridge's crest, with a wheel notch with nothing measured in
/// the same frame: the ground left behind, 5 km below the camera it was
/// measured from, does not scale the zoom (it moved 2,225 m); the ellipsoid
/// stands in until the ground under the new place is measured.
#[test]
fn a_jump_from_high_above_the_ground_does_not_keep_the_ground_left_behind() {
    let start = set_camera(RIDGE_LNG + 0.05, SEA_FLOOR + 5000., -41.);
    let jump = set_camera(RIDGE_LNG, 1600., -41.);
    let mut placed_rig = rig_over(SEA_RIDGE, start);
    placed_rig.controller().enable_collision_detection = false;
    placed_rig.frame(1000. / 60.);
    placed_rig.app.world_mut().write_message(jump);
    placed_rig.frame(1000. / 60.);
    let placed = placed_rig.camera();

    let mut rig = rig_over(SEA_RIDGE, start);
    rig.controller().enable_collision_detection = false;
    rig.frame(1000. / 60.);
    rig.app.world_mut().write_message(jump);
    rig.send_zoom_point(None);
    rig.send_wheel(-100.);
    rig.frame(1000. / 60.);
    let step = {
        let mut inertias = rig.app.world_mut().query::<&CameraInertia>();
        inertias.single(rig.app.world()).expect("one camera").zoom
    };
    let near = rig.near();
    let (to_ellipsoid, _) =
        line_raised_ellipsoid_crossings(placed.translation, placed.forward(), 0.)
            .expect("the view ray misses the ellipsoid");
    let expected = ZOOM_REFERENCE_FRACTION * (to_ellipsoid - near);
    assert!(
        (step.abs() - expected).abs() < 1e-3 * expected,
        "the zoom in the frame of the jump stepped {step} m, expected {expected} m (the ellipsoid)"
    );
}

/// The non-finite heights a camera event can carry.
const NON_FINITE: [FloatType; 3] = [FloatType::NAN, FloatType::INFINITY, FloatType::NEG_INFINITY];

/// Plays `event` on a camera over the sea floor, with a terrain layer or
/// without, for `frames` frames, and asserts that every frame places the
/// camera 1 m above the ellipsoid.
fn assert_each_frame_a_meter_above_the_ellipsoid(name: &str, event: CameraEvent, frames: usize) {
    for terrain in [false, true] {
        let mut rig = rig_over(
            Ground::Flat(SEA_FLOOR),
            set_camera(TOKYO_BAY.0, 2000., -41.),
        );
        rig.controller().has_terrain = terrain;
        rig.controller().enable_collision_detection = false;
        rig.frame(1000. / 60.);
        rig.app.world_mut().write_message(event);
        for frame in 0..frames {
            rig.frame(1000. / 60.);
            let camera = rig.camera();
            assert!(
                camera.translation.is_finite() && (height(&camera) - 1.).abs() < 1e-6,
                "{name}, terrain layer {terrain}, frame {frame}: the camera stands at {:?}",
                camera.translation
            );
        }
    }
}

fn non_finite_events(distance: Option<FloatType>) -> Vec<(String, CameraEvent, usize)> {
    let orientation = Some(CameraOrientation {
        heading: Some(-70.),
        pitch: Some(-41.),
        roll: Some(0.),
    });
    let fly_to = |position, duration| CameraEvent::FlyTo {
        position,
        orientation,
        duration: Some(duration),
        max_height: None,
        distance,
        easing: None,
        id: 1,
    };
    NON_FINITE
        .iter()
        .flat_map(|height| {
            let position = Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, *height));
            [
                (
                    format!("setCamera to {height}"),
                    CameraEvent::Change {
                        position,
                        orientation,
                        distance,
                    },
                    1,
                ),
                (
                    format!("an instant flyTo to {height}"),
                    fly_to(position, 0.),
                    1,
                ),
                (format!("a flight to {height}"), fly_to(position, 500.), 40),
            ]
        })
        .collect()
}

/// A non-finite height (NaN or ±infinity) in `setCamera`, an instant
/// `flyTo` and a flight places the camera 1 m above the ellipsoid, in every
/// frame of the flight from the first on (its height is non-finite at every
/// t), with and without a terrain layer: with one, a NaN left the camera at
/// NaN (a debug build panicked).
#[test]
fn a_non_finite_height_places_the_camera_a_meter_above_the_ellipsoid() {
    for (name, event, frames) in non_finite_events(None) {
        assert_each_frame_a_meter_above_the_ellipsoid(&name, event, frames);
    }
}

/// A non-finite height with `distance` (a target point the camera is placed
/// a distance from) ignores the distance: the camera stands 1 m above the
/// ellipsoid, as without `distance`, for `setCamera`, an instant `flyTo` and
/// every frame of a flight from the first on, with and without a terrain
/// layer. A NaN made the target NaN (a debug build panicked).
#[test]
fn a_non_finite_height_with_a_distance_places_the_camera_a_meter_above_the_ellipsoid() {
    for (name, event, frames) in non_finite_events(Some(1000.)) {
        assert_each_frame_a_meter_above_the_ellipsoid(&name, event, frames);
    }
}

/// A `setCamera` in the frame of a wheel notch with nothing measured, 50 m
/// above the sea floor looking up: one 9 m sideways keeps the ground
/// measured before it (the zoom scales with the 50 m above it), one 11 m
/// sideways does not (the ellipsoid, 3,450 m above, stands in).
#[test]
fn a_set_camera_within_ten_meters_sideways_keeps_the_ground() {
    // Meters east per degree of longitude at Tokyo Bay.
    let meters_per_degree = 90_560.;
    let step_after = |sideways: f64| {
        let mut rig = over(SEA_FLOOR, 50., 20., true);
        let camera = rig.camera();
        rig.app.world_mut().write_message(camera_at(
            TOKYO_BAY.0 + sideways / meters_per_degree,
            height(&camera),
            20.,
        ));
        rig.send_zoom_point(None);
        rig.send_wheel(-100.);
        rig.frame(1000. / 60.);
        let mut inertias = rig.app.world_mut().query::<&CameraInertia>();
        inertias.single(rig.app.world()).expect("one camera").zoom
    };
    let kept = step_after(9.);
    assert!(
        (kept.abs() - ZOOM_REFERENCE_FRACTION * 50.).abs() < 0.5,
        "9 m sideways: a step of {kept} m"
    );
    let dropped = step_after(11.);
    assert!(
        (dropped.abs() - ZOOM_REFERENCE_FRACTION * 3450.).abs() < 5.,
        "11 m sideways: a step of {dropped} m"
    );
}

/// Looking past the ground with a surface measured ahead (a facade 300 m
/// ahead, 5 degrees up, 50 m above land 1,650 m above the ellipsoid), a
/// zoom-out moves the camera back and down by its share of the nearer of
/// that surface and the ground straight down: 50 m, not the 1,700 m down
/// to the ellipsoid.
#[test]
fn a_zoom_out_looking_past_the_ground_is_bounded_by_the_ground_below() {
    for on in [true, false] {
        let mut rig = rig_over(Ground::Flat(1650.), set_camera(TOKYO_BAY.0, 1700., 5.));
        rig.controller().enable_collision_detection = on;
        rig.frame(1000. / 60.);
        let camera = rig.camera();
        let down = height(&camera) - 1650.;
        rig.send_zoom_point(Some(camera.translation + camera.forward() * 300.));
        let (before, after) = rig.wheel(100., 60.);
        assert_notch_of(moved_forward(&before, &after), down, collision(on));
    }
}

/// With collision detection, the camera shown counts, not the pose asked
/// for under it: `rotateAroundAxis` of a camera asked for 30 m under the
/// sea floor and shown the near plane distance above it turns about a point
/// as far along the view ray as the floor lies ahead of the camera shown.
/// It turned about the mirror of the ellipsoid above, 5.4 km ahead.
#[test]
fn a_lifted_camera_turns_about_the_floor_ahead_of_the_camera_shown() {
    let mut rig = over(SEA_FLOOR, -30., -41., true);
    let shown = rig.camera();
    let asked = rig.controller().lift_frame.expect("no lift").asked;
    assert!(
        height(&asked) < SEA_FLOOR - 29.,
        "the pose asked for is not under the floor"
    );
    rig.rotate_around_center(0.01);
    let pivot = rig.orbit().fixed_rotation_pivot.expect("no pivot");
    let distance = (pivot - asked.translation).length();
    let expected = ahead_to(&shown, SEA_FLOOR);
    assert!(
        (distance - expected).abs() < 0.02,
        "turned about a point {distance} m along the view ray, expected {expected} m"
    );
}

/// The ridge rising 5 km from the sea floor to 1,500 m above the ellipsoid
/// at [`RIDGE_LNG`].
const SEA_RIDGE: Ground = Ground::Ridge {
    base: SEA_FLOOR,
    height: 5000.,
};

/// A camera 100 m above the ridge's crest looking up, then `setCamera` 50 m
/// above the sea floor 4.5 km east, still looking up; with `wheel_in_frame`,
/// a wheel notch with nothing measured arrives in the frame of the jump.
/// Returns the rig and the camera the jump placed (from a rig without the
/// wheel).
fn jump_off_the_ridge(wheel_in_frame: bool) -> (ZoomRig, Transform) {
    let start = set_camera(RIDGE_LNG, 1600., 20.);
    let jump = camera_at(RIDGE_LNG + 0.05, SEA_FLOOR + 50., 20.);
    let mut placed = rig_over(SEA_RIDGE, start);
    placed.app.world_mut().write_message(jump);
    placed.frame(1000. / 60.);
    let mut rig = rig_over(SEA_RIDGE, start);
    rig.app.world_mut().write_message(jump);
    if wheel_in_frame {
        rig.send_zoom_point(None);
        rig.send_wheel(-100.);
    }
    rig.frame(1000. / 60.);
    (rig, placed.camera())
}

/// A wheel notch in the frame of a jump away from where the ground was
/// measured does not scale with that ground (1,500 m up on the ridge's
/// crest), which no longer lies under the camera: the ellipsoid stands in
/// for the ground until the ground under the new place is measured.
#[test]
fn a_zoom_in_the_frame_of_a_jump_ignores_the_ground_left_behind() {
    let (mut rig, placed) = jump_off_the_ridge(true);
    for _ in 0..20 {
        rig.frame(1000. / 60.);
    }
    let depth = -height(&placed);
    assert_notch_of(
        moved_forward(&placed, &rig.camera()),
        depth,
        "the frame of the jump",
    );
}

/// A wheel notch the frame after a jump scales with the ground measured
/// under the new place.
#[test]
fn a_zoom_the_frame_after_a_jump_scales_with_the_ground_there() {
    let (mut rig, placed) = jump_off_the_ridge(false);
    rig.send_zoom_point(None);
    let (before, after) = rig.wheel(-100., 60.);
    assert!((before.translation - placed.translation).length() < 1e-6);
    assert_notch_of(
        moved_forward(&before, &after),
        height(&placed) - SEA_FLOOR,
        "the frame after the jump",
    );
}

/// A rig over the sea floor with a terrain layer, collision detection `on`
/// or off, and the camera 2 km above the ellipsoid.
fn with_terrain_layer(on: bool) -> ZoomRig {
    let mut rig = rig_over(Ground::Flat(SEA_FLOOR), camera_at(TOKYO_BAY.0, 2000., -90.));
    rig.controller().has_terrain = true;
    rig.controller().enable_collision_detection = on;
    rig.frame(1000. / 60.);
    rig
}

fn straight_down_at(height: f64) -> CameraEvent {
    CameraEvent::Change {
        position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, height)),
        orientation: Some(CameraOrientation {
            heading: Some(0.),
            pitch: Some(-90.),
            roll: Some(0.),
        }),
        distance: None,
    }
}

fn fly_to(height: f64, duration: f64) -> CameraEvent {
    CameraEvent::FlyTo {
        position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, height)),
        orientation: Some(CameraOrientation {
            heading: Some(0.),
            pitch: Some(-90.),
            roll: Some(0.),
        }),
        duration: Some(duration),
        max_height: None,
        distance: None,
        easing: None,
        id: 1,
    }
}

/// While a terrain layer exists, `setCamera`, an instant `flyTo` and a
/// flight place the camera at a height below the ellipsoid (above the sea
/// floor) as asked, with collision detection on and off: they placed it
/// 1 m above the ellipsoid.
#[test]
fn a_camera_event_below_the_ellipsoid_keeps_its_height_with_a_terrain_layer() {
    for on in [true, false] {
        for (name, event, frames) in [
            ("setCamera", straight_down_at(-1000.), 1),
            ("an instant flyTo", fly_to(-1000., 0.), 1),
            ("a flight", fly_to(-1000., 500.), 40),
        ] {
            let mut rig = with_terrain_layer(on);
            rig.app.world_mut().write_message(event);
            for _ in 0..frames {
                rig.frame(1000. / 60.);
            }
            let got = height(&rig.camera());
            assert!(
                (got + 1000.).abs() < 1e-6,
                "{name}, {}: the camera stands at {got} m",
                collision(on)
            );
        }
    }
}

/// While a terrain layer exists, `flyTo` a point on the sea floor from
/// 500 m away places the camera 500 m from it along its view ray.
#[test]
fn a_flight_to_a_point_on_the_sea_floor_keeps_its_distance_with_a_terrain_layer() {
    let mut rig = with_terrain_layer(true);
    rig.app.world_mut().write_message(CameraEvent::FlyTo {
        position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, SEA_FLOOR)),
        orientation: Some(CameraOrientation {
            heading: Some(0.),
            pitch: Some(-25.),
            roll: Some(0.),
        }),
        duration: Some(0.),
        max_height: None,
        distance: Some(500.),
        easing: None,
        id: 1,
    });
    rig.frame(1000. / 60.);
    let target =
        CRS::Geographic.to_vec3(WGS84_64, Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, SEA_FLOOR), 0.);
    let distance = (rig.camera().translation - target).length();
    assert!(
        (distance - 500.).abs() < 1e-3,
        "{distance} m from the point"
    );
}

/// While a terrain layer exists, a flight from a camera below the
/// ellipsoid starts where the camera is (it jumped 2.5 km up to 1 m above
/// the ellipsoid in its first frame), and the camera read back
/// (`getCamera`) and set again (`setCamera`) stays where it is.
#[test]
fn a_camera_below_the_ellipsoid_stays_there_with_a_terrain_layer() {
    let below = |rig: &mut ZoomRig| {
        rig.app
            .world_mut()
            .write_message(camera_at(TOKYO_BAY.0, -2500., -41.));
        rig.frame(1000. / 60.);
        rig.camera()
    };

    let mut rig = with_terrain_layer(true);
    let start = below(&mut rig);
    rig.app.world_mut().write_message(CameraEvent::FlyTo {
        position: Some(Vec3::new(TOKYO_BAY.0 + 0.01, TOKYO_BAY.1, -2000.)),
        orientation: None,
        duration: Some(1000.),
        max_height: None,
        distance: None,
        easing: None,
        id: 1,
    });
    rig.frame(1000. / 60.);
    let first = height(&rig.camera());
    assert!(
        (first - height(&start)).abs() < 10.,
        "the flight's first frame stands at {first} m, the camera was at {} m",
        height(&start)
    );

    let mut rig = with_terrain_layer(true);
    let camera = below(&mut rig);
    let lle = vec3_to_xyz(camera.translation).to_lle(WGS84_64).deg();
    rig.app.world_mut().write_message(CameraEvent::Change {
        position: Some(Vec3::new(lle.lng.val(), lle.lat.val(), lle.height.val())),
        orientation: Some(CameraOrientation {
            heading: Some(get_heading(&camera)),
            pitch: Some(get_pitch(&camera)),
            roll: Some(get_roll(&camera)),
        }),
        distance: None,
    });
    rig.frame(1000. / 60.);
    let moved = (rig.camera().translation - camera.translation).length();
    assert!(moved < 1e-3, "the round trip moved the camera {moved} m");
}

/// Without a terrain layer, a camera event places the camera at least 1 m
/// above the ellipsoid.
#[test]
fn without_a_terrain_layer_a_camera_event_stays_above_the_ellipsoid() {
    for (name, event, frames) in [
        ("setCamera", straight_down_at(-1000.), 1),
        ("an instant flyTo", fly_to(-1000., 0.), 1),
        ("a flight", fly_to(-1000., 500.), 40),
    ] {
        let mut rig = ZoomRig::over_tokyo_bay(2000.);
        rig.app.world_mut().write_message(event);
        for _ in 0..frames {
            rig.frame(1000. / 60.);
        }
        let got = height(&rig.camera());
        assert!(
            (got - 1.).abs() < 1e-6,
            "{name}: the camera stands at {got} m"
        );
    }
}
