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
//! the ellipsoid, terrain 30 m above it, or the ellipsoid and a facade
//! ahead of the start, which a view looking above the horizon meets too.
//! Cases start above and below the ellipsoid, looking below and above the
//! horizon.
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
//!   A translation, a camera event, a spin, or a zoom that brings the camera
//!   within the near plane of the point or past it, makes the gesture take a
//!   new one.
//! - `pivot_near`: a gesture's point the engine takes itself because nothing
//!   was measured (`CameraController::gesture_anchor` set in a frame) lies
//!   where the view ray meets the ellipsoid from above, as far along the ray
//!   as the surface is straight down when the ray misses the globe, or from
//!   below within ten times the depth (the distance zoom scales with), never
//!   where the ray leaves the globe on its far side. Not checked in a frame
//!   a camera event or a flight moves the camera.
//! - `step_after_passing_a_surface`: without collision detection, the first
//!   wheel input after a zoom carried the camera past the point the frontend
//!   last measured, while that point lies within 10 m behind the camera on
//!   its view ray (no turn, sideways move or programmatic move since, and no
//!   surface measured ahead since), moves the camera no further than one
//!   from 10 m away would (within 0.1%).
//! - `settled`: once the input stops and the inertia ends, the camera stays
//!   still.
//!
//! The fixed counterexamples are tests in `regressions.rs`.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_camera exploration`.

mod regressions;

use std::io::Write;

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
    animated_flight,
    /// A left drag that turned the camera.
    spin_drag,
    at_floor,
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
    mouse_held: bool,
    fingers: Option<[Vec2; 2]>,
    /// The point the tilt gesture in progress took at its first tilt frame,
    /// and its distance then.
    pivot: Option<(Vec3, f64)>,
    zoom: ZoomInFlight,
    /// The point the frontend last sent with an input.
    last_point: Option<Vec3>,
    /// Without collision detection, the point a zoom carried the camera past,
    /// until the first wheel input after it, a turn, a programmatic move or a
    /// surface measured ahead.
    passed: Option<Vec3>,
    left_held: bool,
    /// This frame carries a camera event.
    camera_event: bool,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start, surface: Surface, collision: bool) -> Self {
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
            mouse_held: false,
            fingers: None,
            pivot: None,
            zoom: ZoomInFlight::default(),
            last_point: None,
            passed: None,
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
            controller.set_terrain_sample(point, &camera);
            self.reach.gesture_sample_after_a_move = true;
        } else {
            controller.set_terrain_sample(point, &camera);
        }
        self.sent_point(point, &camera);
        current
    }

    /// Follows the point the frontend sent: a surface measured ahead ends
    /// the check after a pass.
    fn sent_point(&mut self, point: Option<Vec3>, camera: &Transform) {
        if point.is_some_and(|point| (point - camera.translation).dot(camera.forward()) > 0.) {
            self.passed = None;
        }
        self.last_point = point;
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
        // A translation moves the camera after the tilt of the same frame,
        // and the gesture takes a new point once it ends.
        let translating = self.translating();
        let event = std::mem::take(&mut self.camera_event) || self.flying();
        self.rig.frame(FRAME);
        let translated = translating || self.translating() || event;
        let camera = self.rig.camera();
        self.follow_pass(&before, &camera, translated);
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
            if let Some(expected) = expected_pivot_distance(&before) {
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
            if !above_ellipsoid(before.translation) {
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

    /// Notes the point the frontend last measured once a zoom without
    /// collision detection carries the camera past it along the view ray,
    /// and forgets it once the camera turns or moves otherwise.
    fn follow_pass(&mut self, before: &Transform, after: &Transform, moved: bool) {
        let turned = before.rotation.angle_between(after.rotation) > 1e-9;
        if moved || turned {
            self.passed = None;
            return;
        }
        if self.collision() || self.passed.is_some() {
            return;
        }
        if let Some(point) = self.last_point {
            let along = |camera: &Transform| (point - camera.translation).dot(camera.forward());
            if along(before) > 0. && along(after) <= 0. {
                self.passed = Some(point);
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
        if zoom_only && !zoom.without_collision && above_ellipsoid(before.translation) {
            let surface = view_ray_hit(before).unwrap_or_else(|| distance_down(before));
            if surface < NEAR_SURFACE {
                self.reach.wheel_near_surface_checked |= zoom.wheel;
                self.reach.pinch_near_surface_checked |= zoom.pinch;
            }
            if !above_ellipsoid(after.translation) {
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
        // The frontend measures nothing for a wheel while a flight it asked
        // for moves the camera.
        if !self.flying() {
            self.send_sample(sample, false);
        }
        self.zoom_input(false);
        let camera = self.rig.camera();
        let after_a_pass = (!self.collision())
            .then_some(self.passed.take())
            .flatten()
            .filter(|point| {
                let to_point = *point - camera.translation;
                let along = to_point.dot(camera.forward());
                let off = (to_point - camera.forward() * along).length();
                (-10. ..=0.).contains(&along) && off <= 1e-6 * along.abs().max(1.)
            });
        self.rig.send_wheel(delta);
        self.frame(false)?;
        if after_a_pass.is_some() {
            let zoom_speed = self.rig.controller().zoom_speed;
            let bound = zoom_step(f64::from(delta), zoom_speed, PASS_THROUGH_MIN_DISTANCE).abs();
            let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
            let step = inertias
                .single(self.rig.app.world())
                .expect("one camera")
                .zoom
                .abs();
            self.reach.step_checked_after_passing_a_surface = true;
            if step > 1.001 * bound + 1e-9 {
                return Err(format!(
                    "step_after_passing_a_surface: deltaY {delta} right after passing the surface measured moves the camera {step} m, from 10 m away {bound} m"
                ));
            }
        }
        Ok(())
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
            Step::MouseTilt(dy) => {
                if !self.mouse_held {
                    self.press(MouseButton::Right);
                    self.mouse_held = true;
                } else {
                    self.gesture_move();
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
                } else {
                    self.gesture_move();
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
                self.gesture_move();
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
                // A pinch move carries the zoom's sample, unless a flight
                // moves the camera.
                if !self.flying() {
                    self.send_sample(Sample::Cached, false);
                }
                self.zoom_input(true);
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

/// The distance the point a gesture takes from `camera` with nothing
/// measured must have: from above, the ellipsoid ahead, or straight down
/// when the view ray misses it; from below at most ten times the depth
/// (measured along the radius, within 1%).
fn expected_pivot_distance(camera: &Transform) -> Option<Expected> {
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
    let mut explorer = Explorer::new(start, surface, collision);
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
    let mut runner = TestRunner::new(config);
    let counts = std::cell::RefCell::new(vec![0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    let result = runner.run(&strategy, |((start, surface, collision), steps)| {
        let reach = run_case(start, surface, collision, &steps).map_err(TestCaseError::fail)?;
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
