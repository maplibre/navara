//! Collision detection against a mocked ground: the camera systems in the
//! order `CameraPlugin` runs them, with [`mock_ground`] standing in for the
//! tile crate's terrain sampler in `CameraSet::Ground`.

use bevy_ecs::{
    change_detection::DetectChangesMut, resource::Resource, schedule::IntoScheduleConfigs,
};

use super::*;
use crate::{CameraGround, CameraSet, apply_lift, remove_lift};

/// The meridian (degrees) the mocked ridge runs along, about 540 m west of
/// the camera over Tokyo Bay.
pub(super) const RIDGE_LNG: f64 = 139.835;
/// How fast the ridge falls off to either side (meters).
const RIDGE_WIDTH: f64 = 200.;
/// Meters east-west per degree of longitude at the ridge's latitude.
const METERS_PER_LNG_DEGREE: f64 = 90_560.;

/// The loaded terrain the mocked sampler reports, in meters above the
/// ellipsoid as drawn.
#[derive(Resource, Clone, Copy, Debug, PartialEq)]
pub(super) enum Ground {
    /// No terrain tile with its own mesh there.
    Unknown,
    /// Level ground.
    Flat(f64),
    /// Level ground at `base` with a ridge `height` meters above it along
    /// [`RIDGE_LNG`].
    Ridge { base: f64, height: f64 },
}

impl Ground {
    /// The ground at `lng`, `lat` (degrees).
    pub(super) fn at(&self, lng: f64, _lat: f64) -> Option<f64> {
        match *self {
            Ground::Unknown => None,
            Ground::Flat(height) => Some(height),
            Ground::Ridge { base, height } => {
                let off = (lng - RIDGE_LNG) * METERS_PER_LNG_DEGREE / RIDGE_WIDTH;
                Some(base + height * (-off * off).exp())
            }
        }
    }

    /// The ground under `camera`.
    pub(super) fn under(&self, camera: &Transform) -> Option<f64> {
        let lle = vec3_to_xyz(camera.translation).to_lle(WGS84_64);
        self.at(lle.lng.deg().val(), lle.lat.deg().val())
    }
}

/// Stands for the tile crate's sampler: the ground of [`Ground`] at the
/// longitude and latitude of the pose asked for.
pub(super) fn mock_ground(
    ground: bevy_ecs::system::Res<Ground>,
    mut cameras: Query<(&Transform, &mut CameraGround), With<CameraMarker>>,
) {
    for (transform, mut camera_ground) in &mut cameras {
        camera_ground.set_if_neq(CameraGround {
            height: ground.under(transform),
            at: transform.translation,
        });
    }
}

/// A rig that runs the camera systems with collision detection over
/// `ground`, started at `camera`.
pub(super) fn rig_over(ground: Ground, camera: CameraEvent) -> ZoomRig {
    let mut app = ZoomRig::base_app();
    app.insert_resource(ground)
        .configure_sets(
            bevy_app::Update,
            (CameraSet::Update, CameraSet::Ground, CameraSet::Lift).chain(),
        )
        .add_systems(
            bevy_app::Update,
            (remove_lift, update, sync_flight_events)
                .chain()
                .in_set(CameraSet::Update),
        )
        .add_systems(bevy_app::Update, mock_ground.in_set(CameraSet::Ground))
        .add_systems(
            bevy_app::Update,
            (apply_lift, update_frustum).chain().in_set(CameraSet::Lift),
        );
    ZoomRig::start(app, camera)
}

/// The twin of a rig over `ground`: the camera systems without the lift,
/// with the same mocked ground, so that a zoom, a tilt or a rotation that
/// measured nothing scales with the same ground. It shows the pose asked
/// for.
pub(super) fn twin_over(ground: Ground, camera: CameraEvent) -> ZoomRig {
    let mut app = ZoomRig::base_app();
    app.insert_resource(ground)
        .configure_sets(
            bevy_app::Update,
            (CameraSet::Update, CameraSet::Ground, CameraSet::Lift).chain(),
        )
        .add_systems(
            bevy_app::Update,
            (update, sync_flight_events)
                .chain()
                .in_set(CameraSet::Update),
        )
        .add_systems(bevy_app::Update, mock_ground.in_set(CameraSet::Ground))
        .add_systems(bevy_app::Update, update_frustum.in_set(CameraSet::Lift));
    ZoomRig::start(app, camera)
}

/// `setCamera` to `height` meters above the ellipsoid over Tokyo Bay, at the
/// heading and pitch of [`ZoomRig::over_tokyo_bay_at`].
pub(super) fn set_camera(lng: f64, height: f64, pitch: f64) -> CameraEvent {
    CameraEvent::Change {
        position: Some(Vec3::new(lng, 35.5718, height)),
        orientation: Some(CameraOrientation {
            heading: Some(-70.),
            pitch: Some(pitch),
            roll: Some(0.),
        }),
        distance: None,
    }
}

/// The height of `camera` above the ellipsoid.
pub(super) fn height(camera: &Transform) -> f64 {
    vec3_to_xyz(camera.translation)
        .to_lle(WGS84_64)
        .height
        .val()
}

fn lng(camera: &Transform) -> f64 {
    vec3_to_xyz(camera.translation)
        .to_lle(WGS84_64)
        .lng
        .deg()
        .val()
}

/// When `Transform` of the camera last changed.
pub(super) fn transform_changed_at(rig: &mut ZoomRig) -> bevy_ecs::change_detection::Tick {
    let mut cameras = rig
        .app
        .world_mut()
        .query_filtered::<bevy_ecs::world::Ref<Transform>, With<CameraMarker>>();
    cameras
        .single(rig.app.world())
        .expect("one camera")
        .last_changed()
}

/// A camera 50 m above Tokyo Bay, looking 10° down toward the ridge, with
/// collision detection over `ground`, and its twin without the lift
/// ([`twin_over`]).
fn pair(ground: Ground) -> (ZoomRig, ZoomRig) {
    let start = set_camera(139.841, 50., -10.);
    (rig_over(ground, start), twin_over(ground, start))
}

/// Runs `step` on both rigs.
fn both(pair: &mut (ZoomRig, ZoomRig), step: impl Fn(&mut ZoomRig)) {
    step(&mut pair.0);
    step(&mut pair.1);
}

/// The camera with collision detection stands where its twin does, raised
/// only as far as `ground` needs: same longitude, latitude and orientation,
/// at the larger of the twin's height and the ground plus the near plane
/// distance.
fn assert_lifted_twin(pair: &mut (ZoomRig, ZoomRig), ground: Ground, context: &str) {
    let shown = pair.0.camera();
    let asked = pair.1.camera();
    let near = pair.0.near();
    let (s, a) = (
        vec3_to_xyz(shown.translation).to_lle(WGS84_64),
        vec3_to_xyz(asked.translation).to_lle(WGS84_64),
    );
    let floor = ground.under(&asked).map_or(<f64>::MIN, |g| g + near);
    let expected = a.height.val().max(floor);
    assert!(
        (s.lng.val() - a.lng.val()).abs() < 1e-12
            && (s.lat.val() - a.lat.val()).abs() < 1e-12
            // q and -q are the same rotation.
            && (shown.rotation.abs_diff_eq(asked.rotation, 1e-9)
                || shown.rotation.abs_diff_eq(-asked.rotation, 1e-9))
            && (s.height.val() - expected).abs() < 1e-6,
        "{context}: shown at {} m, the twin at {} m over ground {:?}",
        s.height.val(),
        a.height.val(),
        ground.under(&asked)
    );
}

const RIDGE: Ground = Ground::Ridge {
    base: 0.,
    height: 300.,
};

/// The press that starts a drag, with the point the frontend measures at
/// the center of the view: the level ground east of the ridge. A drag that
/// measured nothing scales with the height above the ground under the
/// camera, which rises toward the ridge.
fn press_on_the_ground(rig: &mut ZoomRig) {
    let camera = rig.camera();
    let point = view_ray_hit(&camera).map(|d| camera.translation + camera.forward() * d);
    rig.send_point(point);
}

/// A left drag at 50 m across a 300 m ridge rides over it, the near plane
/// distance above the ground, and comes back down to the drag's own height
/// once past it, through the drag and its inertia.
#[test]
fn a_drag_over_a_ridge_rides_over_it_and_comes_back_down() {
    let mut pair = pair(RIDGE);
    both(&mut pair, press_on_the_ground);
    let mut lifted = 0;
    for frame in 0..40 {
        both(&mut pair, |rig| {
            rig.drag(0.15);
        });
        assert_lifted_twin(&mut pair, RIDGE, &format!("drag frame {frame}"));
        lifted += usize::from(pair.0.controller().lift > 0.);
    }
    both(&mut pair, |rig| {
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .release(MouseButton::Left);
    });
    for frame in 0..60 {
        both(&mut pair, |rig| rig.frame(1000. / 60.));
        assert_lifted_twin(&mut pair, RIDGE, &format!("inertia frame {frame}"));
    }
    assert!(lifted > 5, "the drag never reached the ridge");
    assert!(
        lng(&pair.0.camera()) < RIDGE_LNG - 0.004,
        "the drag did not pass the ridge"
    );
    assert_eq!(pair.0.controller().lift, 0.);
}

/// `rotateAroundAxis` every frame (auto-rotation) carries the camera across
/// the ridge and back down, never ratcheting it up.
#[test]
fn auto_rotation_over_a_ridge_rides_over_it_and_comes_back_down() {
    let mut pair = pair(RIDGE);
    for frame in 0..60 {
        both(&mut pair, |rig| {
            rig.app
                .world_mut()
                .write_message(CameraEvent::RotateAroundAxis {
                    axis: Some(Vec3::Z),
                    angle: -4e-6,
                });
            rig.frame(1000. / 60.);
        });
        assert_lifted_twin(&mut pair, RIDGE, &format!("frame {frame}"));
    }
    assert!(lng(&pair.0.camera()) < RIDGE_LNG - 0.004);
}

/// A flight at 50 m through the ridge rides over it and lands where it was
/// asked to.
#[test]
fn a_flight_through_a_ridge_rides_over_it_and_lands_where_asked() {
    let mut pair = pair(RIDGE);
    both(&mut pair, |rig| {
        rig.app.world_mut().write_message(CameraEvent::FlyTo {
            position: Some(Vec3::new(139.829, 35.5718, 50.)),
            orientation: None,
            duration: Some(1000.),
            max_height: Some(50.),
            distance: None,
            easing: None,
            id: 1,
        });
    });
    for frame in 0..90 {
        both(&mut pair, |rig| rig.frame(1000. / 60.));
        assert_lifted_twin(&mut pair, RIDGE, &format!("frame {frame}"));
    }
    assert!((height(&pair.0.camera()) - 50.).abs() < 1e-6);
}

/// Follow mode, its camera 30 m above and 100 m south of a target that
/// moves across the ridge, rides over the ridge and keeps its offset.
#[test]
fn orbit_follow_over_a_ridge_keeps_its_offset() {
    let mut pair = pair(RIDGE);
    let target = |lng: f64| Some(Vec3::new(lng, 35.5718, 0.));
    both(&mut pair, |rig| {
        rig.app.world_mut().write_message(CameraEvent::Follow {
            enabled: true,
            target: target(139.841),
            offset: Some(Vec3::new(0., -100., 30.)),
        });
        rig.frame(1000. / 60.);
    });
    for frame in 0..60 {
        let lng = 139.841 - 0.0002 * f64::from(frame);
        both(&mut pair, |rig| {
            rig.app.world_mut().write_message(CameraEvent::Follow {
                enabled: true,
                target: target(lng),
                offset: None,
            });
            rig.frame(1000. / 60.);
        });
        assert_lifted_twin(&mut pair, RIDGE, &format!("frame {frame}"));
    }
}

/// A click in follow mode (a press carries a terrain sample) does not make
/// the lift the follow pose: past the ridge the camera keeps its offset.
/// It stayed 103 m higher for good.
#[test]
fn a_click_in_follow_mode_keeps_its_offset() {
    let mut pair = pair(RIDGE);
    let target = |lng: f64| Some(Vec3::new(lng, 35.5718, 0.));
    both(&mut pair, |rig| {
        rig.app.world_mut().write_message(CameraEvent::Follow {
            enabled: true,
            target: target(139.841),
            offset: Some(Vec3::new(0., -100., 30.)),
        });
        rig.frame(1000. / 60.);
    });
    let mut clicked = false;
    for frame in 0..60 {
        let lng = 139.841 - 0.0002 * f64::from(frame);
        if !clicked && pair.0.controller().lift > 100. {
            pair.0.send_point(None);
            clicked = true;
        }
        both(&mut pair, |rig| {
            rig.app.world_mut().write_message(CameraEvent::Follow {
                enabled: true,
                target: target(lng),
                offset: None,
            });
            rig.frame(1000. / 60.);
        });
        assert_lifted_twin(&mut pair, RIDGE, &format!("frame {frame}"));
    }
    assert!(clicked, "the follow camera was never lifted 100 m");
}

/// Switching collision detection off while follow mode's camera is
/// lifted over the ridge puts the camera at its follow pose in the next
/// frame, inside the ridge, and commits nothing into the offset: past the
/// ridge it keeps its offset.
#[test]
fn switching_collision_detection_off_in_follow_mode_puts_the_camera_at_its_offset() {
    let mut pair = pair(RIDGE);
    let target = |lng: f64| Some(Vec3::new(lng, 35.5718, 0.));
    both(&mut pair, |rig| {
        rig.app.world_mut().write_message(CameraEvent::Follow {
            enabled: true,
            target: target(139.841),
            offset: Some(Vec3::new(0., -100., 30.)),
        });
        rig.frame(1000. / 60.);
    });
    let mut switched = None;
    for frame in 0..60 {
        let lng = 139.841 - 0.0002 * f64::from(frame);
        if switched.is_none() && pair.0.controller().lift > 100. {
            switched = Some(height(&pair.0.camera()));
            both(&mut pair, |rig| {
                rig.controller().enable_collision_detection = false;
            });
        }
        both(&mut pair, |rig| {
            rig.app.world_mut().write_message(CameraEvent::Follow {
                enabled: true,
                target: target(lng),
                offset: None,
            });
            rig.frame(1000. / 60.);
        });
        if switched.is_some() {
            assert_eq!(
                pair.0.camera(),
                pair.1.camera(),
                "frame {frame}: switched off at {switched:?} m"
            );
            assert_eq!(pair.0.controller().lift, 0.);
        }
    }
    assert!(
        switched.is_some(),
        "the follow camera was never lifted 100 m"
    );
    assert!((height(&pair.0.camera()) - 30.).abs() < 1e-3);
}

/// A press during the inertia of a drag over the ridge (it carries a
/// terrain sample) makes the camera shown the pose asked for, and the
/// inertia goes on from there: the next frame asks for a pose within a
/// frame's move of the camera shown, not the pose under the ridge. It
/// asked for a pose 200 m below the camera shown again.
#[test]
fn a_press_during_inertia_commits_the_lift_the_inertia_goes_on_from() {
    let mut rig = rig_over(RIDGE, set_camera(139.841, 50., -10.));
    press_on_the_ground(&mut rig);
    let mut frames = 0;
    while rig.controller().lift < 150. && frames < 60 {
        rig.drag(0.15);
        frames += 1;
    }
    assert!(rig.controller().lift >= 150., "the drag never rose 150 m");
    rig.app
        .world_mut()
        .resource_mut::<ButtonInput<MouseButton>>()
        .release(MouseButton::Left);
    rig.frame(1000. / 60.);
    let shown = rig.camera();
    let lift = rig.controller().lift;
    assert!(lift > 100., "the coast is no longer lifted");
    rig.send_point(None);
    rig.frame(1000. / 60.);
    let after = rig.camera();
    let asked = height(&after) - rig.controller().lift;
    assert!(
        (asked - height(&shown)).abs() < 20.,
        "pressed at {} m shown ({lift} m lifted), the next frame asks for {asked} m",
        height(&shown)
    );
}

/// The clearance is the near plane of the camera shown: a camera asked
/// for 35,000 m over ground at 36,000 m (exaggerated) at latitude 35.57°
/// stands above the radius where the near plane grows to 100 m, so it is
/// lifted 100 m above the ground, not 1 m.
#[test]
fn the_clearance_is_the_near_plane_of_the_camera_shown() {
    let mut rig = rig_over(Ground::Flat(36_000.), set_camera(139.841, 35_000., -10.));
    rig.frame(1000. / 60.);
    let near = rig.near();
    let shown = height(&rig.camera());
    assert_eq!(near, 100.);
    assert!(
        shown >= 36_000. + near - 1e-6,
        "shown at {shown} m over ground at 36,000 m with a near plane of {near} m"
    );
}

/// A zoom over ground a camera is lifted above, with the frontend serving a
/// point it measured before the lift (`TerrainSampleCache` keeps a sample
/// through a move along the view ray plus a rise of up to the near plane
/// distance): the zoom still stops short of the ground along its view ray,
/// over level ground and on either flank of the ridge, and the camera stays
/// the near plane distance above the ground. On ground seen from above, a
/// view ray raised by at most the near plane distance meets the ground no
/// nearer than the old point lies along it, less that distance.
#[test]
fn a_point_measured_before_a_lift_still_bounds_the_zoom() {
    // Over level ground and down the ridge's west flank the zoom floor
    // lifts the camera; up its east flank the slope ahead stops the zoom
    // first.
    for (ground, lng, pitch, lifts) in [
        (Ground::Flat(0.), 139.841, -45., true),
        (Ground::Flat(0.), 139.841, -10., true),
        (RIDGE, 139.8325, -45., true),
        (RIDGE, 139.8325, -10., true),
        (RIDGE, 139.8375, -45., false),
        (RIDGE, 139.8375, -10., false),
    ] {
        let start = ground.at(lng, 35.5718).unwrap();
        let mut rig = rig_over(ground, set_camera(lng, start + 3., pitch));
        let near = rig.near();
        // Where the view ray from `camera` first meets the ground, and how
        // far along it.
        let hit = |camera: &Transform| {
            let mut t = 0.;
            while t < 5_000. {
                let p = camera.translation + camera.forward() * t;
                let lle = vec3_to_xyz(p).to_lle(WGS84_64);
                if lle.height.val() < ground.at(lle.lng.deg().val(), lle.lat.deg().val()).unwrap() {
                    return Some((p, t));
                }
                t += 0.01;
            }
            None
        };
        let mut measured: Option<(Transform, Vec3)> = None;
        let mut kept_through_a_lift = 0;
        for notch in 0..30 {
            let camera = rig.camera();
            // The cache's rule: keep the point through a move along the view
            // ray and a rise of up to the near plane distance.
            let rise = |at: &Transform| {
                let moved = camera.translation - at.translation;
                let up = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_lle(
                    vec3_to_xyz(at.translation).to_lle(WGS84_64),
                ));
                let f = at.forward();
                let off = moved - f * moved.dot(f);
                let m = up - f * up.dot(f);
                let rise = off.dot(m) / m.length_squared();
                (rise, (off - m * rise).length())
            };
            let kept = measured.filter(|(at, _)| {
                let (rise, rest) = rise(at);
                rise >= 0. && rise <= near && rest <= 1e-4
            });
            let point = match kept {
                Some((at, point)) => {
                    kept_through_a_lift += usize::from(rise(&at).0 > 1e-3);
                    point
                }
                None => {
                    let (point, _) = hit(&camera).expect("the view meets the ground");
                    measured = Some((camera, point));
                    point
                }
            };
            let (_, ahead) = hit(&camera).unwrap();
            rig.send_zoom_point(Some(point));
            let (before, after) = rig.wheel(-100., 60.);
            // The zoom moved the pose asked for along the view ray; the lift
            // raised the camera shown off it.
            let lift = rig.controller().lift;
            let asked = crate::collision::lift_along_normal(after.translation, -lift);
            let asked_moved = (asked - before.translation).dot(before.forward());
            let lle = vec3_to_xyz(after.translation).to_lle(WGS84_64);
            let floor = ground.at(lle.lng.deg().val(), lle.lat.deg().val()).unwrap() + near;
            assert!(
                lle.height.val() >= floor - 1e-6,
                "{ground:?} pitch {pitch}, notch {notch}: {} m up, the floor at {floor} m",
                lle.height.val()
            );
            assert!(
                asked_moved <= ahead - near + 1e-6,
                "{ground:?} pitch {pitch}, notch {notch}: moved {asked_moved} m along a view ray that meets the ground {ahead} m ahead"
            );
        }
        assert!(
            !lifts || kept_through_a_lift > 0,
            "{ground:?} pitch {pitch}: no point was kept through a lift"
        );
    }
}

/// Follow mode's free look puts the camera at its target: it is not
/// lifted, even inside the ridge.
#[test]
fn free_look_is_not_lifted() {
    let mut rig = rig_over(RIDGE, set_camera(139.841, 50., -10.));
    rig.app
        .world_mut()
        .write_message(CameraEvent::FollowFreeLook {
            enabled: true,
            target: Some(Vec3::new(RIDGE_LNG, 35.5718, 50.)),
        });
    for _ in 0..5 {
        rig.frame(1000. / 60.);
    }
    assert!((height(&rig.camera()) - 50.).abs() < 1e-6);
    assert_eq!(rig.controller().lift, 0.);
}

/// A camera `setCamera` put 100 m above the ellipsoid on the crest of the
/// ridge, shown 301 m up.
fn on_the_crest() -> ZoomRig {
    let mut rig = rig_over(RIDGE, set_camera(RIDGE_LNG, 100., -10.));
    assert!((height(&rig.camera()) - 301.).abs() < 1e-6);
    rig
}

/// Moves the camera along its circle of latitude away from the ridge with
/// `rotateAroundAxis`, over level ground.
fn move_off_the_ridge(rig: &mut ZoomRig) {
    rig.app
        .world_mut()
        .write_message(CameraEvent::RotateAroundAxis {
            axis: Some(Vec3::Z),
            angle: 2e-4,
        });
    rig.frame(1000. / 60.);
    assert!(lng(&rig.camera()) > RIDGE_LNG + 0.005);
}

/// `setCamera` under the ground shows the camera the near plane distance
/// above it, and the camera settles down to the height asked for once the
/// ground there drops (finer terrain landing).
#[test]
fn a_camera_set_under_the_ground_settles_down_when_the_ground_drops() {
    let mut rig = on_the_crest();
    rig.app.world_mut().insert_resource(Ground::Flat(0.));
    rig.frame(1000. / 60.);
    assert!((height(&rig.camera()) - 100.).abs() < 1e-6);
    for event in [
        CameraEvent::LookAt {
            target: Vec3::new(RIDGE_LNG, 35.5718, 0.),
            offset: Vec3::new(0., -100., 50.),
        },
        CameraEvent::FlyTo {
            position: Some(Vec3::new(RIDGE_LNG, 35.5718, 100.)),
            orientation: None,
            duration: Some(0.),
            max_height: None,
            distance: None,
            easing: None,
            id: 2,
        },
    ] {
        rig.app.world_mut().insert_resource(RIDGE);
        rig.app.world_mut().write_message(event);
        rig.frame(1000. / 60.);
        rig.frame(1000. / 60.);
        let camera = rig.camera();
        let ground = RIDGE.under(&camera).unwrap();
        assert!(
            height(&camera) >= ground + rig.near() - 1e-6,
            "{event:?}: {} m over ground {ground} m",
            height(&camera)
        );
    }
}

/// An input that carries a terrain sample (here a wheel's) makes the lift
/// the camera's own pose: moved off the ridge, it stays 301 m up.
#[test]
fn an_input_with_a_terrain_sample_commits_the_lift() {
    let mut rig = on_the_crest();
    rig.send_zoom_point(None);
    move_off_the_ridge(&mut rig);
    assert!((height(&rig.camera()) - 301.).abs() < 1e-6);
}

/// Without a sample nothing is committed: moved off the ridge, the camera
/// comes back down to 100 m.
#[test]
fn without_an_input_the_lift_stays_provisional() {
    let mut rig = on_the_crest();
    move_off_the_ridge(&mut rig);
    assert!((height(&rig.camera()) - 100.).abs() < 1e-6);
}

/// `moveCamera` moves from the camera shown: up from the crest it moves as
/// a camera set 301 m up does, and stays there off the ridge.
#[test]
fn move_camera_commits_the_lift() {
    let up = CameraEvent::Translate {
        amount: 10.,
        direction: CamDirType::Standard(CameraDirection::Up),
    };
    let mut twin = ZoomRig::with_camera(set_camera(RIDGE_LNG, 301., -10.));
    let mut rig = on_the_crest();
    for rig in [&mut rig, &mut twin] {
        rig.app.world_mut().write_message(up);
        for _ in 0..40 {
            rig.frame(1000. / 60.);
        }
    }
    let moved = height(&twin.camera());
    assert!(moved > 301.);
    assert!(
        (height(&rig.camera()) - moved).abs() < 1e-6,
        "moved up to {} m, from 301 m to {moved} m",
        height(&rig.camera())
    );
    move_off_the_ridge(&mut rig);
    assert!((height(&rig.camera()) - moved).abs() < 1e-6);
}

/// Switching collision detection off leaves the camera where it is shown,
/// with no jump, also once it moves on.
#[test]
fn switching_collision_detection_off_keeps_the_camera_where_it_is() {
    let mut rig = on_the_crest();
    rig.controller().enable_collision_detection = false;
    rig.frame(1000. / 60.);
    assert!((height(&rig.camera()) - 301.).abs() < 1e-6);
    move_off_the_ridge(&mut rig);
    assert!((height(&rig.camera()) - 301.).abs() < 1e-6);
}

/// Where the ground is unknown (the terrain layer removed), the camera
/// returns to the pose asked for.
#[test]
fn an_unknown_ground_returns_the_camera_to_the_pose_asked_for() {
    let mut rig = on_the_crest();
    rig.app.world_mut().insert_resource(Ground::Unknown);
    rig.frame(1000. / 60.);
    assert!((height(&rig.camera()) - 100.).abs() < 1e-6);
}

/// A frame whose only move is a change of the lift (the ground rising
/// under a still camera) reports a change, and a still camera that stays
/// lifted reports nothing and keeps its `Transform` unmarked. A lift during
/// a drag adds no status.
#[test]
fn a_lift_alone_reports_a_change_and_a_still_lifted_camera_stays_unmarked() {
    let mut rig = rig_over(Ground::Flat(0.), set_camera(139.841, 50., -10.));
    for _ in 0..5 {
        rig.frame(1000. / 60.);
    }
    rig.app.world_mut().insert_resource(Ground::Flat(150.));
    rig.frame(1000. / 60.);
    assert!((height(&rig.camera()) - 151.).abs() < 1e-6);
    assert_eq!(rig.statuses(), vec![CameraStatusType::Change]);
    let changed = transform_changed_at(&mut rig);
    for _ in 0..5 {
        rig.frame(1000. / 60.);
        assert!(rig.statuses().is_empty());
    }
    assert_eq!(transform_changed_at(&mut rig), changed);
    assert!((height(&rig.camera()) - 151.).abs() < 1e-6);

    let mut pair = pair(RIDGE);
    for frame in 0..40 {
        both(&mut pair, |rig| {
            rig.drag(0.15);
        });
        let (with, without) = (pair.0.statuses(), pair.1.statuses());
        assert_eq!(with, without, "drag frame {frame}");
    }
}

/// With collision detection off, the camera moves exactly as without the
/// collision systems, through the ridge.
#[test]
fn with_collision_detection_off_the_camera_moves_as_without_it() {
    let mut pair = pair(RIDGE);
    both(&mut pair, |rig| {
        rig.controller().enable_collision_detection = false;
    });
    for frame in 0..40 {
        both(&mut pair, |rig| {
            rig.drag(0.15);
        });
        assert_eq!(pair.0.camera(), pair.1.camera(), "drag frame {frame}");
    }
}

/// The lift moves the camera straight up the geodetic normal: its
/// longitude and latitude stay and its height grows by the lift, also near
/// the poles and across the antimeridian.
#[test]
fn a_lift_keeps_longitude_and_latitude_and_adds_to_the_height() {
    for lat in [-89.99, -60., 0., 35.57, 89.99] {
        for lng in [-180., -179.999, 0., 139.84, 179.999] {
            for height in [-50., 0., 1234.5] {
                let at = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(lng, lat, height), 0.);
                for lift in [0.5, 300.] {
                    let lifted = crate::collision::lift_along_normal(at, lift);
                    let (before, after) = (
                        vec3_to_xyz(at).to_lle(WGS84_64),
                        vec3_to_xyz(lifted).to_lle(WGS84_64),
                    );
                    let dlng = (after.lng.val() - before.lng.val()).abs();
                    let dlng = dlng.min(std::f64::consts::TAU - dlng);
                    assert!(
                        dlng < 1e-11
                            && (after.lat.val() - before.lat.val()).abs() < 1e-11
                            && (after.height.val() - before.height.val() - lift).abs() < 1e-6,
                        "{lng}, {lat}, {height} m lifted by {lift}: {after:?} from {before:?}"
                    );
                }
            }
        }
    }
}

/// A press carrying a sample (as every mouse down and touch start does) on
/// a camera at rest that collision lifted commits the lift without moving
/// the camera: its `Transform` keeps its value and its lift becomes 0,
/// while [`CameraController::lifted`], the lift that moved it in all, stays.
#[test]
fn a_press_at_rest_commits_the_lift_without_moving_the_camera() {
    let mut rig = on_the_crest();
    rig.frame(1000. / 60.);
    let before = rig.camera();
    let lift = rig.controller().lift;
    assert!(lift > 150., "lift {lift}");
    let lifted = rig.controller().lifted();
    rig.send_point(None);
    rig.frame(1000. / 60.);
    assert_eq!(rig.camera(), before, "the press moved the camera");
    assert_eq!(rig.controller().lift, 0., "the lift was not committed");
    assert_eq!(rig.controller().lifted(), lifted);
    move_off_the_ridge(&mut rig);
    assert_eq!(
        rig.controller().lifted(),
        lifted,
        "a lift that moved nothing"
    );
}
