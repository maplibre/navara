//! [`CameraController::gesture_moving`]: a user's drag or tilt moving the
//! camera, which the drawn surface at the center of the view holds its
//! height through.

use super::*;

const FRAME: f64 = 1000. / 60.;

impl ZoomRig {
    /// [`ZoomRig::over_tokyo_bay`] with the plugin's system that reports a
    /// changed camera to the frontend, which renders a frame for it.
    fn reporting_over_tokyo_bay(height: f64) -> Self {
        let mut rig = Self::over_tokyo_bay(height);
        rig.app
            .add_systems(bevy_app::PostUpdate, crate::plugin::commit);
        rig
    }

    /// Runs a frame and returns whether it reported the camera changed.
    fn reported_frame(&mut self) -> bool {
        self.app
            .world_mut()
            .resource_mut::<EventStore>()
            .camera_transform_updated = None;
        self.frame(FRAME);
        self.app
            .world()
            .resource::<EventStore>()
            .camera_transform_updated
            .is_some()
    }

    fn moving(&mut self) -> bool {
        self.controller().gesture_moving
    }

    fn hold_button(&mut self, button: MouseButton) {
        self.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(button);
    }

    fn release_buttons(&mut self) {
        let mut buttons = self
            .app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>();
        buttons.release(MouseButton::Left);
        buttons.release(MouseButton::Right);
    }

    /// A frame with the mouse moved by `delta` pixels.
    fn mouse_move(&mut self, delta: [f32; 2]) {
        self.app.world_mut().write_message(MouseMotion {
            delta: delta.into(),
        });
        self.frame(FRAME);
    }

    /// Whether any inertia (spin, zoom or translation) is left to run.
    fn inertia_left(&mut self) -> bool {
        let mut inertias = self.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.app.world()).expect("one camera");
        let (spin, zoom, translate) =
            (inertia.spin_time, inertia.zoom_time, inertia.translate_time);
        let controller = self.controller();
        spin < controller.spin_duration
            || zoom < controller.zoom_inertia_duration()
            || translate < controller.translate_duration
    }

    /// Runs frames until the camera comes to rest, with no inertia left,
    /// checking the gesture moves the camera in every frame before; returns
    /// the frames run.
    fn run_to_rest(&mut self) -> usize {
        for frame in 1..=60 {
            let reported = self.reported_frame();
            if !self.inertia_left() {
                assert!(!self.moving(), "the motion outlasts the rest");
                assert!(
                    self.statuses().contains(&CameraStatusType::MoveEnd),
                    "the rest reports no MoveEnd"
                );
                // The view renders the frame, and reads the surface measured
                // again in it.
                assert!(reported, "the frame of the rest reports no camera change");
                return frame;
            }
            assert!(self.moving(), "frame {frame} of the inertia");
        }
        panic!("the camera never came to rest");
    }
}

/// A left drag starts a motion at the end of the first frame it turns the
/// camera, not at the press. The motion lasts through the frames the drag's
/// inertia turns the camera, with the button still down, and ends at the
/// end of the frame the camera comes to rest; that frame moves the camera,
/// so the view renders it.
#[test]
fn a_drag_holds_from_its_first_turn_until_the_camera_rests() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.hold_button(MouseButton::Left);
    rig.frame(FRAME);
    assert!(!rig.moving(), "a press alone");

    rig.mouse_move([20., 0.]);
    assert!(rig.moving(), "the drag's first turn");
    rig.mouse_move([20., 0.]);
    assert!(rig.moving(), "the drag's next turn");

    let frames = rig.run_to_rest();
    assert!(frames > 10, "rest after {frames} frames");
    rig.frame(FRAME);
    assert!(!rig.moving(), "a still camera with the button down");
}

/// A drag paused past its inertia with the button down comes to rest and
/// ends its motion; its next move starts another.
#[test]
fn a_paused_drag_starts_a_new_motion_with_its_next_move() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.hold_button(MouseButton::Left);
    rig.mouse_move([20., 0.]);
    assert!(rig.moving());
    rig.run_to_rest();
    rig.frame(FRAME);
    assert!(!rig.moving(), "the pause");

    rig.mouse_move([20., 0.]);
    assert!(rig.moving(), "the drag's next move");
    rig.release_buttons();
    rig.run_to_rest();
}

/// A tilt starts a motion as a drag does: with the right button, with Ctrl
/// and the left button, and with two fingers that swipe in parallel or
/// twist; one finger swiping drags.
#[test]
fn a_tilt_or_a_touch_drag_starts_a_motion() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.hold_button(MouseButton::Right);
    rig.mouse_move([0., 5.]);
    assert!(rig.moving(), "a right drag");
    rig.release_buttons();
    rig.run_to_rest();

    rig.app
        .world_mut()
        .resource_mut::<ButtonInput<KeyCode>>()
        .press(KeyCode::ControlLeft);
    rig.hold_button(MouseButton::Left);
    rig.mouse_move([0., 5.]);
    assert!(rig.moving(), "Ctrl with the left button");
    rig.release_buttons();
    rig.app
        .world_mut()
        .resource_mut::<ButtonInput<KeyCode>>()
        .release(KeyCode::ControlLeft);
    rig.run_to_rest();

    for gesture in [
        navara_input::TouchGesture::DoubleSwipe,
        navara_input::TouchGesture::Rotate,
        navara_input::TouchGesture::Swipe,
    ] {
        rig.touch(gesture, navara_math::Vec2::new(0.001, 0.001));
        assert!(rig.moving(), "{gesture:?}");
        rig.run_to_rest();
    }
}

/// A wheel zoom is no motion, and it ends one whose inertia still turns the
/// camera: its zoom moves the camera along the view ray, measured afresh.
#[test]
fn a_wheel_zoom_starts_no_motion_and_ends_one() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.send_wheel(-100.);
    rig.frame(FRAME);
    for _ in 0..20 {
        assert!(!rig.moving(), "a wheel zoom");
        rig.frame(FRAME);
    }

    rig.hold_button(MouseButton::Left);
    rig.mouse_move([20., 0.]);
    rig.release_buttons();
    rig.frame(FRAME);
    assert!(rig.moving());
    rig.send_wheel(-100.);
    rig.frame(FRAME);
    for _ in 0..30 {
        assert!(!rig.moving(), "the wheel's frame and the ones after");
        rig.frame(FRAME);
    }
}

/// A pinch alone is no motion; a pinch between the twists of a two-finger
/// gesture keeps its motion, as the frames of two fingers alternate between
/// the two, until the camera comes to rest.
#[test]
fn a_pinch_starts_no_motion_and_keeps_one() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    let pinch = navara_math::Vec2::new(-10., 0.);
    rig.touch(navara_input::TouchGesture::Pinch, pinch);
    for _ in 0..20 {
        assert!(!rig.moving(), "a pinch");
        rig.frame(FRAME);
    }

    let twist = navara_math::Vec2::new(0.001, 0.);
    rig.touch(navara_input::TouchGesture::Rotate, twist);
    assert!(rig.moving());
    for _ in 0..5 {
        rig.touch(navara_input::TouchGesture::Pinch, pinch);
        assert!(rig.moving(), "a pinch frame");
        rig.touch(navara_input::TouchGesture::Spread, -pinch);
        assert!(rig.moving(), "a spread frame");
        rig.touch(navara_input::TouchGesture::Rotate, twist);
        assert!(rig.moving(), "a twist frame");
    }
    rig.run_to_rest();
}

/// A programmatic move ends a motion: `setCamera`, `moveCamera`, `flyTo`,
/// `lookAt` and follow mode, also a free look that leaves the camera where it
/// is as it starts.
#[test]
fn a_programmatic_move_ends_a_motion() {
    let events = [
        CameraEvent::Change {
            position: Some(Vec3::new(139.85, 35.58, 9000.)),
            orientation: None,
            distance: None,
        },
        CameraEvent::Translate {
            amount: 100.,
            direction: CamDirType::Standard(CameraDirection::Forward),
        },
        CameraEvent::FlyTo {
            position: Some(Vec3::new(139.85, 35.58, 9000.)),
            orientation: None,
            duration: Some(500.),
            max_height: None,
            distance: None,
            easing: None,
            id: 1,
        },
        CameraEvent::LookAt {
            target: Vec3::new(139.85, 35.58, 0.),
            offset: Vec3::new(0., -3000., 1500.),
        },
        CameraEvent::Follow {
            enabled: true,
            target: Some(Vec3::new(139.85, 35.58, 0.)),
            offset: Some(Vec3::new(0., -3000., 1500.)),
        },
        CameraEvent::FollowFreeLook {
            enabled: true,
            target: Some(Vec3::new(139.85, 35.58, 9000.)),
        },
    ];
    for event in events {
        let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
        rig.hold_button(MouseButton::Left);
        rig.mouse_move([20., 0.]);
        assert!(rig.moving());
        rig.app.world_mut().write_message(event);
        rig.frame(FRAME);
        for _ in 0..20 {
            assert!(!rig.moving(), "{event:?}");
            rig.frame(FRAME);
        }
    }
}

/// No motion starts in the frame a programmatic move moves the camera, as
/// the surface last measured belongs to the pose it left; the drag's
/// inertia starts one in the next frame.
#[test]
fn no_motion_starts_in_the_frame_of_a_programmatic_move() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.hold_button(MouseButton::Left);
    rig.app.world_mut().write_message(CameraEvent::Change {
        position: Some(Vec3::new(139.85, 35.58, 9000.)),
        orientation: None,
        distance: None,
    });
    rig.mouse_move([20., 0.]);
    assert!(!rig.moving(), "the frame of setCamera");
    rig.frame(FRAME);
    assert!(rig.moving(), "the next frame of the drag's inertia");
    rig.release_buttons();
    rig.run_to_rest();
}

/// With `spinDuration` (a public camera option) no longer than a frame, a
/// continuous left drag moves the camera in every frame, and each frame it
/// moves holds; the first frame without input, which has no inertia left,
/// comes to rest and moves nothing.
#[test]
fn a_drag_holds_with_a_spin_duration_of_a_frame() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.controller().spin_duration = 10.;
    rig.hold_button(MouseButton::Left);
    rig.frame(FRAME);
    for frame in 0..5 {
        let before = rig.camera();
        rig.mouse_move([20., 0.]);
        assert_ne!(rig.camera(), before, "frame {frame} moved nothing");
        assert!(rig.moving(), "frame {frame} of the drag holds nothing");
    }
    let before = rig.camera();
    rig.frame(FRAME);
    assert!(!rig.moving(), "a frame without input");
    assert_eq!(rig.camera(), before);
}

/// With `spinDuration` no longer than a frame, a tilt holds as a drag does:
/// each frame of a right drag, and a two-finger swipe or twist frame, moves
/// the camera and holds, and the first frame without input ends the hold.
#[test]
fn a_tilt_holds_with_a_spin_duration_of_a_frame() {
    let mut rig = ZoomRig::reporting_over_tokyo_bay(9500.);
    rig.controller().spin_duration = 10.;
    rig.hold_button(MouseButton::Right);
    rig.frame(FRAME);
    for frame in 0..5 {
        let before = rig.camera();
        rig.mouse_move([0., 5.]);
        assert_ne!(
            rig.camera(),
            before,
            "right drag frame {frame} moved nothing"
        );
        assert!(rig.moving(), "right drag frame {frame} holds nothing");
    }
    rig.frame(FRAME);
    assert!(!rig.moving(), "a frame without input");
    rig.release_buttons();
    rig.frame(FRAME);
    for gesture in [
        navara_input::TouchGesture::DoubleSwipe,
        navara_input::TouchGesture::Rotate,
    ] {
        let before = rig.camera();
        rig.touch(gesture, navara_math::Vec2::new(0.001, 0.001));
        assert_ne!(rig.camera(), before, "{gesture:?} moved nothing");
        assert!(rig.moving(), "{gesture:?} holds nothing");
        rig.frame(FRAME);
        assert!(!rig.moving(), "{gesture:?}: a frame without input");
    }
}
