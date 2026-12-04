//! Random sequences of camera input, run through the camera and touch systems
//! frame by frame, with the rules below checked after every frame and once
//! the input stops.
//!
//! The inputs are what a page sends: wheel events, one at a time or a frame
//! or a few apart while the zoom of the one before still moves the camera, a
//! held right drag, a left drag (spin), two fingers down that swipe in
//! parallel, pinch or stay still for a frame (touch gestures come only past a
//! threshold), `moveCamera` translations, `setCamera`, `flyTo` (at once or
//! animated), `lookAt`, `rotateAroundAxis` with and without an axis, a follow
//! that looks at its target and ends, and `enableCollisionDetection`
//! switched off or on, also during a zoom, or off for a dive of 8 fast
//! notches through the surface ahead. A wheel event, the mouse-down and the touch
//! start carry the distance the frontend's cache serves ([`Frontend`]):
//! measured at the present pose, nothing hit, or a sample measured at an
//! earlier pose the camera has only zoomed from since (also one whose refresh
//! landed after the camera moved on), sent as not current, as the distance
//! left from where the camera is, and as no distance once the camera zoomed
//! past it. The frontend measures the ellipsoid, terrain 30 m above it, or
//! the ellipsoid and a facade ahead of the start, which a view looking above
//! the horizon meets too. Cases start above and below the ellipsoid, looking
//! below and above the horizon.
//!
//! Rules, each failure message starting with its name:
//!
//! - `floor`: the camera never goes under `minimum_camera_radius()`.
//! - `zoom_never_passes_the_surface`: a frame that only zooms (the camera
//!   turns by less than 1e-6 rad, no translation runs, no camera event or
//!   flight moves it) and starts above the ellipsoid ends above it, unless a
//!   wheel or pinch input sent without collision detection still moves the
//!   camera.
//! - `pivot_on_view_ray`: from its first tilt frame until the drag or the two
//!   fingers end, a tilt gesture turns around one point, which stays on the
//!   view ray through frames without movement and through zoom, within 1e-6
//!   of the point's distance when the gesture took it or now, whichever is
//!   larger (or of 1 m, nearer).
//!   A translation, a camera event, a spin, or a zoom without collision
//!   detection that passes the point, makes the gesture take a new one.
//! - `pivot_near`: the point a gesture takes is at the distance the frontend
//!   measured when one is kept, else where the view ray meets the ellipsoid
//!   from above, as far along the ray as the surface is straight down when
//!   the ray misses the globe, or from below within ten times the depth (the
//!   distance zoom scales with), never where the ray leaves the globe on its
//!   far side. A point a tilt takes in the frame of a camera event, after
//!   the event moved the camera, is checked only against a kept distance.
//! - `settled`: once the input stops and the inertia ends, the camera stays
//!   still and keeps no tilt pivot.
//!
//! The known bugs it masks are in `known_bugs.rs`, each with an ignored
//! test; `NAVARA_UNMASK_KNOWN_BUGS=<KnownBug>,...|all` unmasks them. The
//! fixed counterexamples are tests in `regressions.rs`.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_camera exploration`.

mod known_bugs;
mod regressions;

use std::io::Write;

use bevy_ecs::world::Mut;
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use self::known_bugs::{KnownBug, KnownBugs};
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
}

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
    /// The right button held (pressed first if it is not, with the cache's
    /// sample) and the mouse moved by `dy` pixels this frame.
    MouseTilt(i8),
    MouseRelease,
    /// Two fingers down (put down first if they are not, with the cache's
    /// sample) moving `dy` pixels in parallel this frame.
    TouchSwipe(i8),
    /// The two fingers moving apart (`dx` > 0) or together.
    TouchPinch(i8),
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
    /// Collision detection switched off and 8 wheel events of -1000 a frame apart with
    /// the cache's sample: a dive through the surface ahead.
    Dive,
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
        4 => prop::sample::select(vec![-10i8, -5, 5, 10]).prop_map(Step::MouseTilt),
        1 => Just(Step::MouseRelease),
        4 => prop::sample::select(vec![-20i8, -10, 10, 20]).prop_map(Step::TouchSwipe),
        3 => prop::sample::select(vec![-15i8, 15]).prop_map(Step::TouchPinch),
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
    ]
}

fn generate_start() -> impl Strategy<Value = (Start, Surface, bool)> {
    let above = |height, pitch| Just(Start::Above { height, pitch });
    let below = |depth, pitch| Just(Start::Below { depth, pitch });
    (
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
        ],
        any::<bool>(),
    )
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
    /// A sample sent as not current.
    stale_sample,
    /// A sample sent as not current at a mouse-down or touch start.
    stale_sample_at_gesture_start,
    /// A sample served as no distance as the camera zoomed past it.
    passed_sample,
    /// A refresh that landed after the camera moved from where it started.
    late_sample,
    /// A sample of a surface sent while the view ray missed the ellipsoid.
    sample_looking_up,
    /// A sample of a surface nearer than the ellipsoid on the view ray.
    sample_off_the_ellipsoid,
    /// A camera event or a flight during a tilt gesture.
    camera_event_in_gesture,
    animated_flight,
    /// A left drag that turned the camera.
    spin_drag,
    at_floor,
}

/// The frontend's terrain distance cache, `TerrainDistanceCache.get` in
/// web/navara_three/src/pick/terrainDistance.ts, as the engine sees it; it
/// measures the ellipsoid here.
struct Frontend {
    /// The sample served, with the pose it was measured at.
    sample: Option<(Option<f64>, Transform)>,
    /// A refresh in flight, measured at the pose it started at.
    refresh: Option<(Option<f64>, Transform)>,
    /// How far above the ellipsoid the terrain lies.
    terrain: f64,
    /// A point on the facade and its normal, toward the start.
    facade: Option<(Vec3, Vec3)>,
}

/// How far `to` lies along the view direction of `from` when the camera
/// only zoomed between them (`cameraMoveBetween`'s `zoom`, 0 for `none`),
/// `None` when it turned or moved sideways.
fn zoomed_between(from: &Transform, to: &Transform) -> Option<f64> {
    let axes = |t: &Transform| [t.right(), t.up(), -t.forward()];
    let turned = axes(from).iter().zip(axes(to)).any(|(a, b)| {
        (*a - b)
            .to_array()
            .iter()
            .any(|component| component.abs() > 1e-9)
    });
    if turned {
        return None;
    }
    let moved = to.translation - from.translation;
    let along = moved.dot(from.forward());
    let off = (moved.length_squared() - along * along).max(0.).sqrt();
    (off <= 1e-6 * along.abs().max(1.)).then_some(along)
}

impl Frontend {
    fn new(surface: Surface, start: &Transform) -> Self {
        let facade = match surface {
            Surface::Facade(distance) => {
                let up = start.translation.normalize();
                let ahead = (start.forward() - up * start.forward().dot(up)).normalize();
                Some((start.translation + ahead * distance, -ahead))
            }
            Surface::Ellipsoid | Surface::Raised(_) => None,
        };
        let terrain = match surface {
            Surface::Raised(height) => height,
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

    /// The distance and `current` flag sent with an event.
    fn serve(
        &mut self,
        sample: Sample,
        camera: &Transform,
        reach: &mut Reach,
    ) -> (Option<f64>, bool) {
        let measured = Some((self.measure(camera), *camera));
        match sample {
            Sample::Measured => self.sample = measured,
            Sample::Nothing => self.sample = Some((None, *camera)),
            Sample::Cached => {
                let zoomed = self
                    .sample
                    .as_ref()
                    .is_some_and(|(_, pose)| zoomed_between(pose, camera).is_some());
                if !zoomed {
                    self.sample = measured;
                } else if self.refresh.is_none() {
                    self.refresh = measured;
                }
            }
        }
        let (distance, pose) = self.sample.expect("a sample");
        let forward = zoomed_between(&pose, camera).expect("measured or only zoomed since");
        let current = pose.translation == camera.translation && pose.rotation == camera.rotation;
        let left = distance.map(|distance| distance - forward);
        let passed = left.is_some_and(|left| left < 0.);
        if !current {
            reach.stale_sample = true;
        }
        if passed {
            reach.passed_sample = true;
        }
        let left = left.filter(|_| !passed);
        if let Some(left) = left {
            match view_ray_hit(camera) {
                None if above_ellipsoid(camera.translation) => reach.sample_looking_up = true,
                Some(ellipsoid) if left < ellipsoid - 1. => reach.sample_off_the_ellipsoid = true,
                _ => {}
            }
        }
        (left, current)
    }
}

/// Wheel and pinch input whose zoom may still move the camera.
#[derive(Clone, Copy, Default)]
struct ZoomInFlight {
    wheel: bool,
    pinch: bool,
    /// One of them was sent without collision detection.
    without_collision: bool,
    /// One of them zoomed out from above the ellipsoid looking above the
    /// horizon with a surface measured ahead.
    out_looking_up_at_a_surface: bool,
    /// Frames since the last one was sent: touch input reaches the camera a
    /// frame after the touch moves.
    frames: u32,
}

struct Explorer {
    rig: ZoomRig,
    frontend: Frontend,
    masked: KnownBugs,
    mouse_held: bool,
    fingers: Option<[Vec2; 2]>,
    /// The point the tilt gesture in progress took at its first tilt frame,
    /// and its distance then.
    pivot: Option<(Vec3, f64)>,
    zoom: ZoomInFlight,
    left_held: bool,
    /// This frame carries a camera event.
    camera_event: bool,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start, surface: Surface, collision: bool, masked: KnownBugs) -> Self {
        let mut rig = match start {
            Start::Above { height, pitch } => ZoomRig::over_tokyo_bay_at(height, pitch),
            Start::Below { depth, pitch } => ZoomRig::under_tokyo_bay(depth, pitch),
            Start::AboveFloor => {
                let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
                let radius = rig.camera().translation.length();
                rig.controller().minimum_zoom_distance = radius - 300.;
                rig
            }
        };
        rig.app.add_plugins(navara_input::InputPlugin);
        rig.controller().enable_collision_detection = collision;
        let frontend = Frontend::new(surface, &rig.camera());
        Self {
            rig,
            frontend,
            masked,
            mouse_held: false,
            fingers: None,
            pivot: None,
            zoom: ZoomInFlight::default(),
            left_held: false,
            camera_event: false,
            reach: Reach::default(),
        }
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

    /// Sends the distance the frontend serves with an event, as the input
    /// handling hands it to the camera.
    fn send_sample(&mut self, sample: Sample) -> bool {
        let camera = self.rig.camera();
        let (distance, current) = self.frontend.serve(sample, &camera, &mut self.reach);
        self.rig.set_terrain_distance(distance, current);
        current
    }

    /// A wheel or pinch input sent this frame, zooming out when `out`.
    fn zoom_input(&mut self, pinch: bool, out: bool) {
        if self.zooming() && !pinch {
            self.reach.wheel_during_zoom = true;
        }
        let collision = self.collision();
        let camera = self.rig.camera();
        let looking_up = above_ellipsoid(camera.translation) && view_ray_hit(&camera).is_none();
        let sample = self.rig.controller().terrain_hit_distance.is_some();
        let zoom = &mut self.zoom;
        zoom.out_looking_up_at_a_surface |= out && looking_up && sample;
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

    fn fingers_down(&mut self) -> Result<[Vec2; 2], String> {
        if let Some(fingers) = self.fingers {
            return Ok(fingers);
        }
        if !self.send_sample(Sample::Cached) {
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
        let kept = self.rig.controller().terrain_hit_distance;
        let point_before = self.orbit().tilt_pivot_distance;
        // A translation moves the camera after the tilt of the same frame,
        // and the gesture takes a new point once it ends.
        let translating = self.translating();
        let event = std::mem::take(&mut self.camera_event) || self.flying();
        self.rig.frame(FRAME);
        let translated = translating || self.translating() || event;
        let camera = self.rig.camera();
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
        if !self.mouse_held && self.fingers.is_none() || translating || event {
            self.pivot = None;
        }
        if let Some((pivot, distance)) = self.pivot {
            if (pivot - camera.translation).dot(camera.forward()) <= 0. {
                // A zoom without collision detection passed it.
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
        if self.pivot.is_none() && !translating {
            let orbit = self.orbit();
            // A tilt frame takes the gesture's point, as does any frame that
            // leaves a point kept where there was none (a two-finger move the
            // touch input reads as a tilt). A camera event clears it, so a
            // point kept after the event's frame was taken by a tilt in that
            // frame, after the event moved the camera: it is checked from
            // where the camera ends, and only against a kept distance.
            let kept_now = orbit.tilt_pivot_distance.is_some();
            let taken = if event {
                kept_now
            } else {
                tilt && orbit.is_tilting || point_before.is_none() && kept_now
            };
            if taken {
                let from = if event { &camera } else { &before };
                let distance = (orbit.pivot - from.translation).length();
                let expected = if event {
                    kept.map(Expected::Exactly)
                } else {
                    expected_pivot_distance(&before, kept)
                };
                if let Some(expected) = expected {
                    let wrong = match expected {
                        Expected::Exactly(d) => (distance - d).abs() > 1e-6 * d.max(1.),
                        Expected::AtMost(d) => distance > d,
                    };
                    if wrong {
                        return Err(format!(
                            "pivot_near: the gesture took a point {distance} m away, expected {expected:?}"
                        ));
                    }
                }
                if !above_ellipsoid(from.translation) {
                    self.reach.gesture_from_below = true;
                } else if view_ray_hit(from).is_none() {
                    self.reach.gesture_looking_above_the_horizon = true;
                }
                self.pivot = Some((orbit.pivot, distance));
            }
        }
        Ok(())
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
        if zoom_only && !zoom.without_collision && above_ellipsoid(before.translation) {
            let surface = view_ray_hit(before).unwrap_or_else(|| distance_down(before));
            if surface < NEAR_SURFACE {
                self.reach.wheel_near_surface_checked |= zoom.wheel;
                self.reach.pinch_near_surface_checked |= zoom.pinch;
            }
            // The kept distance no longer reaches the point the frontend
            // measured: the camera moved other than along the view ray since.
            let controller = self.rig.controller();
            let stale = match (
                controller.terrain_hit_distance,
                controller.terrain_hit_point,
            ) {
                (Some(distance), Some(point)) => {
                    let reached = before.translation + before.forward() * distance;
                    (reached - point).length() > 1e-6 * distance.max(1.)
                }
                _ => false,
            };
            let pinch_after_move = zoom.pinch && stale;
            let masked = pinch_after_move && self.masked.masks(KnownBug::PinchAfterMove)
                || zoom.out_looking_up_at_a_surface
                    && self.masked.masks(KnownBug::ZoomOutLookingUpAtASurface);
            if !above_ellipsoid(after.translation) && !masked {
                let input = match (zoom.wheel, zoom.pinch) {
                    (true, true) => "a wheel and a pinch",
                    (false, true) => "a pinch",
                    (true, false) => "a wheel",
                    (false, false) => "a frame without zoom input",
                };
                return Err(format!(
                    "zoom_never_passes_the_surface: {input} took the camera below the ellipsoid"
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
        self.send_sample(sample);
        let out = f64::from(delta) * self.rig.controller().zoom_speed > 0.;
        self.zoom_input(false, out);
        self.rig.send_wheel(delta);
        self.frame(false)
    }

    /// Sends a camera event and runs its frame.
    fn camera_event(&mut self, event: CameraEvent) -> Result<(), String> {
        if self.pivot.is_some() {
            self.reach.camera_event_in_gesture = true;
        }
        self.camera_event = true;
        self.rig.app.world_mut().write_message(event);
        self.frame(false)
    }

    /// Presses `button` with the cache's sample when no button is held, as
    /// the mouse-down carries it.
    fn press(&mut self, button: MouseButton) {
        if !self.mouse_held && !self.left_held && !self.send_sample(Sample::Cached) {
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
            Step::MouseTilt(dy) => {
                if !self.mouse_held {
                    self.press(MouseButton::Right);
                    self.mouse_held = true;
                }
                self.rig.app.world_mut().write_message(MouseMotion {
                    delta: [0., dy as f32].into(),
                });
                self.frame(true)?;
            }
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
            Step::MouseSpin(dx) => {
                if !self.left_held {
                    self.press(MouseButton::Left);
                    self.left_held = true;
                }
                self.rig.app.world_mut().write_message(MouseMotion {
                    delta: [dx as f32, 0.].into(),
                });
                if self.mouse_held {
                    // With the right button held too the drag tilts.
                    self.frame(true)?;
                } else {
                    // It turns the camera about the globe's center, so a tilt
                    // gesture held with two fingers takes a new point.
                    if self.pivot.is_some() {
                        self.reach.camera_event_in_gesture = true;
                    }
                    self.reach.spin_drag = true;
                    self.camera_event = true;
                    self.frame(false)?;
                }
            }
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
                for finger in &mut fingers {
                    finger.y += dy as f64;
                }
                self.fingers = Some(fingers);
                self.touch(navara_input::TouchState::Move, fingers);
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
                self.zoom_input(true, dx < 0);
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(false)?;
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
    /// camera stays still with no tilt pivot kept.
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
        if let Some(kept) = self.orbit().tilt_pivot_distance {
            return Err(format!(
                "settled: a tilt pivot {kept} m away is kept without a gesture"
            ));
        }
        Ok(())
    }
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
    AtMost(f64),
}

/// The distance the point a tilt gesture takes from `camera` must have: the
/// distance kept from the frontend; from above, the ellipsoid ahead, or
/// straight down when the view ray misses it; from below at most ten times
/// the depth (measured along the radius, within 1%).
fn expected_pivot_distance(camera: &Transform, kept: Option<f64>) -> Option<Expected> {
    if let Some(kept) = kept {
        return Some(Expected::Exactly(kept));
    }
    if above_ellipsoid(camera.translation) {
        let distance = view_ray_hit(camera).unwrap_or_else(|| distance_down(camera));
        return Some(Expected::Exactly(distance));
    }
    let up = camera.translation.normalize();
    let (_, out) = line_ellipsoid_roots(camera.translation, up);
    Some(Expected::AtMost(10.1 * out.max(1e-3)))
}

/// Runs `steps` from `start` and checks the rules, skipping the symptoms of
/// the `masked` known bugs.
fn run_case(
    start: Start,
    surface: Surface,
    collision: bool,
    steps: &[Step],
    masked: KnownBugs,
) -> Result<Reach, String> {
    let mut explorer = Explorer::new(start, surface, collision, masked);
    let case = |steps: &[Step]| {
        format!("start {start:?}, surface {surface:?}, collision {collision}, steps {steps:?}")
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
    let masked = KnownBugs::masked_unless_env();
    let mut runner = TestRunner::new(config);
    let counts = std::cell::RefCell::new(vec![0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    let result = runner.run(&strategy, |((start, surface, collision), steps)| {
        let reach =
            run_case(start, surface, collision, &steps, masked).map_err(TestCaseError::fail)?;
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
