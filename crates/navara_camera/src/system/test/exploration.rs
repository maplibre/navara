//! Random sequences of camera input, run through the camera and touch systems
//! frame by frame, with the rules below checked after every frame and once
//! the input stops.
//!
//! The inputs are what a page sends: wheel events, one at a time or a frame
//! or a few apart while the zoom of the one before still moves the camera, a
//! pause past the spin inertia with buttons or fingers still down, a held
//! right drag, a left drag (spin), two fingers down that swipe in
//! parallel, pinch (also until they pass each other, which the touch input
//! may read as a twist) or stay still for a frame (touch gestures come only
//! past a threshold), `moveCamera` translations, `setCamera`, `flyTo` (at
//! once or animated), `lookAt`, `rotateAroundAxis` with and without an axis,
//! a follow that looks at its target and ends, and `enableCollisionDetection`
//! switched off or on, also during a zoom, or off for a dive of 8 fast
//! notches through the surface ahead. A wheel event, a pinch move, the
//! mouse-down and the touch start carry the point the frontend's cache
//! serves ([`Frontend`], `TerrainSampleCache.get` in
//! `web/navara_three/src/pick/terrainSample.ts`): measured at the present
//! pose, nothing hit, or one measured at an earlier pose the camera has only
//! moved from along its view ray since and not passed (also one whose
//! refresh landed after the camera moved on). A gesture move carries one
//! when the engine asks for it after a programmatic move
//! (`Core.needsGestureSample`). As the engine's input layer does
//! (`Core.input`), the first button or finger down starts a gesture with its
//! point, and a gesture move's point takes it again. The frontend measures
//! the ellipsoid, terrain 30 m above it, the ellipsoid and a facade ahead
//! of the start, which a view looking above the horizon meets too, or the
//! sea floor 3,500 m below the ellipsoid, the only surface there, whose
//! height the engine knows under the camera (`CameraGround`). Cases start
//! above and below the ellipsoid, near the sea floor, looking below and
//! above the horizon.
//!
//! Rules, each failure message starting with its name:
//!
//! - `floor`: the camera never goes under `minimum_camera_radius()`.
//! - `zoom_never_passes_the_surface`: a frame that only zooms (the camera
//!   turns by less than 1e-6 rad, no translation runs, no camera event or
//!   flight moves it) and starts above the surface the engine knows (the
//!   sea floor, else the ellipsoid) ends above it, unless a wheel or pinch
//!   input sent without collision detection still moves the camera.
//! - `zoom_scales_with_the_ground`: over the sea floor, with collision
//!   detection, a wheel input that left the engine no point moves the
//!   camera (its zoom step) by at most half the distance to the floor along
//!   the view ray toward it, and at most that distance away from it;
//!   straight down when the ray misses the floor, a zoom-in, moving away
//!   from it, by at most half of that distance or 10 m, whichever is
//!   larger. The depth below the ellipsoid, and the 10 m least step of a
//!   camera below the surface, do not scale it.
//! - `pivot_on_view_ray`: from its first tilt frame until the drag or the two
//!   fingers end, a tilt gesture turns around one point, which stays on the
//!   view ray through frames without movement and through zoom, within 1e-6
//!   of the point's distance when the gesture took it or now, whichever is
//!   larger (or of 1 m, nearer).
//!   A translation, a camera event, a spin, or a zoom that brings the camera
//!   within the near plane of the point or past it, makes the gesture take a
//!   new one.
//! - `pivot_near`: a gesture's point the engine takes itself because nothing
//!   was measured (`CameraController::gesture_anchor` set in a frame) lies
//!   where the view ray meets the surface the engine knows (the sea floor,
//!   else the ellipsoid) from above, as far along the ray as the surface is
//!   straight down when the ray misses it, or from below within ten times
//!   the depth (the distance zoom scales with), never where the ray leaves
//!   it on its far side; within 0.1% over the sea floor, a level surface
//!   there. With collision detection, a camera less than the near plane
//!   distance above the sea floor counts as that high, as the camera shown
//!   stands. Without collision
//!   detection, below a surface the camera passed (the point
//!   `step_after_passing_a_surface` holds), it lies as far along the ray as
//!   the distance back to that point, at least 10 m. Not checked in a frame
//!   a camera event or a flight moves the camera, nor while the engine holds
//!   a passed surface the explorer no longer does.
//! - `step_after_passing_a_surface`: without collision detection, every
//!   wheel or pinch input after a zoom carried the camera past the point the
//!   frontend last measured, while that point stays behind the camera near
//!   its view ray (as far off it as a turn of 0.02 rad about a point as far
//!   ahead as the point, at least 10 m, leaves it: small tilts, drags and
//!   twist frames keep it) and no translation, camera event or flight came
//!   since the point was measured, moves the camera no further than one
//!   from the larger of 10 m and the distance back to that point would
//!   (within 0.1%), also with a surface measured ahead.
//! - `passed_surface_measured_since_a_move`: the surface the engine holds
//!   behind the camera (`CameraController::surface_behind`) is a point the
//!   frontend sent since the last translation, camera event or flight that
//!   moved the camera; a translation step the engine refuses at the floor
//!   or beyond the maximum zoom distance moves nothing.
//! - `settled`: once the input stops and the inertia ends, the camera stays
//!   still.
//! - `gesture_motion_ends_at_rest`: a frame without drag or tilt input that
//!   leaves no inertia (spin, zoom or translation) running ends any gesture
//!   motion (`CameraController::gesture_moving`), buttons or fingers down or
//!   not.
//! - `gesture_motion_holds_every_turn`: a frame whose drag or tilt input
//!   turns the camera (a mouse drag, or a two-finger swipe or twist the
//!   touch input reads) ends within a motion, unless a wheel event or a
//!   programmatic move came in it, whatever the spin inertia's duration:
//!   cases run with the default 500 ms, 30 ms, one frame or 10 ms.
//! - `gesture_motion_ends_on_a_wheel_or_a_programmatic_move`: a frame that
//!   carries a wheel event, or that a translation, a camera event other than
//!   a drag or a follow switched off, or a flight moved the camera in, ends
//!   with none. Switching follow off moves nothing itself: the spin inertia
//!   a drag left, which follow mode holds still, turns the camera on.
//! - `gesture_motion_starts_with_a_turn`: a motion starts only at the end of
//!   a frame with drag or tilt input, or one whose spin inertia, which only
//!   a drag or a tilt sets, still turns the camera.
//!
//! The fixed counterexamples are tests in `regressions.rs`.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_camera exploration`.

mod regressions;

use std::io::Write;

use bevy_ecs::message::Messages;
use bevy_ecs::world::Mut;
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use super::*;

const PR_SEED: u64 = 7;
const PR_CASES: u32 = 128;
const MAX_STEPS: usize = 40;
/// Of every [`PR_CASES`] cases, how many must reach each [`Reach`] state.
const MIN_CASES_PER_STATE: usize = 3;
const FRAME: f64 = 1000. / 60.;
/// Distance to the surface on the view ray (straight down when the ray
/// misses the globe) within which a zoom counts as near it.
const NEAR_SURFACE: f64 = 20.;

#[derive(Clone, Copy, Debug)]
enum Start {
    /// `height` meters above Tokyo Bay at `pitch`.
    Above { height: f64, pitch: f64 },
    /// `depth` meters below it at `pitch`.
    Below { depth: f64, pitch: f64 },
    /// 2,000 m below the ellipsoid with `minimumZoomDistance` raised to
    /// 300 m below the camera.
    AboveFloor,
    /// `above` meters over the sea floor ([`SEA_FLOOR`]) at `pitch`.
    OverTheSeaFloor { above: f64, pitch: f64 },
}

/// The sea floor of [`Surface::SeaFloor`], 3,500 m below the ellipsoid.
const SEA_FLOOR: f64 = -3500.;

/// What the frontend measures at the center of the view.
#[derive(Clone, Copy, Debug)]
enum Surface {
    Ellipsoid,
    /// Terrain this many meters above the ellipsoid everywhere; from under
    /// it nothing is measured, as terrain is not drawn from below.
    Raised(f64),
    /// The ellipsoid and a vertical facade this many meters ahead of the
    /// start, facing the camera, standing on the ellipsoid.
    Facade(f64),
    /// Terrain [`SEA_FLOOR`] meters above the ellipsoid everywhere, and
    /// nothing above it; the engine knows its height under the camera.
    SeaFloor,
}

/// A pose `setCamera` places the camera at, over the start's place.
#[derive(Clone, Copy, Debug)]
enum Pose {
    /// 30 m above, looking down at -41°.
    Low,
    /// 2,000 m above, looking up at +10°.
    HighLookingUp,
    /// 30 m below, looking down at -41°.
    Under,
}

/// The distance the frontend sends with an event, from its cache.
#[derive(Clone, Copy, Debug)]
enum Sample {
    /// Measured at the present pose: the cache was empty or too old.
    Measured,
    /// Nothing at the center of the view.
    Nothing,
    /// The cache's sample: measured at an earlier pose when the camera only
    /// zoomed since (a refresh then starts), else measured now.
    Cached,
}

#[derive(Clone, Copy, Debug)]
enum Step {
    /// A wheel event with the distance the frontend sends with it, then a
    /// frame.
    Wheel {
        delta: f32,
        sample: Sample,
    },
    /// `count` wheel events `gap` frames apart, each with the cache's
    /// sample, as a fast wheel sends them while the zoom of the one before
    /// still moves the camera.
    WheelBurst {
        delta: f32,
        count: u8,
        gap: u8,
    },
    Frames(u8),
    /// 35 frames, past the spin inertia, with whatever is held still held.
    Pause,
    /// The right button held (pressed first if it is not, with the cache's
    /// sample) and the mouse moved by `dy` pixels this frame.
    MouseTilt(i8),
    MouseRelease,
    /// Two fingers down (put down first if they are not, with the cache's
    /// sample) moving `dy` pixels in parallel this frame.
    TouchSwipe(i8),
    /// The two fingers moving apart (`dx` > 0) or together.
    TouchPinch(i8),
    /// Two fingers down (put down first if they are not) pinched toward each
    /// other, [`Step::TouchPinch`] by 15 px a frame, until they pass each
    /// other or meet.
    PinchPast,
    /// The two fingers down without moving this frame.
    TouchGap,
    TouchEnd,
    Translate {
        forward: bool,
        amount: u16,
    },
    ToggleCollision,
    /// The frontend's refresh in flight lands, measured at the pose it
    /// started at.
    RefreshLands,
    /// The left button held (pressed first if it is not, with the cache's
    /// sample) and the mouse moved by `dx` pixels this frame.
    MouseSpin(i8),
    SetCamera(Pose),
    /// `flyTo` 2,000 m above the start's place, at once or over 500 ms.
    FlyTo {
        animated: bool,
    },
    /// `lookAt` a point near the start from 3,000 m south and 1,500 m up.
    LookAt,
    /// `rotateAroundAxis` by 0.01 rad about the X axis, or about the point at
    /// the center of the view; it is ignored while the camera moves.
    RotateAroundAxis {
        axis: bool,
    },
    /// A follow that looks at the `lookAt` point, then ends a frame later.
    Follow,
    /// Collision detection switched off and notches of -100 with the cache's
    /// sample until the camera passes the point last measured (40 at most,
    /// one when nothing is measured ahead), then the nudges and `zoom`.
    PassThrough {
        then: [Option<Nudge>; 3],
        zoom: Zoom,
    },
    Nudge(Nudge),
    /// Collision detection switched off and 8 wheel events of -1000 a frame apart with
    /// the cache's sample: a dive through the surface ahead.
    Dive,
}

/// A small turn of the view or zoom, as a pinch or a drag brings in between.
#[derive(Clone, Copy, Debug)]
enum Nudge {
    /// A frame the touch input reads as a twist of 0.0005 times `amount` of
    /// a turn, with the fingers down.
    Twist(i8),
    /// A frame it reads as a two-finger swipe of 0.0005 times `amount` of the
    /// canvas height.
    DoubleSwipe(i8),
    /// A right-button tilt of 0.002 times `amount` of the canvas height.
    Tilt(i8),
    /// A left-button drag of 0.002 times `amount` of the canvas width.
    Drag(i8),
    /// [`Step::TouchPinch`] by `amount` pixels.
    Pinch(i8),
}

/// A zoom input.
#[derive(Clone, Copy, Debug)]
enum Zoom {
    /// [`Step::Wheel`].
    Wheel(f32, Sample),
    /// [`Step::TouchPinch`].
    Pinch(i8),
}

fn generate_nudge() -> impl Strategy<Value = Nudge> {
    let amount = || prop::sample::select(vec![-3i8, -1, 1, 3]);
    prop_oneof![
        amount().prop_map(Nudge::Twist),
        amount().prop_map(Nudge::DoubleSwipe),
        amount().prop_map(Nudge::Tilt),
        amount().prop_map(Nudge::Drag),
        amount().prop_map(Nudge::Pinch),
    ]
}

fn generate_sample() -> impl Strategy<Value = Sample> {
    prop_oneof![
        2 => Just(Sample::Measured),
        1 => Just(Sample::Nothing),
        3 => Just(Sample::Cached),
    ]
}

fn generate_step() -> impl Strategy<Value = Step> {
    prop_oneof![
        4 => (prop::sample::select(vec![-1000., -100., -4., 4., 100., 1000.]), generate_sample())
            .prop_map(|(delta, sample)| Step::Wheel { delta, sample }),
        4 => (prop::sample::select(vec![-1000., -100., 100.]), 2u8..8, 1u8..4)
            .prop_map(|(delta, count, gap)| Step::WheelBurst { delta, count, gap }),
        3 => (1u8..20).prop_map(Step::Frames),
        1 => Just(Step::Pause),
        4 => prop::sample::select(vec![-10i8, -5, 5, 10]).prop_map(Step::MouseTilt),
        1 => Just(Step::MouseRelease),
        4 => prop::sample::select(vec![-20i8, -10, 10, 20]).prop_map(Step::TouchSwipe),
        3 => prop::sample::select(vec![-15i8, 15]).prop_map(Step::TouchPinch),
        1 => Just(Step::PinchPast),
        3 => Just(Step::TouchGap),
        1 => Just(Step::TouchEnd),
        1 => (any::<bool>(), prop::sample::select(vec![50u16, 500]))
            .prop_map(|(forward, amount)| Step::Translate { forward, amount }),
        1 => Just(Step::ToggleCollision),
        1 => Just(Step::RefreshLands),
        2 => prop::sample::select(vec![-20i8, -10, 10, 20]).prop_map(Step::MouseSpin),
        1 => prop::sample::select(vec![Pose::Low, Pose::HighLookingUp, Pose::Under])
            .prop_map(Step::SetCamera),
        1 => any::<bool>().prop_map(|animated| Step::FlyTo { animated }),
        1 => Just(Step::LookAt),
        1 => any::<bool>().prop_map(|axis| Step::RotateAroundAxis { axis }),
        1 => Just(Step::Follow),
        1 => Just(Step::Dive),
        3 => (
            prop::array::uniform3(prop::option::of(generate_nudge())),
            prop_oneof![
                (prop::sample::select(vec![-100f32, 100.]), generate_sample())
                    .prop_map(|(delta, sample)| Zoom::Wheel(delta, sample)),
                prop::sample::select(vec![-15i8, 15]).prop_map(Zoom::Pinch),
            ],
        )
            .prop_map(|(then, zoom)| Step::PassThrough { then, zoom }),
        3 => generate_nudge().prop_map(Step::Nudge),
    ]
}

/// The default spin inertia (`spinDuration`), in ms.
const DEFAULT_SPIN_DURATION: f32 = 500.;

/// The spin inertia a case runs with (ms): the default, two frames, one
/// frame, or less.
fn generate_spin_duration() -> impl Strategy<Value = f32> {
    prop_oneof![
        3 => Just(DEFAULT_SPIN_DURATION),
        1 => Just(30.),
        1 => Just(FRAME as f32),
        1 => Just(10.),
    ]
}

fn generate_start() -> impl Strategy<Value = (Start, Surface, bool)> {
    let above = |height, pitch| Just(Start::Above { height, pitch });
    let below = |depth, pitch| Just(Start::Below { depth, pitch });
    let over_the_sea_floor = |above, pitch| Just(Start::OverTheSeaFloor { above, pitch });
    prop_oneof![
        8 => (
            prop_oneof![
                3 => above(3., -41.),
                3 => above(8., -41.),
                1 => above(30., -41.),
                1 => above(2000., -41.),
                2 => above(8., 20.),
                1 => above(2000., 10.),
                1 => below(30., -41.),
                1 => below(2000., -41.),
                1 => below(30., 20.),
                4 => Just(Start::AboveFloor),
            ],
            prop_oneof![
                3 => Just(Surface::Ellipsoid),
                1 => Just(Surface::Raised(30.)),
                3 => Just(Surface::Facade(30.)),
                1 => Just(Surface::SeaFloor),
            ],
            any::<bool>(),
        ),
        // Near the sea floor, below the ellipsoid.
        4 => (
            prop_oneof![
                1 => over_the_sea_floor(8., -41.),
                1 => over_the_sea_floor(30., 20.),
            ],
            Just(Surface::SeaFloor),
            // `zoom_scales_with_the_ground` checks with collision detection.
            prop_oneof![3 => Just(true), 1 => Just(false)],
        ),
    ]
}

/// Declares [`Reach`] with one flag per state and its names.
macro_rules! reach_states {
    ($($(#[$doc:meta])* $state:ident,)*) => {
        /// States a case reached; the exploration fails when too few cases
        /// reach one, since a rule over a state no case reaches passes
        /// vacuously.
        #[derive(Clone, Copy, Debug, Default)]
        struct Reach {
            $($(#[$doc])* $state: bool,)*
        }

        impl Reach {
            const NAMES: &[&str] = &[$(stringify!($state),)*];

            fn flags(&self) -> Vec<bool> {
                vec![$(self.$state,)*]
            }
        }
    };
}

reach_states! {
    below_without_collision,
    gesture_from_below,
    /// A gesture took its point when the view ray missed the globe.
    gesture_looking_above_the_horizon,
    touch_gap_in_gesture,
    pinch_in_gesture,
    wheel_in_gesture,
    translate_in_gesture,
    /// `zoom_never_passes_the_surface` checked a wheel zoom near the surface.
    wheel_near_surface_checked,
    /// `zoom_never_passes_the_surface` checked a pinch near the surface.
    pinch_near_surface_checked,
    /// A wheel event sent while the zoom of one before still moved the camera.
    wheel_during_zoom,
    collision_toggled_during_zoom,
    /// A sample served from an earlier pose.
    stale_sample,
    /// A sample served from an earlier pose at a mouse-down or touch start.
    stale_sample_at_gesture_start,
    /// A sample measured again because the camera passed its point.
    passed_sample,
    /// A gesture move carried a sample the engine asked for after a
    /// programmatic move.
    gesture_sample_after_a_move,
    /// A refresh that landed after the camera moved from where it started.
    late_sample,
    /// A sample of a surface sent while the view ray missed the ellipsoid.
    sample_looking_up,
    /// A sample of a surface nearer than the ellipsoid on the view ray.
    sample_off_the_ellipsoid,
    /// A camera event or a flight during a tilt gesture.
    camera_event_in_gesture,
    /// `step_after_passing_a_surface` checked.
    step_checked_after_passing_a_surface,
    /// It checked after a twist or two-finger swipe frame below the surface.
    step_checked_after_a_twist,
    /// It checked after a small tilt below the surface.
    step_checked_after_a_small_tilt,
    /// It checked after a small drag below the surface.
    step_checked_after_a_small_drag,
    /// It checked a pinch.
    step_checked_for_a_pinch,
    /// It checked a pinch after a twist or two-finger swipe frame.
    step_checked_for_a_pinch_after_a_twist,
    /// It checked with a surface measured ahead.
    step_checked_with_a_surface_ahead,
    animated_flight,
    /// A left drag that turned the camera.
    spin_drag,
    at_floor,
    /// `zoom_scales_with_the_ground` checked a zoom-in.
    zoom_in_checked_over_the_sea_floor,
    /// `zoom_scales_with_the_ground` checked a zoom-out.
    zoom_out_checked_over_the_sea_floor,
    /// `pivot_near` checked a point taken over the sea floor.
    gesture_over_the_sea_floor,
    /// A pinch frame that kept a gesture motion.
    motion_kept_through_a_pinch,
    /// A pinch the touch input read as a twist, which turned the camera.
    twist_read_from_a_pinch,
    /// A wheel event that ended a gesture motion.
    motion_ended_by_a_wheel,
    /// A translation, camera event or flight that ended a gesture motion.
    motion_ended_by_a_programmatic_move,
    /// A gesture motion that ended at rest with a button or finger down.
    motion_ended_at_rest_while_held,
    /// A drag or tilt frame held with a spin inertia no longer than a frame.
    turn_held_with_a_short_spin,
    /// A gesture motion with a spin inertia no longer than a frame came to
    /// rest.
    rest_after_a_short_spin,
}

/// The frontend's terrain sample cache, `TerrainSampleCache.get` in
/// `web/navara_three/src/pick/terrainSample.ts`, as the engine sees it.
struct Frontend {
    /// The point served (on the view ray it was measured on), with the pose
    /// it was measured at.
    sample: Option<(Option<Vec3>, Transform)>,
    /// A refresh in flight, measured at the pose it started at.
    refresh: Option<(Option<Vec3>, Transform)>,
    /// How far above the ellipsoid the terrain lies.
    terrain: f64,
    /// A point on the facade and its normal, toward the start.
    facade: Option<(Vec3, Vec3)>,
}

/// Whether the camera turned or moved sideways from `from` to `to`
/// (`cameraLeftViewRay`): a move along its view direction keeps the view
/// ray.
fn left_view_ray(from: &Transform, to: &Transform) -> bool {
    let axes = |t: &Transform| [t.right(), t.up(), -t.forward()];
    let turned = axes(from).iter().zip(axes(to)).any(|(a, b)| {
        (*a - b)
            .to_array()
            .iter()
            .any(|component| component.abs() > 1e-9)
    });
    let moved = to.translation - from.translation;
    let along = moved.dot(from.forward());
    let off = (moved.length_squared() - along * along).max(0.).sqrt();
    turned || off > 1e-4
}

impl Frontend {
    fn new(surface: Surface, start: &Transform) -> Self {
        let facade = match surface {
            Surface::Facade(distance) => {
                let up = start.translation.normalize();
                let ahead = (start.forward() - up * start.forward().dot(up)).normalize();
                Some((start.translation + ahead * distance, -ahead))
            }
            Surface::Ellipsoid | Surface::Raised(_) | Surface::SeaFloor => None,
        };
        let terrain = match surface {
            Surface::Raised(height) => height,
            Surface::SeaFloor => SEA_FLOOR,
            Surface::Ellipsoid | Surface::Facade(_) => 0.,
        };
        Self {
            sample: None,
            refresh: None,
            terrain,
            facade,
        }
    }

    /// Distance along the view ray to the nearest surface drawn there.
    fn measure(&self, camera: &Transform) -> Option<f64> {
        let ground =
            line_raised_ellipsoid_crossings(camera.translation, camera.forward(), self.terrain)
                .map(|(near, _)| near)
                .filter(|near| *near > 0.);
        // Only the facade's part above the ellipsoid: underground, the
        // ground in front of it hides it from above.
        let facade = self.facade.and_then(|(point, normal)| {
            let toward = camera.forward().dot(normal);
            let distance = (point - camera.translation).dot(normal) / toward;
            let hit = camera.translation + camera.forward() * distance;
            (toward < 0. && distance > 0. && above_ellipsoid(hit)).then_some(distance)
        });
        match (ground, facade) {
            (Some(ground), Some(facade)) => Some(ground.min(facade)),
            (ground, facade) => ground.or(facade),
        }
    }

    /// The point measured at the center of the view from `camera`.
    fn point(&self, camera: &Transform) -> Option<Vec3> {
        self.measure(camera)
            .map(|distance| camera.translation + camera.forward() * distance)
    }

    /// The point sent with an event, and whether it was measured at the
    /// present pose.
    fn serve(
        &mut self,
        sample: Sample,
        camera: &Transform,
        reach: &mut Reach,
    ) -> (Option<Vec3>, bool) {
        let measured = Some((self.point(camera), *camera));
        match sample {
            Sample::Measured => self.sample = measured,
            Sample::Nothing => self.sample = Some((None, *camera)),
            Sample::Cached => {
                let passed = |point: &Option<Vec3>| {
                    point.is_some_and(|point| {
                        (point - camera.translation).dot(camera.forward()) <= 0.
                    })
                };
                match &self.sample {
                    Some((point, pose)) if !left_view_ray(pose, camera) && !passed(point) => {
                        if self.refresh.is_none() {
                            self.refresh = measured;
                        }
                    }
                    sample => {
                        if sample.as_ref().is_some_and(|(point, _)| passed(point)) {
                            reach.passed_sample = true;
                        }
                        self.sample = measured;
                    }
                }
            }
        }
        let (point, pose) = self.sample.expect("a sample");
        let current = pose.translation == camera.translation && pose.rotation == camera.rotation;
        if !current {
            reach.stale_sample = true;
        }
        if let Some(point) = point {
            let along = (point - camera.translation).dot(camera.forward());
            match view_ray_hit(camera) {
                None if above_ellipsoid(camera.translation) => reach.sample_looking_up = true,
                Some(ellipsoid) if along < ellipsoid - 1. => reach.sample_off_the_ellipsoid = true,
                _ => {}
            }
        }
        (point, current)
    }
}

/// Wheel and pinch input whose zoom may still move the camera.
#[derive(Clone, Copy, Default)]
struct ZoomInFlight {
    wheel: bool,
    pinch: bool,
    /// One of them was sent without collision detection.
    without_collision: bool,
    /// Frames since the last one was sent: touch input reaches the camera a
    /// frame after the touch moves.
    frames: u32,
}

struct Explorer {
    rig: ZoomRig,
    frontend: Frontend,
    /// The height of the ground the engine knows under the camera: the sea
    /// floor; `None` where it knows none.
    ground: Option<f64>,
    mouse_held: bool,
    fingers: Option<[Vec2; 2]>,
    /// The point the tilt gesture in progress took at its first tilt frame,
    /// and its distance then.
    pivot: Option<(Vec3, f64)>,
    zoom: ZoomInFlight,
    /// The point the frontend last sent with an input.
    last_point: Option<Vec3>,
    /// Without collision detection, the point a zoom carried the camera past,
    /// while it stays behind the camera near its view ray and no programmatic
    /// move came since.
    passed: Option<Vec3>,
    /// What came since the pass, for the reach states.
    since_pass: SincePass,
    /// The last frame ran a translation, a camera event or a flight.
    moved_in_frame: bool,
    /// The points the frontend sent since the last translation, camera event
    /// or flight.
    sent_since_move: Vec<Vec3>,
    left_held: bool,
    /// This frame carries a camera event.
    camera_event: bool,
    /// The camera event of this frame is a left-button drag, the user's
    /// input rather than a programmatic move.
    spin: bool,
    /// This frame carries a wheel event.
    wheel_in_frame: bool,
    /// The camera event of this frame switches follow off.
    follow_off: bool,
    /// This frame carries drag or tilt input that turns the camera: a mouse
    /// drag, or a swipe or twist written as the touch input reads it.
    turn_in_frame: bool,
    /// This frame moves two fingers, which the touch input may read as a
    /// swipe that turns the camera.
    touch_turn_in_frame: bool,
    /// How the `gesture_motion_*` rules read the last frame's input.
    last_turn: TurnInput,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start, surface: Surface, collision: bool, spin_duration: f32) -> Self {
        let mut rig = match start {
            Start::Above { height, pitch } => ZoomRig::over_tokyo_bay_at(height, pitch),
            Start::Below { depth, pitch } => ZoomRig::under_tokyo_bay(depth, pitch),
            Start::AboveFloor => {
                let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
                let radius = rig.camera().translation.length();
                rig.controller().minimum_zoom_distance = radius - 300.;
                rig
            }
            Start::OverTheSeaFloor { above, pitch } => {
                ZoomRig::under_tokyo_bay(-SEA_FLOOR - above, pitch)
            }
        };
        rig.app.add_plugins(navara_input::InputPlugin);
        rig.controller().enable_collision_detection = collision;
        rig.controller().spin_duration = spin_duration;
        // The sampler of the tile crate, between the camera's step and its
        // frustum, without the lift.
        let ground = matches!(surface, Surface::SeaFloor).then_some(SEA_FLOOR);
        if let Some(height) = ground {
            rig.app
                .insert_resource(super::collision::Ground::Flat(height))
                .add_systems(
                    bevy_app::Update,
                    super::collision::mock_ground
                        .after(update)
                        .before(update_frustum),
                );
            rig.frame(FRAME);
        }
        let frontend = Frontend::new(surface, &rig.camera());
        Self {
            rig,
            frontend,
            ground,
            mouse_held: false,
            fingers: None,
            pivot: None,
            zoom: ZoomInFlight::default(),
            last_point: None,
            passed: None,
            since_pass: SincePass::default(),
            moved_in_frame: false,
            sent_since_move: vec![],
            left_held: false,
            camera_event: false,
            spin: false,
            wheel_in_frame: false,
            follow_off: false,
            turn_in_frame: false,
            touch_turn_in_frame: false,
            last_turn: TurnInput::default(),
            reach: Reach::default(),
        }
    }

    /// The last control the touch input read from the fingers in the frame
    /// just run. It leaves out one the explorer writes itself before a frame
    /// ([`Nudge::Twist`], [`Nudge::DoubleSwipe`]) and one a flight frame left
    /// for the camera to read in the next.
    fn touch_read(&self) -> Option<&TouchControl> {
        let controls = self.rig.app.world().resource::<Messages<TouchControl>>();
        controls.iter_current_update_messages().last()
    }

    fn orbit(&mut self) -> Orbit {
        let mut orbits = self.rig.app.world_mut().query::<&Orbit>();
        orbits
            .single(self.rig.app.world())
            .expect("one camera")
            .clone()
    }

    /// The zoom, translation and spin inertia times.
    fn inertia_times(&mut self) -> (f32, f32, f32) {
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.rig.app.world()).expect("one camera");
        (inertia.zoom_time, inertia.translate_time, inertia.spin_time)
    }

    fn translating(&mut self) -> bool {
        let (_, time, _) = self.inertia_times();
        time < self.rig.controller().translate_duration
    }

    /// Whether a translation is left to run: no zoom or drag input stopped it.
    fn translation_left(&mut self) -> bool {
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.rig.app.world()).expect("one camera");
        inertia.translate != Vec3::ZERO
    }

    /// Whether the engine may have refused the step of the translation left
    /// to run in the frame that ended at `camera`: a step that would end
    /// under the floor without rising, or beyond the maximum zoom distance,
    /// leaves the camera where the frame's turn put it. A step is no longer
    /// than the translation, so a refused one leaves the camera within the
    /// translation's length of either bound.
    fn translation_refusable(&mut self, camera: &Transform) -> bool {
        let length = {
            let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
            let inertia = inertias.single(self.rig.app.world()).expect("one camera");
            inertia.translate.length()
        };
        let controller = self.rig.controller();
        let radius = camera.translation.length();
        radius - controller.minimum_camera_radius() <= length
            || radius + length >= controller.maximum_zoom_distance
    }

    fn zooming(&mut self) -> bool {
        let (time, _, _) = self.inertia_times();
        time < self.rig.controller().zoom_inertia_duration()
    }

    /// Whether the camera system counts the camera as moving, when it
    /// ignores `rotateAroundAxis`.
    fn moving(&mut self) -> bool {
        let (_, _, spin) = self.inertia_times();
        let spinning = spin < self.rig.controller().spin_duration;
        let mut flights = self.rig.app.world_mut().query::<&CameraFlight>();
        let flight = flights.single(self.rig.app.world()).expect("one camera");
        spinning || flight.is_active() || self.zooming() || self.translating()
    }

    /// Whether a flight moves the camera this frame.
    fn flying(&mut self) -> bool {
        let mut flights = self.rig.app.world_mut().query::<&CameraFlight>();
        flights
            .single(self.rig.app.world())
            .expect("one camera")
            .is_flying()
    }

    fn collision(&mut self) -> bool {
        self.rig.controller().enable_collision_detection
    }

    /// Whether a button or finger is down.
    fn held(&self) -> bool {
        self.mouse_held || self.left_held || self.fingers.is_some()
    }

    /// Sends the point the frontend serves with an input, as `Core.input`
    /// hands it to the camera: the input that starts a gesture (`starts`)
    /// takes it as the gesture's point, as does a move of a held gesture the
    /// engine asks a sample for; every sample is the zoom's. Returns whether
    /// it was measured at the present pose.
    fn send_sample(&mut self, sample: Sample, starts: bool) -> bool {
        let camera = self.rig.camera();
        let (point, current) = self.frontend.serve(sample, &camera, &mut self.reach);
        let held = self.held();
        let mut controller = self.rig.controller();
        if starts {
            controller.start_gesture(point, &camera);
        } else if held && controller.needs_gesture_sample() {
            controller.start_gesture(point, &camera);
            self.reach.gesture_sample_after_a_move = true;
        }
        controller.set_terrain_sample(point, &camera);
        self.sent_point(point, &camera);
        current
    }

    /// Follows the point the frontend sent: a surface measured ahead ends
    /// the check after a pass.
    fn sent_point(&mut self, point: Option<Vec3>, _camera: &Transform) {
        self.last_point = point;
        self.sent_since_move.extend(point);
    }

    /// A move of a held gesture: the frontend sends a sample with it only
    /// when the engine asks for one (`Core.needsGestureSample`).
    fn gesture_move(&mut self) {
        if self.held() && self.rig.controller().needs_gesture_sample() {
            self.send_sample(Sample::Cached, false);
        }
    }

    /// A wheel or pinch input sent this frame.
    fn zoom_input(&mut self, pinch: bool) {
        if self.zooming() && !pinch {
            self.reach.wheel_during_zoom = true;
        }
        let collision = self.collision();
        let zoom = &mut self.zoom;
        if pinch {
            zoom.pinch = true;
        } else {
            zoom.wheel = true;
        }
        zoom.without_collision |= !collision;
        zoom.frames = 0;
    }

    fn touch(&mut self, state: navara_input::TouchState, fingers: [Vec2; 2]) {
        for (id, position) in fingers.into_iter().enumerate() {
            self.rig
                .app
                .world_mut()
                .write_message(navara_input::TouchInput {
                    state,
                    position,
                    id: id as i32,
                });
        }
    }

    fn nudge(&mut self, nudge: Nudge) -> Result<(), String> {
        let since = &mut self.since_pass;
        match nudge {
            Nudge::Twist(amount) | Nudge::DoubleSwipe(amount) => {
                since.twist = true;
                self.fingers_down()?;
                self.gesture_move();
                let amount = 0.0005 * f64::from(amount);
                let (gesture, delta) = if let Nudge::Twist(_) = nudge {
                    (navara_input::TouchGesture::Rotate, Vec2::new(amount, 0.))
                } else {
                    (
                        navara_input::TouchGesture::DoubleSwipe,
                        Vec2::new(0., amount),
                    )
                };
                self.rig
                    .app
                    .world_mut()
                    .write_message(TouchControl { gesture, delta });
                self.turn_in_frame = true;
                self.frame(true)
            }
            Nudge::Tilt(amount) => {
                since.tilt = true;
                self.mouse_tilt(0.002 * f32::from(amount))
            }
            Nudge::Drag(amount) => {
                since.drag = true;
                self.mouse_spin(0.002 * f32::from(amount))
            }
            Nudge::Pinch(amount) => self.step(Step::TouchPinch(amount)),
        }
    }

    /// The distance the point a gesture takes from `camera` with nothing
    /// measured must have: below a surface the camera passed, the distance
    /// back to it, at least 10 m; else the ellipsoid's
    /// ([`expected_ellipsoid_pivot_distance`]). `None` while the engine
    /// holds a passed surface behind the camera that the explorer does not.
    fn expected_pivot_distance(&mut self, camera: &Transform) -> Option<Expected> {
        if !self.collision() {
            if let Some(back) = self.passed.and_then(|point| held_behind(point, camera)) {
                return Some(Expected::Exactly(back.max(PASS_THROUGH_MIN_DISTANCE)));
            }
            let behind = self.rig.controller().surface_behind;
            if behind.is_some_and(|point| (point - camera.translation).dot(camera.forward()) <= 0.)
            {
                return None;
            }
        }
        let Some(ground) = self.ground else {
            return expected_ellipsoid_pivot_distance(camera);
        };
        let depth = ground - height_of(camera);
        // The camera shown stands at least the near plane distance above
        // the ground, lifted; this rig runs without the lift.
        let seen = if self.collision() {
            let near = self.rig.near();
            if depth > -near {
                if depth >= 0. {
                    return None;
                }
                raised_along_normal(camera, depth + near)
            } else {
                *camera
            }
        } else {
            *camera
        };
        expected_pivot_distance_over(&seen, ground)
    }

    /// A right-button tilt of `dy` for a frame, pressing the button first.
    fn mouse_tilt(&mut self, dy: f32) -> Result<(), String> {
        if !self.mouse_held {
            self.press(MouseButton::Right);
            self.mouse_held = true;
        } else {
            self.gesture_move();
        }
        self.rig.app.world_mut().write_message(MouseMotion {
            delta: [0., dy].into(),
        });
        self.turn_in_frame = true;
        self.frame(true)
    }

    /// A left-button drag of `dx` for a frame, pressing the button first.
    fn mouse_spin(&mut self, dx: f32) -> Result<(), String> {
        if !self.left_held {
            self.press(MouseButton::Left);
            self.left_held = true;
        } else {
            self.gesture_move();
        }
        self.rig.app.world_mut().write_message(MouseMotion {
            delta: [dx, 0.].into(),
        });
        self.turn_in_frame = true;
        if self.mouse_held {
            // With the right button held too the drag tilts.
            return self.frame(true);
        }
        // It turns the camera about the globe's center, so a tilt gesture
        // held with two fingers takes a new point.
        if self.pivot.is_some() {
            self.reach.camera_event_in_gesture = true;
        }
        self.reach.spin_drag = true;
        self.camera_event = true;
        self.spin = true;
        self.frame(false)
    }

    fn fingers_down(&mut self) -> Result<[Vec2; 2], String> {
        if let Some(fingers) = self.fingers {
            return Ok(fingers);
        }
        let starts = !self.held();
        if !self.send_sample(Sample::Cached, starts) {
            self.reach.stale_sample_at_gesture_start = true;
        }
        let fingers = [Vec2::new(600., 400.), Vec2::new(700., 400.)];
        self.touch(navara_input::TouchState::Start, fingers);
        self.fingers = Some(fingers);
        self.frame(false)?;
        Ok(fingers)
    }

    /// One frame; `tilt` when it carries tilt input. Checks the every-frame
    /// rules and follows the gesture's point.
    fn frame(&mut self, tilt: bool) -> Result<(), String> {
        let before = self.rig.camera();
        let anchor_before = self.rig.controller().gesture_anchor;
        let expected = self.expected_pivot_distance(&before);
        // A translation moves the camera after the tilt of the same frame,
        // and the gesture takes a new point once it ends.
        let translating = self.translating();
        let camera_event = std::mem::take(&mut self.camera_event);
        let spin = std::mem::take(&mut self.spin);
        let wheel = std::mem::take(&mut self.wheel_in_frame);
        let follow_off = std::mem::take(&mut self.follow_off);
        let turn = std::mem::take(&mut self.turn_in_frame);
        let touch_turn = std::mem::take(&mut self.touch_turn_in_frame);
        let motion_before = self.rig.controller().gesture_moving;
        let flying = self.flying();
        let event = camera_event || flying;
        self.rig.frame(FRAME);
        let translation = translating || self.translating();
        let translated = translation || event;
        let camera = self.rig.camera();
        // The engine counts a programmatic move that changed the pose: a
        // flight, a camera event other than a drag (the user's input), or a
        // translation no zoom or drag stopped before it ran. It refuses a
        // translation's step that would end under the floor or beyond the
        // maximum zoom distance, and the camera then moves only by the turn
        // of the same frame, which the explorer cannot tell from the step:
        // within the translation's length of either bound, the translation
        // may have moved the camera or not.
        let translation_moved = translation && self.translation_left();
        let camera_moved = camera != before;
        let other_move = flying || camera_moved && camera_event && !spin;
        let translation_counts =
            camera_moved && translation_moved && !self.translation_refusable(&camera);
        let surely_moved = other_move || translation_counts;
        self.moved_in_frame = other_move || camera_moved && translation_moved;
        let moved = surely_moved && !follow_off;
        // Two fingers the touch input reads as a swipe in parallel or a
        // twist tilt the camera, whatever the step meant.
        let touch_tilt = matches!(
            self.touch_read().map(|control| control.gesture),
            Some(navara_input::TouchGesture::DoubleSwipe | navara_input::TouchGesture::Rotate)
        );
        let tilt = tilt || touch_tilt;
        // A flight ignores the input of its frames.
        let turned = (turn || touch_tilt) && !flying;
        self.last_turn = TurnInput {
            turned,
            sent: turned || touch_turn,
        };
        self.check_gesture_motion(motion_before, wheel, moved, turned, self.last_turn.sent)?;
        self.follow_pass(&before, &camera, (surely_moved, self.moved_in_frame));
        if let Some(point) = self.rig.controller().surface_behind
            && !self.sent_since_move.contains(&point)
        {
            return Err(format!(
                "passed_surface_measured_since_a_move: the engine holds {point:?} behind the camera, not sent since the last move"
            ));
        }
        let floor = self.rig.controller().minimum_camera_radius();
        let radius = camera.translation.length();
        if radius < floor - 1e-6 {
            return Err(format!("floor: {} m under it", floor - radius));
        }
        if radius - floor < 100. {
            self.reach.at_floor = true;
        }
        if !above_ellipsoid(camera.translation) && !self.collision() {
            self.reach.below_without_collision = true;
        }
        self.check_zoom(&before, &camera, translated)?;
        // The engine took the gesture's point itself, in this frame.
        if anchor_before.is_none()
            && !event
            && let Some((_, distance)) = self.rig.controller().gesture_anchor
        {
            if let Some(expected) = expected {
                let wrong = match expected {
                    Expected::Exactly(d) => (distance - d).abs() > 1e-6 * d.max(1.),
                    Expected::Within(d) => (distance - d).abs() > 1e-3 * d + 0.01,
                    Expected::AtMost(d) => distance > d,
                };
                if wrong {
                    return Err(format!(
                        "pivot_near: the gesture took a point {distance} m away, expected {expected:?}"
                    ));
                }
            }
            if self.ground.is_some() {
                self.reach.gesture_over_the_sea_floor = true;
            } else if !above_ellipsoid(before.translation) {
                self.reach.gesture_from_below = true;
            } else if view_ray_hit(&before).is_none() {
                self.reach.gesture_looking_above_the_horizon = true;
            }
        }
        if !self.held() || translating || event {
            self.pivot = None;
        }
        if let Some((pivot, distance)) = self.pivot {
            if (pivot - camera.translation).dot(camera.forward()) <= self.rig.near() {
                // A zoom brought the camera within the near plane of it or
                // past it: the tilt takes its point again.
                self.pivot = None;
            } else {
                // The pose's rounding grows with the distance zoom adds.
                let now = (pivot - camera.translation).length();
                let off = off_view_ray(&camera, pivot, distance.max(now).max(1.));
                if off > 1e-6 {
                    return Err(format!(
                        "pivot_on_view_ray: the gesture's point is {off} of its distance off the view ray"
                    ));
                }
            }
        }
        if tilt && self.pivot.is_none() && !translating && !event {
            let orbit = self.orbit();
            if orbit.is_tilting {
                let distance = (orbit.pivot - before.translation).length();
                self.pivot = Some((orbit.pivot, distance));
            }
        }
        Ok(())
    }

    /// The `gesture_motion_*` rules over the frame that started with the
    /// motion `before`; `wheel` when it carried a wheel event, `moved` when a
    /// programmatic move surely moved the camera in it (see
    /// [`Self::translation_refusable`]), `turned` when its drag or tilt input
    /// turned the camera, and `turn_sent` when it carried any drag or tilt
    /// input, also two fingers the touch input may not read as one.
    fn check_gesture_motion(
        &mut self,
        before: bool,
        wheel: bool,
        moved: bool,
        turned: bool,
        turn_sent: bool,
    ) -> Result<(), String> {
        let motion = self.rig.controller().gesture_moving;
        let (zoom_time, translate_time, spin_time) = self.inertia_times();
        let controller = self.rig.controller();
        let inertia_left = spin_time < controller.spin_duration
            || zoom_time < controller.zoom_inertia_duration()
            || translate_time < controller.translate_duration;
        let spin_duration = controller.spin_duration;
        let short_spin = f64::from(spin_duration) <= FRAME;
        let held = self.held();
        if motion && !inertia_left && !turn_sent {
            return Err(
                "gesture_motion_ends_at_rest: a motion after a frame without input and no inertia left"
                    .into(),
            );
        }
        if turned && !wheel && !moved && !motion {
            return Err(format!(
                "gesture_motion_holds_every_turn: a drag or tilt frame without a motion, spin inertia {spin_duration} ms"
            ));
        }
        if turned && motion && short_spin {
            self.reach.turn_held_with_a_short_spin = true;
        }
        if motion && (wheel || moved) {
            return Err(format!(
                "gesture_motion_ends_on_a_wheel_or_a_programmatic_move: a motion after a frame with {}",
                if wheel {
                    "a wheel event"
                } else {
                    "a programmatic move"
                }
            ));
        }
        match (before, motion) {
            (false, true) => {
                let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
                let inertia = inertias.single(self.rig.app.world()).expect("one camera");
                let spinning = inertia.spin != Vec3::ZERO && inertia.spin_time < spin_duration;
                if !turn_sent && !spinning {
                    return Err(
                        "gesture_motion_starts_with_a_turn: a motion started without a turn".into(),
                    );
                }
            }
            (true, false) => {
                if wheel {
                    self.reach.motion_ended_by_a_wheel = true;
                } else if moved {
                    self.reach.motion_ended_by_a_programmatic_move = true;
                } else if !inertia_left {
                    self.reach.motion_ended_at_rest_while_held |= held;
                    self.reach.rest_after_a_short_spin |= short_spin;
                }
            }
            // A zoom that started this frame without a wheel: a pinch.
            (true, true) if !wheel && zoom_time <= 1.01 * FRAME as f32 => {
                self.reach.motion_kept_through_a_pinch = true;
            }
            _ => {}
        }
        Ok(())
    }

    /// Notes the point the frontend last measured once a zoom without
    /// collision detection carries the camera past it along the view ray,
    /// and forgets it once it leaves the view ray behind the camera or a
    /// translation, camera event or flight may have moved the camera
    /// (`moved` as (surely, maybe), see [`Self::translation_refusable`]).
    fn follow_pass(
        &mut self,
        before: &Transform,
        after: &Transform,
        (surely_moved, maybe_moved): (bool, bool),
    ) {
        if maybe_moved {
            // The engine takes no point measured before a programmatic move.
            self.passed = None;
            self.last_point = None;
            // It keeps a point sent before a translation it refused.
            if surely_moved {
                self.sent_since_move.clear();
            }
            return;
        }
        if self
            .passed
            .is_some_and(|point| held_behind(point, after).is_none())
        {
            self.passed = None;
        }
        if self.collision() {
            return;
        }
        if let Some(point) = self.last_point {
            let along = |camera: &Transform| (point - camera.translation).dot(camera.forward());
            if along(before) > 0. && along(after) <= 0. {
                self.passed = Some(point);
                self.since_pass = SincePass::default();
            }
        }
    }

    /// `zoom_never_passes_the_surface` over the frame from `before` to
    /// `after`.
    fn check_zoom(
        &mut self,
        before: &Transform,
        after: &Transform,
        translated: bool,
    ) -> Result<(), String> {
        let zoom = self.zoom;
        let zoom_only = !translated && before.rotation.angle_between(after.rotation) < 1e-6;
        let ground = self.ground.unwrap_or(0.);
        if zoom_only && !zoom.without_collision && above_raised(before.translation, ground) {
            let surface = raised_hit(before, ground).unwrap_or_else(|| height_of(before) - ground);
            if surface < NEAR_SURFACE {
                self.reach.wheel_near_surface_checked |= zoom.wheel;
                self.reach.pinch_near_surface_checked |= zoom.pinch;
            }
            if !above_raised(after.translation, ground) {
                let input = match (zoom.wheel, zoom.pinch) {
                    (true, true) => "a wheel and a pinch",
                    (false, true) => "a pinch",
                    (true, false) => "a wheel",
                    (false, false) => "a frame without zoom input",
                };
                return Err(format!(
                    "zoom_never_passes_the_surface: {input} took the camera below the surface {ground} m above the ellipsoid"
                ));
            }
        }
        self.zoom.frames += 1;
        if self.zoom.frames >= 2 && !self.zooming() {
            self.zoom = ZoomInFlight::default();
        }
        Ok(())
    }

    fn wheel(&mut self, delta: f32, sample: Sample) -> Result<(), String> {
        if self.pivot.is_some() {
            self.reach.wheel_in_gesture = true;
        }
        // The frontend measures nothing for a wheel while a flight it asked
        // for moves the camera.
        if !self.flying() {
            self.send_sample(sample, false);
        }
        self.zoom_input(false);
        let passed = self.passed_before_zoom();
        let before = self.rig.camera();
        let unmeasured = self.rig.controller().terrain_sample.is_none();
        let applies = !self.flying() && !self.rig.controller().enable_follow;
        self.rig.send_wheel(delta);
        self.wheel_in_frame = true;
        self.frame(false)?;
        if let Some(ground) = self.ground
            && unmeasured
            && applies
            && self.collision()
        {
            self.check_ground_step(&before, ground, delta)?;
        }
        self.check_passed_step(passed, Some(delta))
    }

    /// `zoom_scales_with_the_ground` for the wheel input of `delta` sent
    /// from `before`.
    fn check_ground_step(
        &mut self,
        before: &Transform,
        ground: f64,
        delta: f32,
    ) -> Result<(), String> {
        let near = self.rig.near();
        let above = height_of(before) - ground;
        let seen = if above < near {
            raised_along_normal(before, near - above)
        } else {
            *before
        };
        // Looking past the floor, a zoom-in moves away from it, as far as
        // from at least 10 m above it.
        let distance = match raised_hit(&seen, ground) {
            Some(ahead) => ahead,
            None if delta < 0. => (height_of(&seen) - ground).max(PASS_THROUGH_MIN_DISTANCE),
            None => height_of(&seen) - ground,
        };
        let step = {
            let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
            inertias
                .single(self.rig.app.world())
                .expect("one camera")
                .zoom
        };
        let (limit, reach) = if delta < 0. {
            (0.5, &mut self.reach.zoom_in_checked_over_the_sea_floor)
        } else {
            (1., &mut self.reach.zoom_out_checked_over_the_sea_floor)
        };
        *reach = true;
        if step.abs() > limit * distance * 1.001 + 0.01 {
            return Err(format!(
                "zoom_scales_with_the_ground: a wheel input of {delta} with nothing measured set a step of {step} m, {distance} m from the sea floor"
            ));
        }
        Ok(())
    }

    /// Before a zoom input, with its sample sent: the distance back to the
    /// surface passed while the explorer holds it, and whether the engine
    /// holds a sample ahead near the view ray.
    fn passed_before_zoom(&mut self) -> Option<(f64, bool)> {
        if self.collision() {
            return None;
        }
        let camera = self.rig.camera();
        let back = held_behind(self.passed?, &camera)?;
        let ahead = matches!(
            self.rig.controller().zoom_distance(&camera),
            Some(SampleDistance::Near(_))
        );
        Some((back, ahead))
    }

    /// `step_after_passing_a_surface` over the frame just run, for a wheel
    /// input of `wheel` or a pinch (`None`: the touch input's spread or
    /// pinch of the frame, if it read one).
    fn check_passed_step(
        &mut self,
        passed: Option<(f64, bool)>,
        wheel: Option<f32>,
    ) -> Result<(), String> {
        let Some((back, ahead)) = passed.filter(|_| !self.moved_in_frame) else {
            return Ok(());
        };
        let delta = match wheel {
            Some(delta) => delta,
            None => match self.touch_read() {
                Some(control)
                    if matches!(
                        control.gesture,
                        navara_input::TouchGesture::Pinch | navara_input::TouchGesture::Spread
                    ) =>
                {
                    control.delta.x as f32
                }
                _ => return Ok(()),
            },
        };
        let zoom_speed = self.rig.controller().zoom_speed;
        let scale = back.max(PASS_THROUGH_MIN_DISTANCE);
        let bound = zoom_step(f64::from(delta), zoom_speed, scale).abs();
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let step = inertias
            .single(self.rig.app.world())
            .expect("one camera")
            .zoom
            .abs();
        let since = self.since_pass;
        let reach = &mut self.reach;
        reach.step_checked_after_passing_a_surface = true;
        reach.step_checked_for_a_pinch |= wheel.is_none();
        reach.step_checked_for_a_pinch_after_a_twist |= wheel.is_none() && since.twist;
        reach.step_checked_after_a_twist |= since.twist;
        reach.step_checked_after_a_small_tilt |= since.tilt;
        reach.step_checked_after_a_small_drag |= since.drag;
        reach.step_checked_with_a_surface_ahead |= ahead;
        if step > 1.001 * bound + 1e-9 {
            let input = if wheel.is_some() { "deltaY" } else { "pinch" };
            return Err(format!(
                "step_after_passing_a_surface: {input} {delta} {back} m below the surface passed moves the camera {step} m, from {scale} m away {bound} m"
            ));
        }
        Ok(())
    }

    /// Sends a camera event and runs its frame.
    fn camera_event(&mut self, event: CameraEvent) -> Result<(), String> {
        if self.pivot.is_some() {
            self.reach.camera_event_in_gesture = true;
        }
        self.camera_event = true;
        self.follow_off = matches!(event, CameraEvent::Follow { enabled: false, .. });
        self.rig.app.world_mut().write_message(event);
        self.frame(false)
    }

    /// Presses `button` with the cache's sample, as the mouse-down carries
    /// it; the first button or finger down starts a gesture.
    fn press(&mut self, button: MouseButton) {
        let starts = !self.held();
        if !self.send_sample(Sample::Cached, starts) && starts {
            self.reach.stale_sample_at_gesture_start = true;
        }
        self.rig
            .app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(button);
    }

    fn step(&mut self, step: Step) -> Result<(), String> {
        match step {
            Step::Wheel { delta, sample } => self.wheel(delta, sample)?,
            Step::WheelBurst { delta, count, gap } => {
                for _ in 0..count {
                    self.wheel(delta, Sample::Cached)?;
                    for _ in 1..gap {
                        self.frame(false)?;
                    }
                }
            }
            Step::Frames(n) => {
                for _ in 0..n {
                    self.frame(false)?;
                }
            }
            Step::Pause => {
                for _ in 0..35 {
                    self.frame(false)?;
                }
            }
            Step::MouseTilt(dy) => self.mouse_tilt(dy as f32)?,
            Step::MouseRelease => {
                self.mouse_held = false;
                self.left_held = false;
                let mut buttons = self
                    .rig
                    .app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>();
                buttons.release(MouseButton::Right);
                buttons.release(MouseButton::Left);
                self.frame(false)?;
            }
            Step::MouseSpin(dx) => self.mouse_spin(dx as f32)?,
            Step::SetCamera(pose) => self.camera_event(pose_event(pose))?,
            Step::FlyTo { animated } => {
                if animated {
                    self.reach.animated_flight = true;
                }
                self.camera_event(CameraEvent::FlyTo {
                    position: Some(Vec3::new(139.841, 35.5718, 2000.)),
                    orientation: Some(CameraOrientation {
                        heading: Some(-70.),
                        pitch: Some(-41.),
                        roll: Some(0.),
                    }),
                    duration: Some(if animated { 500. } else { 0. }),
                    max_height: None,
                    distance: None,
                    easing: None,
                    id: 1,
                })?;
            }
            Step::LookAt => {
                self.camera_event(CameraEvent::LookAt {
                    target: LOOK_AT_TARGET,
                    offset: LOOK_AT_OFFSET,
                })?;
            }
            Step::RotateAroundAxis { axis } => {
                if self.moving() {
                    self.frame(false)?;
                } else {
                    self.camera_event(CameraEvent::RotateAroundAxis {
                        axis: axis.then_some(Vec3::X),
                        angle: 0.01,
                    })?;
                }
            }
            Step::PassThrough { then, zoom } => {
                self.rig.controller().enable_collision_detection = false;
                for _ in 0..40 {
                    self.wheel(-100., Sample::Cached)?;
                    let camera = self.rig.camera();
                    let ahead = self.last_point.is_some_and(|point| {
                        (point - camera.translation).dot(camera.forward()) > 0.
                    });
                    if self.passed.is_some() || !ahead {
                        break;
                    }
                }
                for nudge in then.into_iter().flatten() {
                    self.nudge(nudge)?;
                }
                match zoom {
                    Zoom::Wheel(delta, sample) => self.wheel(delta, sample)?,
                    Zoom::Pinch(dx) => self.step(Step::TouchPinch(dx))?,
                }
            }
            Step::Nudge(nudge) => self.nudge(nudge)?,
            Step::Dive => {
                self.rig.controller().enable_collision_detection = false;
                for _ in 0..8 {
                    self.wheel(-1000., Sample::Cached)?;
                }
            }
            Step::Follow => {
                self.camera_event(CameraEvent::Follow {
                    enabled: true,
                    target: Some(LOOK_AT_TARGET),
                    offset: Some(LOOK_AT_OFFSET),
                })?;
                self.camera_event(CameraEvent::Follow {
                    enabled: false,
                    target: None,
                    offset: None,
                })?;
            }
            Step::TouchSwipe(dy) => {
                let mut fingers = self.fingers_down()?;
                self.gesture_move();
                for finger in &mut fingers {
                    finger.y += dy as f64;
                }
                self.fingers = Some(fingers);
                self.touch(navara_input::TouchState::Move, fingers);
                self.touch_turn_in_frame = true;
                self.frame(true)?;
            }
            Step::TouchPinch(dx) => {
                let mut fingers = self.fingers_down()?;
                if self.pivot.is_some() {
                    self.reach.pinch_in_gesture = true;
                }
                fingers[0].x -= dx as f64;
                fingers[1].x += dx as f64;
                self.fingers = Some(fingers);
                // A pinch move carries the zoom's sample, unless a flight
                // moves the camera.
                let flying = self.flying();
                if !flying {
                    self.send_sample(Sample::Cached, false);
                }
                self.zoom_input(true);
                let passed = self.passed_before_zoom();
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(false)?;
                if !flying
                    && self.touch_read().map(|control| control.gesture)
                        == Some(navara_input::TouchGesture::Rotate)
                {
                    self.reach.twist_read_from_a_pinch = true;
                }
                self.check_passed_step(passed, None)?;
            }
            Step::PinchPast => {
                let [a, b] = self.fingers_down()?;
                let start = b.x - a.x;
                // A pinch of `dx` changes the distance between them by `2 dx`.
                let dx = if start > 0. { -15 } else { 15 };
                while self.fingers.is_some_and(|[a, b]| (b.x - a.x) * start > 0.) {
                    self.step(Step::TouchPinch(dx))?;
                }
            }
            Step::TouchGap => {
                self.fingers_down()?;
                if self.pivot.is_some() {
                    self.reach.touch_gap_in_gesture = true;
                }
                self.frame(false)?;
            }
            Step::TouchEnd => {
                if let Some(fingers) = self.fingers.take() {
                    self.touch(navara_input::TouchState::End, fingers);
                }
                self.frame(false)?;
            }
            Step::Translate { forward, amount } => {
                if self.pivot.is_some() {
                    self.reach.translate_in_gesture = true;
                }
                // It moves the camera from this frame on.
                self.pivot = None;
                let direction = if forward {
                    CameraDirection::Forward
                } else {
                    CameraDirection::Right
                };
                self.rig
                    .app
                    .world_mut()
                    .write_message(CameraEvent::Translate {
                        amount: amount as f64,
                        direction: CamDirType::Standard(direction),
                    });
                self.frame(false)?;
            }
            Step::ToggleCollision => {
                if self.zooming() {
                    self.reach.collision_toggled_during_zoom = true;
                }
                let mut controller: Mut<CameraController> = self.rig.controller();
                controller.enable_collision_detection = !controller.enable_collision_detection;
            }
            Step::RefreshLands => {
                if let Some(refresh) = self.frontend.refresh.take() {
                    let camera = self.rig.camera();
                    if refresh.1.translation != camera.translation
                        || refresh.1.rotation != camera.rotation
                    {
                        self.reach.late_sample = true;
                    }
                    self.frontend.sample = Some(refresh);
                }
            }
        }
        Ok(())
    }

    /// Lets go of every input and runs the inertia out, then checks the
    /// camera stays still.
    fn settle(&mut self) -> Result<(), String> {
        self.step(Step::MouseRelease)?;
        self.step(Step::TouchEnd)?;
        for _ in 0..90 {
            self.frame(false)?;
        }
        let still = self.rig.camera().translation;
        for _ in 0..5 {
            self.frame(false)?;
        }
        let moved = (self.rig.camera().translation - still).length();
        if moved > 1e-9 {
            return Err(format!("settled: the camera moved {moved} m without input"));
        }
        Ok(())
    }
}

/// The drag or tilt input of a frame, as the `gesture_motion_*` rules read
/// it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct TurnInput {
    /// It turned the camera.
    turned: bool,
    /// Some was sent, also two fingers the touch input may not read as one.
    sent: bool,
}

/// What came between the pass of a surface and a check of
/// `step_after_passing_a_surface`.
#[derive(Clone, Copy, Default)]
struct SincePass {
    twist: bool,
    tilt: bool,
    drag: bool,
}

/// The distance back to `point` while it lies behind `camera` near its view
/// ray: as far off it as a turn of 0.02 rad about a point as far ahead as
/// `point` is behind, at least 10 m, leaves it; within the turn that keeps a
/// passed surface.
fn held_behind(point: Vec3, camera: &Transform) -> Option<f64> {
    let to_point = point - camera.translation;
    let along = to_point.dot(camera.forward());
    let off = (to_point - camera.forward() * along).length();
    let pivot = along.abs().max(PASS_THROUGH_MIN_DISTANCE);
    (along <= 0. && off <= 0.02 * (along.abs() + pivot)).then_some(-along)
}

const LOOK_AT_TARGET: Vec3 = Vec3::new(139.85, 35.58, 0.);
const LOOK_AT_OFFSET: Vec3 = Vec3::new(0., -3000., 1500.);

fn pose_event(pose: Pose) -> CameraEvent {
    let (height, pitch, distance) = match pose {
        Pose::Low => (30., -41., None),
        Pose::HighLookingUp => (2000., 10., None),
        // A target 1,000 m ahead of a camera 30 m below the ellipsoid.
        Pose::Under => (
            -30. + 1000. * (-41f64).to_radians().sin(),
            -41.,
            Some(1000.),
        ),
    };
    CameraEvent::Change {
        position: Some(Vec3::new(139.841, 35.5718, height)),
        orientation: Some(CameraOrientation {
            heading: Some(-70.),
            pitch: Some(pitch),
            roll: Some(0.),
        }),
        distance,
    }
}

#[derive(Debug)]
enum Expected {
    Exactly(f64),
    /// Within 0.1% and 1 cm: the level ground the engine measures to lies
    /// within millimeters of the raised ellipsoid that stands for it here.
    Within(f64),
    AtMost(f64),
}

/// The height of `camera` above the ellipsoid.
fn height_of(camera: &Transform) -> f64 {
    vec3_to_xyz(camera.translation)
        .to_lle(WGS84_64)
        .height
        .val()
}

/// `camera` moved `by` meters up its local vertical.
fn raised_along_normal(camera: &Transform, by: f64) -> Transform {
    let lle = vec3_to_xyz(camera.translation).to_lle(WGS84_64);
    let up = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_lle(lle));
    Transform {
        translation: camera.translation + up * by,
        ..*camera
    }
}

/// Whether `point` lies outside the ellipsoid raised by `raise` meters.
fn above_raised(point: Vec3, raise: f64) -> bool {
    let p = point / Vec3::new(WGS84_A + raise, WGS84_A + raise, WGS84_B + raise);
    p.dot(p) > 1.
}

/// Distance along the view ray of `camera` to the ellipsoid raised by
/// `raise` meters, when the ray meets it ahead from above.
fn raised_hit(camera: &Transform, raise: f64) -> Option<f64> {
    line_raised_ellipsoid_crossings(camera.translation, camera.forward(), raise)
        .map(|(near, _)| near)
        .filter(|near| *near > 0.)
}

/// [`expected_ellipsoid_pivot_distance`] over the ground `ground` meters
/// above the ellipsoid, level there.
fn expected_pivot_distance_over(camera: &Transform, ground: f64) -> Option<Expected> {
    let above = height_of(camera) - ground;
    if above > 0. {
        let distance = raised_hit(camera, ground).unwrap_or(above);
        return Some(Expected::Within(distance));
    }
    Some(Expected::AtMost(10.1 * (-above).max(1e-3)))
}

/// The distance the point a gesture takes from `camera` with nothing
/// measured must have: from above, the ellipsoid ahead, or straight down
/// when the view ray misses it; from below at most ten times the depth
/// (measured along the radius, within 1%).
fn expected_ellipsoid_pivot_distance(camera: &Transform) -> Option<Expected> {
    if above_ellipsoid(camera.translation) {
        let distance = view_ray_hit(camera).unwrap_or_else(|| distance_down(camera));
        return Some(Expected::Exactly(distance));
    }
    let up = camera.translation.normalize();
    let (_, out) = line_ellipsoid_roots(camera.translation, up);
    Some(Expected::AtMost(10.1 * out.max(1e-3)))
}

/// Runs `steps` from `start` and checks the rules.
fn run_case(
    start: Start,
    surface: Surface,
    collision: bool,
    steps: &[Step],
) -> Result<Reach, String> {
    run_case_with_spin(start, surface, collision, DEFAULT_SPIN_DURATION, steps)
}

/// [`run_case`] with the spin inertia lasting `spin_duration` ms.
fn run_case_with_spin(
    start: Start,
    surface: Surface,
    collision: bool,
    spin_duration: f32,
    steps: &[Step],
) -> Result<Reach, String> {
    let mut explorer = Explorer::new(start, surface, collision, spin_duration);
    let case = |steps: &[Step]| {
        format!(
            "start {start:?}, surface {surface:?}, collision {collision}, spin {spin_duration} ms, steps {steps:?}"
        )
    };
    for (i, step) in steps.iter().enumerate() {
        explorer
            .step(*step)
            .map_err(|e| format!("{e}; {}", case(&steps[..=i])))?;
    }
    explorer
        .settle()
        .map_err(|e| format!("{e}; {}", case(steps)))?;
    Ok(explorer.reach)
}

fn exploration_config() -> ProptestConfig {
    let mut config = ProptestConfig {
        source_file: Some(file!()),
        ..ProptestConfig::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = PR_CASES;
    }
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    config
}

/// The count per [`Reach`] state; an error when fewer than `min_cases`
/// cases reached one.
fn check_reached(counts: &[usize], min_cases: usize) -> Result<String, String> {
    let mut rare = vec![];
    let mut per_state = String::new();
    for (name, count) in Reach::NAMES.iter().zip(counts) {
        if *count < min_cases {
            rare.push(*name);
        }
        per_state.push_str(&format!(" {name}={count}"));
    }
    if !rare.is_empty() {
        return Err(format!(
            "fewer than {min_cases} cases reached {rare:?}; cases per state:{per_state}"
        ));
    }
    Ok(per_state)
}

/// Camera input in any order keeps the camera above the floor, keeps a zoom
/// with collision detection above the surface, keeps a tilt gesture turning
/// around one nearby point, and leaves the camera still once it stops.
#[test]
fn camera_input_keeps_its_rules_in_any_order() {
    let config = exploration_config();
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let counts = std::cell::RefCell::new(vec![0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        generate_spin_duration(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    let result = runner.run(&strategy, |((start, surface, collision), spin, steps)| {
        let reach = run_case_with_spin(start, surface, collision, spin, &steps)
            .map_err(TestCaseError::fail)?;
        for (sum, reached) in counts.borrow_mut().iter_mut().zip(reach.flags()) {
            *sum += usize::from(reached);
        }
        Ok(())
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    match check_reached(&counts.borrow(), min_cases) {
        Ok(per_state) => {
            writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
        }
        Err(e) => panic!("{e}"),
    }
}

/// The reachability check fails when a state falls below its minimum.
#[test]
fn the_exploration_fails_when_a_reach_state_falls_below_its_minimum() {
    let at_minimum = vec![MIN_CASES_PER_STATE; Reach::NAMES.len()];
    check_reached(&at_minimum, MIN_CASES_PER_STATE).unwrap();
    for (i, name) in Reach::NAMES.iter().enumerate() {
        let mut counts = at_minimum.clone();
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE).unwrap_err();
        assert!(e.contains(&format!("{name:?}")), "{e}");
    }
}
