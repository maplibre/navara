//! Random sequences of camera input, run through the camera and touch systems
//! frame by frame, with the rules below checked after every frame and once
//! the input stops.
//!
//! The inputs are what a page sends: wheel events (each with a distance the
//! frontend measured to the ellipsoid ahead, or nothing hit), a held right
//! drag, two fingers down that swipe in parallel, pinch or stay still for a
//! frame (touch gestures come only past a threshold), `moveCamera`
//! translations and `enableUndergroundZoom` switched on or off. Cases start
//! above and below the ellipsoid.
//!
//! Rules, each failure message starting with its name:
//!
//! - `floor`: the camera never goes under `minimum_camera_radius()`.
//! - `zoom_never_passes_the_surface`: without the option, a wheel input from
//!   above the ellipsoid leaves the camera above it.
//! - `pivot_on_view_ray`: from its first tilt frame until the drag or the two
//!   fingers end, a tilt gesture turns around one point, which stays on the
//!   view ray through frames without movement and through zoom. A
//!   translation, or an underground zoom that passes the point, makes the
//!   gesture take a new one.
//! - `pivot_near`: the point a gesture takes is at the distance the frontend
//!   measured when one is kept, else where the view ray meets the ellipsoid
//!   from above, or from below within ten times the depth (the distance zoom
//!   scales with), never where the ray leaves the globe on its far side.
//! - `settled`: once the input stops and the inertia ends, the camera stays
//!   still and keeps no tilt pivot.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_camera exploration`.

use std::io::Write;

use bevy_ecs::world::Mut;
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use super::*;

const PR_SEED: u64 = 7;
const PR_CASES: u32 = 128;
const MAX_STEPS: usize = 32;
/// Of every [`PR_CASES`] cases, how many must reach each [`Reach`] state.
const MIN_CASES_PER_STATE: usize = 3;
const FRAME: f64 = 1000. / 60.;

#[derive(Clone, Copy, Debug)]
enum Start {
    Above(f64),
    Below(f64),
    /// 2,000 m below the ellipsoid with `minimumZoomDistance` raised to
    /// 300 m below the camera.
    AboveFloor,
}

#[derive(Clone, Copy, Debug)]
enum Step {
    /// A wheel event with the distance the frontend measured to the
    /// ellipsoid ahead (`measured`), or with nothing hit; then the frames of
    /// its inertia.
    Wheel {
        delta: f32,
        measured: bool,
    },
    /// `count` such wheel events one after another, as a fast wheel sends.
    WheelBurst {
        delta: f32,
        count: u8,
    },
    Frames(u8),
    /// The right button held (pressed first if it is not) and the mouse
    /// moved by `dy` pixels this frame.
    MouseTilt(i8),
    MouseRelease,
    /// Two fingers down (put down first if they are not) moving `dy` pixels
    /// in parallel this frame.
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
}

fn generate_step() -> impl Strategy<Value = Step> {
    prop_oneof![
        4 => (prop::sample::select(vec![-1000., -100., -4., 4., 100., 1000.]), prop::bool::weighted(0.8))
            .prop_map(|(delta, measured)| Step::Wheel { delta, measured }),
        2 => (prop::sample::select(vec![-1000., -100., 100.]), 2u8..8)
            .prop_map(|(delta, count)| Step::WheelBurst { delta, count }),
        2 => (1u8..10).prop_map(Step::Frames),
        4 => prop::sample::select(vec![-10i8, -5, 5, 10]).prop_map(Step::MouseTilt),
        1 => Just(Step::MouseRelease),
        4 => prop::sample::select(vec![-20i8, -10, 10, 20]).prop_map(Step::TouchSwipe),
        2 => prop::sample::select(vec![-15i8, 15]).prop_map(Step::TouchPinch),
        3 => Just(Step::TouchGap),
        1 => Just(Step::TouchEnd),
        1 => (any::<bool>(), prop::sample::select(vec![50u16, 500]))
            .prop_map(|(forward, amount)| Step::Translate { forward, amount }),
        1 => Just(Step::ToggleOption),
    ]
}

fn generate_start() -> impl Strategy<Value = (Start, bool)> {
    (
        prop::sample::select(vec![
            Start::Above(8.),
            Start::Above(30.),
            Start::Above(2000.),
            Start::Below(30.),
            Start::Below(2000.),
            Start::AboveFloor,
        ]),
        any::<bool>(),
    )
}

/// States a case reached; the exploration fails when too few cases reach
/// one, since a rule over a state no case reaches passes vacuously.
#[derive(Clone, Copy, Default)]
struct Reach {
    below_with_option: bool,
    gesture_from_below: bool,
    touch_gap_in_gesture: bool,
    pinch_in_gesture: bool,
    wheel_in_gesture: bool,
    translate_in_gesture: bool,
    wheel_near_surface_without_option: bool,
    at_floor: bool,
}

impl Reach {
    const NAMES: [&'static str; 8] = [
        "below_with_option",
        "gesture_from_below",
        "touch_gap_in_gesture",
        "pinch_in_gesture",
        "wheel_in_gesture",
        "translate_in_gesture",
        "wheel_near_surface_without_option",
        "at_floor",
    ];

    fn flags(&self) -> [bool; 8] {
        [
            self.below_with_option,
            self.gesture_from_below,
            self.touch_gap_in_gesture,
            self.pinch_in_gesture,
            self.wheel_in_gesture,
            self.translate_in_gesture,
            self.wheel_near_surface_without_option,
            self.at_floor,
        ]
    }
}

struct Explorer {
    rig: ZoomRig,
    mouse_held: bool,
    fingers: Option<[Vec2; 2]>,
    /// The point the tilt gesture in progress took at its first tilt frame.
    pivot: Option<Vec3>,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start, option: bool) -> Self {
        let mut rig = match start {
            Start::Above(height) => ZoomRig::over_tokyo_bay(height),
            Start::Below(depth) => ZoomRig::under_tokyo_bay(depth, -41.),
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
            mouse_held: false,
            fingers: None,
            pivot: None,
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

    fn translating(&mut self) -> bool {
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let time = inertias
            .single(self.rig.app.world())
            .expect("one camera")
            .translate_time;
        time < self.rig.controller().translate_duration
    }

    fn option(&mut self) -> bool {
        self.rig.controller().enable_underground_zoom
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
        if !self.mouse_held && self.fingers.is_none() || translating {
            self.pivot = None;
        }
        if let Some(pivot) = self.pivot {
            if (pivot - camera.translation).dot(camera.forward()) <= 0. {
                // An underground zoom passed it.
                self.pivot = None;
            } else {
                let off = off_view_ray(&camera, pivot);
                if off.abs() > 1e-6 {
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
                }
                self.pivot = Some(orbit.pivot);
            }
        }
        Ok(())
    }

    fn step(&mut self, step: Step) -> Result<(), String> {
        let in_gesture = self.pivot.is_some();
        match step {
            Step::Wheel { delta, measured } => {
                let camera = self.rig.camera();
                let ahead = above_ellipsoid(camera.translation)
                    .then(|| line_ellipsoid_roots_hit(&camera))
                    .flatten();
                let sample = if measured { ahead } else { None };
                self.rig.set_terrain_distance(sample, true);
                let option = self.option();
                let from_above = above_ellipsoid(camera.translation);
                if in_gesture {
                    self.reach.wheel_in_gesture = true;
                }
                if !option && from_above && ahead.is_some_and(|d| d < 20.) {
                    self.reach.wheel_near_surface_without_option = true;
                }
                self.rig.send_wheel(delta);
                let mut translated = false;
                for _ in 0..18 {
                    translated |= self.translating();
                    self.frame(false)?;
                }
                let after = self.rig.camera();
                if !option && from_above && !translated && !above_ellipsoid(after.translation) {
                    return Err(format!(
                        "zoom_never_passes_the_surface: deltaY {delta} took the camera below the ellipsoid"
                    ));
                }
            }
            Step::WheelBurst { delta, count } => {
                for _ in 0..count {
                    self.step(Step::Wheel {
                        delta,
                        measured: true,
                    })?;
                }
            }
            Step::Frames(n) => {
                for _ in 0..n {
                    self.frame(false)?;
                }
            }
            Step::MouseTilt(dy) => {
                self.mouse_held = true;
                self.rig
                    .app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>()
                    .press(MouseButton::Right);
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
                if in_gesture {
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
            Step::ToggleOption => {
                let mut controller: Mut<CameraController> = self.rig.controller();
                controller.enable_underground_zoom = !controller.enable_underground_zoom;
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

/// Distance along the view ray of `camera` to the ellipsoid ahead, when the
/// ray meets it.
fn line_ellipsoid_roots_hit(camera: &Transform) -> Option<f64> {
    let radii = Vec3::new(WGS84_A, WGS84_A, WGS84_B);
    let (o, d) = (camera.translation / radii, camera.forward() / radii);
    let (a, b, c) = (d.dot(d), 2. * o.dot(d), o.dot(o) - 1.);
    let discriminant = b * b - 4. * a * c;
    (discriminant >= 0.)
        .then(|| (-b - discriminant.sqrt()) / (2. * a))
        .filter(|near| *near > 0.)
}

/// The distance the point a tilt gesture takes from `camera` must have: the
/// distance kept from the frontend, the ellipsoid ahead from above, and from
/// below at most ten times the depth (measured along the radius, within 1%).
/// `None` from above when the view ray misses the globe.
fn expected_pivot_distance(camera: &Transform, kept: Option<f64>) -> Option<Expected> {
    if let Some(kept) = kept {
        return Some(Expected::Exactly(kept));
    }
    if above_ellipsoid(camera.translation) {
        return line_ellipsoid_roots_hit(camera).map(Expected::Exactly);
    }
    let up = camera.translation.normalize();
    let (_, out) = line_ellipsoid_roots(camera.translation, up);
    Some(Expected::AtMost(10.1 * out.max(1e-3)))
}

fn run_case(start: Start, option: bool, steps: &[Step]) -> Result<Reach, String> {
    let mut explorer = Explorer::new(start, option);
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

/// Camera input in any order keeps the camera above the floor, keeps wheel
/// zoom without the option above the surface, keeps a tilt gesture turning
/// around one nearby point, and leaves the camera still once it stops.
#[test]
fn camera_input_keeps_its_rules_in_any_order() {
    let config = exploration_config();
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let counts = std::cell::Cell::new([0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    let result = runner.run(&strategy, |((start, option), steps)| {
        let reach = run_case(start, option, &steps).map_err(TestCaseError::fail)?;
        let mut sums = counts.get();
        for (sum, reached) in sums.iter_mut().zip(reach.flags()) {
            *sum += usize::from(reached);
        }
        counts.set(sums);
        Ok(())
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    match check_reached(&counts.get(), min_cases) {
        Ok(per_state) => {
            writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
        }
        Err(e) => panic!("{e}"),
    }
}

/// The reachability check fails when a state falls below its minimum.
#[test]
fn the_exploration_fails_when_a_reach_state_falls_below_its_minimum() {
    let at_minimum = [MIN_CASES_PER_STATE; Reach::NAMES.len()];
    check_reached(&at_minimum, MIN_CASES_PER_STATE).unwrap();
    for (i, name) in Reach::NAMES.iter().enumerate() {
        let mut counts = at_minimum;
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE).unwrap_err();
        assert!(e.contains(&format!("{name:?}")), "{e}");
    }
}
