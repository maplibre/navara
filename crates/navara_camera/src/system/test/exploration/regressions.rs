//! Counterexamples the exploration found, as fixed action sequences, one
//! test per bug.

use super::Step::{self, *};
use navara_input::TouchGesture;

use super::{
    Explorer, FRAME, Nudge, Sample, Start, Surface, TurnInput, Zoom, run_case, run_case_with_spin,
};

/// A tilt gesture that takes its point while the view ray misses the globe
/// keeps that point for the whole gesture (`pivot_on_view_ray`), instead
/// of measuring it again every frame from where the camera moved. Cases:
/// a drag that tilts past the horizon after a translation and a zoom, a
/// drag from 2,000 m looking up, a drag after a zoom without collision
/// detection up through the surface while looking up, and a two-finger
/// tilt followed by a drag from 8 m looking up.
#[test]
fn a_tilt_looking_above_the_horizon_keeps_its_point() {
    let wheel = |delta| {
        [
            Wheel {
                delta,
                sample: Sample::Measured,
            },
            Frames(18),
        ]
    };
    let mut past_the_horizon = vec![
        MouseTilt(-10),
        TouchGap,
        Frames(4),
        Translate {
            forward: true,
            amount: 50,
        },
    ];
    past_the_horizon.extend(wheel(-1000.));
    past_the_horizon.extend(wheel(-1000.));
    past_the_horizon.extend([MouseTilt(-10), TouchSwipe(-20)]);
    let mut up_through_the_surface: Vec<Step> = vec![MouseTilt(-10); 40];
    up_through_the_surface.push(MouseRelease);
    for _ in 0..20 {
        up_through_the_surface.extend(wheel(-100.));
    }
    up_through_the_surface.extend([MouseTilt(5); 8]);
    let cases: [(Start, bool, Vec<Step>); 4] = [
        (
            Start::Above {
                height: 8.,
                pitch: -41.,
            },
            true,
            past_the_horizon,
        ),
        (
            Start::Above {
                height: 2000.,
                pitch: 10.,
            },
            true,
            vec![MouseTilt(5); 8],
        ),
        (
            Start::Below {
                depth: 30.,
                pitch: -41.,
            },
            false,
            up_through_the_surface,
        ),
        (
            Start::Above {
                height: 8.,
                pitch: 20.,
            },
            true,
            vec![TouchSwipe(-20), MouseTilt(-10)],
        ),
    ];
    let failures: Vec<String> = cases
        .into_iter()
        .filter_map(|(start, collision, steps)| {
            run_case(start, Surface::Ellipsoid, collision, &steps).err()
        })
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// A zoom with collision detection switched on again after a zoom without
/// it back and forth stops in front of the surface
/// (`zoom_never_passes_the_surface`): the engine measures the distance left
/// to the point the frontend sent from where the camera is. The two cases
/// (seed 1683159221) passed the surface when the frontend sent a sample's
/// distance as it was measured: once the camera passed the surface and a
/// zoom-out brought it back, and once a zoom-out had made the sample short
/// of the surface, so the camera passed the point it kept.
#[test]
fn a_cached_sample_counts_from_where_the_camera_is() {
    let burst = |count| WheelBurst {
        delta: -1000.,
        count,
        gap: 1,
    };
    let cases: [Vec<Step>; 2] = [
        vec![
            burst(2),
            Frames(5),
            ToggleCollision,
            TouchPinch(-15),
            burst(2),
        ],
        vec![
            Frames(1),
            TouchGap,
            Frames(1),
            Wheel {
                delta: -100.,
                sample: Sample::Cached,
            },
            Wheel {
                delta: 1000.,
                sample: Sample::Cached,
            },
            Frames(3),
            TouchPinch(-15),
            burst(3),
            Frames(6),
            ToggleCollision,
            burst(3),
        ],
    ];
    let start = Start::Above {
        height: 3.,
        pitch: -41.,
    };
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|steps| run_case(start, Surface::Ellipsoid, false, steps).err())
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// After a left drag that spins the camera about the globe's center during
/// a two-finger tilt, the tilt that follows turns about one point on its
/// view ray (`pivot_on_view_ray`); before the spin took the gesture's point
/// again, it turned about a point the spin had taken off the view ray.
/// Looking up from 2,000 m nothing is measured.
#[test]
fn a_spin_during_a_tilt_makes_it_take_a_new_point() {
    let start = Start::Above {
        height: 2000.,
        pitch: 10.,
    };
    let steps = [TouchSwipe(-20), MouseSpin(-20), TouchSwipe(-20)];
    run_case(start, Surface::Ellipsoid, true, &steps).unwrap();
}

/// Without collision detection, below a surface the camera passed, the
/// zoom, the tilt and the surface it keeps behind (3 m above the ellipsoid
/// looking down at 41°, a facade 30 m ahead). A notch after a dive through
/// the facade, with the ellipsoid measured ahead, moved 1,505 m instead of
/// at most 5 m (`step_after_passing_a_surface`); a two-finger twist right
/// after passing it turned about a point 0.7 m ahead instead of 10 m
/// (`pivot_near`), and so did a small tilt, which also dropped the facade
/// when the facade was kept only on the view ray: the notch after it moved
/// 0.5% further than from the distance back to it; a translation right
/// after passing it kept the point measured before it
/// (`passed_surface_measured_since_a_move`).
#[test]
fn below_a_surface_it_passed_the_camera_keeps_it_through_small_turns() {
    let pass = |then, zoom| PassThrough { then, zoom };
    let measured = |delta| Wheel {
        delta,
        sample: Sample::Measured,
    };
    let cached = Wheel {
        delta: -1000.,
        sample: Sample::Cached,
    };
    let cases: [Vec<Step>; 4] = [
        vec![FlyTo { animated: false }, Dive, Dive],
        vec![pass(
            [None, Some(Nudge::Twist(-3)), None],
            Zoom::Wheel(-100., Sample::Measured),
        )],
        vec![
            cached,
            cached,
            pass(
                [None, Some(Nudge::Tilt(-1)), None],
                Zoom::Wheel(-100., Sample::Measured),
            ),
            Dive,
        ],
        vec![
            LookAt,
            pass([None; 3], Zoom::Wheel(-100., Sample::Measured)),
            Translate {
                forward: true,
                amount: 50,
            },
            measured(-1000.),
        ],
    ];
    let start = Start::Above {
        height: 3.,
        pitch: -41.,
    };
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|steps| run_case(start, Surface::Facade(30.), false, steps).err())
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Switching follow off moves nothing itself: the spin inertia a swipe left
/// before follow mode, which follow mode holds still, turns the camera on in
/// that frame, and a gesture motion starts with it
/// (`gesture_motion_ends_on_a_wheel_or_a_programmatic_move` counts no
/// programmatic move there).
#[test]
fn a_spin_resumed_after_follow_mode_starts_a_gesture_motion() {
    let start = Start::Above {
        height: 3.,
        pitch: -41.,
    };
    run_case(start, Surface::Ellipsoid, false, &[TouchSwipe(-20), Follow]).unwrap();
}

/// A translation the engine refuses at the floor (`minimumZoomDistance`)
/// moves nothing, so in a frame the spin inertia of a tilt turns the camera
/// in, it does not end the gesture motion
/// (`gesture_motion_ends_on_a_wheel_or_a_programmatic_move` counts no
/// programmatic move there), and the engine keeps the sea floor it passed
/// behind the camera (`passed_surface_measured_since_a_move`). The
/// exploration counted every translation left to run as a move once the
/// camera moved in its frame, whatever moved it. Cases: at the floor
/// raised to 300 m under the start, and at the floor after six dives
/// through the sea floor.
#[test]
fn a_translation_refused_at_the_floor_is_no_programmatic_move() {
    let tilt_and_translate = [
        MouseTilt(-10),
        Translate {
            forward: true,
            amount: 500,
        },
    ];
    let mut at_the_raised_floor = vec![PassThrough {
        then: [None; 3],
        zoom: Zoom::Pinch(-15),
    }];
    at_the_raised_floor.extend(tilt_and_translate);
    let mut past_the_sea_floor = vec![Dive; 6];
    past_the_sea_floor.extend(tilt_and_translate);
    let over_the_sea_floor = Start::OverTheSeaFloor {
        above: 50.,
        pitch: -41.,
    };
    let cases = [
        (
            Start::AboveFloor,
            Surface::Ellipsoid,
            at_the_raised_floor.clone(),
        ),
        (Start::AboveFloor, Surface::SeaFloor, at_the_raised_floor),
        (over_the_sea_floor, Surface::SeaFloor, past_the_sea_floor),
    ];
    let failures: Vec<String> = cases
        .into_iter()
        .filter_map(|(start, surface, steps)| {
            run_case_with_spin(start, surface, false, 500., &steps).err()
        })
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Two fingers that pinch past each other, or meet and part again in their
/// first order, turn the view: the touch input reads that frame as a
/// half-turn twist, a tilt input, so a gesture motion starts with it
/// (`gesture_motion_starts_with_a_turn`), also with a spin inertia of one
/// frame, which has run out by the end of that frame. The fingers start
/// 100 px apart, and a pinch or a nudge of `amount` moves each by it: 10 px
/// apart before they pass, or 4, 2 and 0 px apart, then 2 px again.
#[test]
fn a_pinch_the_touch_input_reads_as_a_twist_starts_a_motion() {
    let pinch = |amount| Nudge(Nudge::Pinch(amount));
    let mut meet_and_part = vec![TouchPinch(-15); 3];
    meet_and_part.extend([pinch(-3), pinch(-1), pinch(-1), pinch(1)]);
    let cases = [vec![TouchPinch(-15); 4], meet_and_part];
    let start = Start::Above {
        height: 3.,
        pitch: -41.,
    };
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|steps| {
            run_case_with_spin(start, Surface::Ellipsoid, false, FRAME as f32, steps).err()
        })
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// A pinch counts as drag or tilt input only in a frame the touch input
/// reads as a twist: fingers that pass each other but end close together
/// read as a pinch, which starts no motion
/// (`gesture_motion_starts_with_a_turn`); a twist turns the camera, so its
/// frame ends within a motion (`gesture_motion_holds_every_turn`) and the
/// tilt gesture turns around the point it takes then (`pivot_on_view_ray`).
#[test]
fn a_pinch_counts_as_a_turn_only_where_the_touch_input_reads_a_twist() {
    let pinch = |amount| Nudge(Nudge::Pinch(amount));
    let start = Start::Above {
        height: 8.,
        pitch: -41.,
    };
    let run = |steps: &[Step]| {
        let mut explorer = Explorer::new(start, Surface::Ellipsoid, true, FRAME as f32);
        for step in steps {
            explorer.step(*step).unwrap();
        }
        explorer
    };

    // 100, 70, 40, 34, 28, then -2 px apart.
    let mut explorer = run(&[
        TouchPinch(-15),
        TouchPinch(-15),
        pinch(-3),
        pinch(-3),
        TouchPinch(-15),
    ]);
    let read = |explorer: &Explorer| explorer.touch_read().map(|control| control.gesture);
    assert_eq!(read(&explorer), Some(TouchGesture::Pinch));
    assert_eq!(explorer.last_turn, TurnInput::default(), "read as a pinch");
    explorer.settle().unwrap();

    // 100, 70, 40, 10, then -20 px apart.
    let mut explorer = run(&[TouchPinch(-15); 4]);
    assert_eq!(read(&explorer), Some(TouchGesture::Rotate));
    assert!(explorer.last_turn.turned, "read as a twist");
    assert!(explorer.pivot.is_some(), "the twist's point");
    explorer.settle().unwrap();
}
