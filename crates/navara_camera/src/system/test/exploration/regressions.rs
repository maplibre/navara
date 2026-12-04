//! Counterexamples the exploration found, as fixed action sequences, one
//! test per bug.

use super::Step::{self, *};
use super::known_bugs::KnownBugs;
use super::{Sample, Start, Surface, run_case};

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
            run_case(
                start,
                Surface::Ellipsoid,
                collision,
                &steps,
                KnownBugs::masked_unless_env(),
            )
            .err()
        })
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// A sample measured at an earlier pose counts from where the camera is
/// when it is sent: once collision detection is switched on again after a
/// zoom without it back and forth, the wheel stops in front of the surface
/// (`zoom_never_passes_the_surface`). The two cases (seed 1683159221) sent
/// the distance as measured: once the camera passed the surface and a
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
        .filter_map(|steps| {
            run_case(
                start,
                Surface::Ellipsoid,
                false,
                steps,
                KnownBugs::masked_unless_env(),
            )
            .err()
        })
        .collect();
    assert!(failures.is_empty(), "{failures:#?}");
}

/// A left drag that spins the camera about the globe's center during a
/// two-finger tilt makes the tilt take a new point, measured from where the
/// camera ends (`pivot_near`); it went on at the distance taken before the
/// spin. Looking up from 2,000 m nothing is measured, so the point is as
/// far along the view ray as the surface is straight down.
#[test]
fn a_spin_during_a_tilt_makes_it_take_a_new_point() {
    let start = Start::Above {
        height: 2000.,
        pitch: 10.,
    };
    let steps = [TouchSwipe(-20), MouseSpin(-20), TouchSwipe(-20)];
    run_case(
        start,
        Surface::Ellipsoid,
        true,
        &steps,
        KnownBugs::masked_unless_env(),
    )
    .unwrap();
}
