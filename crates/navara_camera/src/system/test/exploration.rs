//! Random sequences of camera input, run through the camera and touch systems
//! frame by frame, with the rules below checked after every frame and once
//! the input stops.
//!
//! The inputs are what a page sends: wheel events, one at a time or a frame
//! or a few apart while the zoom of the one before still moves the camera, a
//! held right drag, two fingers down that swipe in parallel, pinch or stay
//! still for a frame (touch gestures come only past a threshold),
//! `moveCamera` translations and `enableUndergroundZoom` switched on or off,
//! also during a zoom. A wheel event, the mouse-down and the touch start
//! carry the distance the frontend's cache serves ([`Frontend`]): measured at
//! the present pose, nothing hit, or a sample measured at an earlier pose the
//! camera has only zoomed from since (also one whose refresh landed after the
//! camera moved on), sent as not current, as the distance left from where
//! the camera is, and as no distance once the camera zoomed past it. Cases start above and below the ellipsoid, looking below
//! and above the horizon.
//!
//! Rules, each failure message starting with its name:
//!
//! - `floor`: the camera never goes under `minimum_camera_radius()`.
//! - `zoom_never_passes_the_surface`: a frame that only zooms (the camera
//!   turns by less than 1e-6 rad and no translation runs) and starts above
//!   the ellipsoid ends above it, unless a wheel or pinch input sent with the
//!   option on still moves the camera.
//! - `pivot_on_view_ray`: from its first tilt frame until the drag or the two
//!   fingers end, a tilt gesture turns around one point, which stays on the
//!   view ray through frames without movement and through zoom, within 1e-6
//!   of the point's distance when the gesture took it (or of 1 m, nearer).
//!   A translation, or an underground zoom that passes the point, makes the
//!   gesture take a new one.
//! - `pivot_near`: the point a gesture takes is at the distance the frontend
//!   measured when one is kept, else where the view ray meets the ellipsoid
//!   from above, as far along the ray as the surface is straight down when
//!   the ray misses the globe, or from below within ten times the depth (the
//!   distance zoom scales with), never where the ray leaves the globe on its
//!   far side.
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
const MAX_STEPS: usize = 32;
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
    ToggleOption,
    /// The frontend's refresh in flight lands, measured at the pose it
    /// started at.
    RefreshLands,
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
        3 => (prop::sample::select(vec![-1000., -100., 100.]), 2u8..8, 1u8..4)
            .prop_map(|(delta, count, gap)| Step::WheelBurst { delta, count, gap }),
        3 => (1u8..20).prop_map(Step::Frames),
        4 => prop::sample::select(vec![-10i8, -5, 5, 10]).prop_map(Step::MouseTilt),
        1 => Just(Step::MouseRelease),
        4 => prop::sample::select(vec![-20i8, -10, 10, 20]).prop_map(Step::TouchSwipe),
        2 => prop::sample::select(vec![-15i8, 15]).prop_map(Step::TouchPinch),
        3 => Just(Step::TouchGap),
        1 => Just(Step::TouchEnd),
        1 => (any::<bool>(), prop::sample::select(vec![50u16, 500]))
            .prop_map(|(forward, amount)| Step::Translate { forward, amount }),
        1 => Just(Step::ToggleOption),
        1 => Just(Step::RefreshLands),
    ]
}

fn generate_start() -> impl Strategy<Value = (Start, bool)> {
    let above = |height, pitch| Just(Start::Above { height, pitch });
    let below = |depth, pitch| Just(Start::Below { depth, pitch });
    (
        prop_oneof![
            2 => above(3., -41.),
            2 => above(8., -41.),
            1 => above(30., -41.),
            1 => above(2000., -41.),
            1 => above(8., 20.),
            1 => above(2000., 10.),
            1 => below(30., -41.),
            1 => below(2000., -41.),
            1 => below(30., 20.),
            3 => Just(Start::AboveFloor),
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
    below_with_option,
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
    option_toggled_during_zoom,
    /// A sample sent as not current.
    stale_sample,
    /// A sample sent as not current at a mouse-down or touch start.
    stale_sample_at_gesture_start,
    /// A sample served as no distance as the camera zoomed past it.
    passed_sample,
    /// A refresh that landed after the camera moved from where it started.
    late_sample,
    at_floor,
}

/// The frontend's terrain distance cache, `TerrainDistanceCache.get` in
/// web/navara_three/src/pick/terrainDistance.ts, as the engine sees it; it
/// measures the ellipsoid here.
#[derive(Default)]
struct Frontend {
    /// The sample served, with the pose it was measured at.
    sample: Option<(Option<f64>, Transform)>,
    /// A refresh in flight, measured at the pose it started at.
    refresh: Option<(Option<f64>, Transform)>,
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
    /// The distance and `current` flag sent with an event.
    fn serve(
        &mut self,
        sample: Sample,
        camera: &Transform,
        reach: &mut Reach,
    ) -> (Option<f64>, bool) {
        let measured = || Some((view_ray_hit(camera), *camera));
        match sample {
            Sample::Measured => self.sample = measured(),
            Sample::Nothing => self.sample = Some((None, *camera)),
            Sample::Cached => {
                let zoomed = self
                    .sample
                    .as_ref()
                    .is_some_and(|(_, pose)| zoomed_between(pose, camera).is_some());
                if !zoomed {
                    self.sample = measured();
                } else if self.refresh.is_none() {
                    self.refresh = measured();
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
        (left.filter(|_| !passed), current)
    }
}

/// Wheel and pinch input whose zoom may still move the camera.
#[derive(Clone, Copy, Default)]
struct ZoomInFlight {
    wheel: bool,
    pinch: bool,
    /// One of them was sent with the option on.
    underground: bool,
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
    /// A translation ran since the frontend last sent a distance.
    translated_since_sample: bool,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start, option: bool, masked: KnownBugs) -> Self {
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
        rig.controller().enable_underground_zoom = option;
        Self {
            rig,
            frontend: Frontend::default(),
            masked,
            mouse_held: false,
            fingers: None,
            pivot: None,
            zoom: ZoomInFlight::default(),
            translated_since_sample: false,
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

    /// The zoom and translation inertia times.
    fn inertia_times(&mut self) -> (f32, f32) {
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.rig.app.world()).expect("one camera");
        (inertia.zoom_time, inertia.translate_time)
    }

    fn translating(&mut self) -> bool {
        let (_, time) = self.inertia_times();
        time < self.rig.controller().translate_duration
    }

    fn zooming(&mut self) -> bool {
        let (time, _) = self.inertia_times();
        time < self.rig.controller().zoom_inertia_duration()
    }

    fn option(&mut self) -> bool {
        self.rig.controller().enable_underground_zoom
    }

    /// Sends the distance the frontend serves with an event, as the input
    /// handling hands it to the camera.
    fn send_sample(&mut self, sample: Sample) -> bool {
        let camera = self.rig.camera();
        let (distance, current) = self.frontend.serve(sample, &camera, &mut self.reach);
        self.rig.set_terrain_distance(distance, current);
        self.translated_since_sample = false;
        current
    }

    /// A wheel or pinch input sent this frame.
    fn zoom_input(&mut self, pinch: bool) {
        if self.zooming() && !pinch {
            self.reach.wheel_during_zoom = true;
        }
        let option = self.option();
        let zoom = &mut self.zoom;
        if pinch {
            zoom.pinch = true;
        } else {
            zoom.wheel = true;
        }
        zoom.underground |= option;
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
        // A translation moves the camera after the tilt of the same frame,
        // and the gesture takes a new point once it ends.
        let translating = self.translating();
        self.rig.frame(FRAME);
        let translated = translating || self.translating();
        let camera = self.rig.camera();
        let floor = self.rig.controller().minimum_camera_radius();
        let radius = camera.translation.length();
        if radius < floor - 1e-6 {
            return Err(format!("floor: {} m under it", floor - radius));
        }
        if radius - floor < 100. {
            self.reach.at_floor = true;
        }
        if !above_ellipsoid(camera.translation) && self.option() {
            self.reach.below_with_option = true;
        }
        self.check_zoom(&before, &camera, translated)?;
        if !self.mouse_held && self.fingers.is_none() || translating {
            self.pivot = None;
        }
        if let Some((pivot, distance)) = self.pivot {
            if (pivot - camera.translation).dot(camera.forward()) <= 0. {
                // An underground zoom passed it.
                self.pivot = None;
            } else {
                let off = off_view_ray(&camera, pivot, distance.max(1.));
                if off > 1e-6 {
                    return Err(format!(
                        "pivot_on_view_ray: the gesture's point is {off} of its distance off the view ray"
                    ));
                }
            }
        }
        if tilt && self.pivot.is_none() && !translating {
            let orbit = self.orbit();
            if orbit.is_tilting {
                let distance = (orbit.pivot - before.translation).length();
                if let Some(expected) = expected_pivot_distance(&before, kept) {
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
        if zoom_only && !zoom.underground && above_ellipsoid(before.translation) {
            let surface = view_ray_hit(before).unwrap_or_else(|| distance_down(before));
            if surface < NEAR_SURFACE {
                self.reach.wheel_near_surface_checked |= zoom.wheel;
                self.reach.pinch_near_surface_checked |= zoom.pinch;
            }
            // The distance kept from before a translation is too long.
            let stale = zoom.pinch
                && self.translated_since_sample
                && self.rig.controller().terrain_hit_distance.is_some();
            if !above_ellipsoid(after.translation)
                && !(stale && self.masked.masks(KnownBug::PinchAfterTranslate))
            {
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
        self.zoom_input(false);
        self.rig.send_wheel(delta);
        self.frame(false)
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
                    if !self.send_sample(Sample::Cached) {
                        self.reach.stale_sample_at_gesture_start = true;
                    }
                    self.mouse_held = true;
                    self.rig
                        .app
                        .world_mut()
                        .resource_mut::<ButtonInput<MouseButton>>()
                        .press(MouseButton::Right);
                }
                self.rig.app.world_mut().write_message(MouseMotion {
                    delta: [0., dy as f32].into(),
                });
                self.frame(true)?;
            }
            Step::MouseRelease => {
                self.mouse_held = false;
                self.rig
                    .app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>()
                    .release(MouseButton::Right);
                self.frame(false)?;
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
                self.translated_since_sample = true;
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
            Step::ToggleOption => {
                if self.zooming() {
                    self.reach.option_toggled_during_zoom = true;
                }
                let mut controller: Mut<CameraController> = self.rig.controller();
                controller.enable_underground_zoom = !controller.enable_underground_zoom;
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
    option: bool,
    steps: &[Step],
    masked: KnownBugs,
) -> Result<Reach, String> {
    let mut explorer = Explorer::new(start, option, masked);
    for (i, step) in steps.iter().enumerate() {
        explorer.step(*step).map_err(|e| {
            format!(
                "{e}; start {start:?}, option {option}, steps {:?}",
                &steps[..=i]
            )
        })?;
    }
    explorer
        .settle()
        .map_err(|e| format!("{e}; start {start:?}, option {option}, steps {steps:?}"))?;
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
/// without the option above the surface, keeps a tilt gesture turning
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
    let result = runner.run(&strategy, |((start, option), steps)| {
        let reach = run_case(start, option, &steps, masked).map_err(TestCaseError::fail)?;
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
