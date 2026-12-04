//! Random sequences of wheel, pinch and two-finger tilt input mixed with
//! programmatic camera moves (`moveCamera`, `setCamera`, `lookAt`,
//! `flyTo`), run through the touch and camera systems frame by frame, with
//! the zoom rule checked after every frame.
//!
//! A wheel event and a touch start carry the distance the frontend serves
//! ([`Frontend`]): the ellipsoid ahead, something half way to it, a facade
//! 30 m ahead (also when the camera looks past the globe), nothing, or the
//! sample it keeps, sent as not current while the camera has only moved
//! along its view direction since. Cases start looking down, or looking up
//! from just above the ground. A cached sample's refresh, which
//! lands later with a sample of a later pose, is not modelled: it serves a
//! sample the camera moved less from.
//!
//! Rule, its failure message starting with its name:
//!
//! - `zoom_never_passes_the_surface`: a frame that only zooms (the camera
//!   turns by less than 1e-6 rad and no translation moves it) and starts
//!   above the ellipsoid ends above it.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_camera zoom_exploration`.

use std::io::Write;

use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use super::*;

const PR_SEED: u64 = 1;
const PR_CASES: u32 = 128;
const MAX_STEPS: usize = 40;
/// Of every [`PR_CASES`] cases, how many must reach each [`Reach`] state;
/// at least one whatever the number of cases.
const MIN_CASES_PER_STATE: usize = 5;
const FRAME: f64 = 1000. / 60.;
/// How far ahead a [`Sample::Facade`] is, in meters.
const FACADE: f64 = 30.;
/// About how far a `moveCamera` of amount 1 moves the camera at 60 fps over
/// the default 500 ms.
const TRANSLATE_PER_AMOUNT: f64 = 6.9;

/// Where the fingers come down, in canvas pixels.
const FINGERS: [navara_math::Vec2; 2] = [
    navara_math::Vec2::new(590., 360.),
    navara_math::Vec2::new(690., 360.),
];

/// The camera a case starts from, over Tokyo Bay.
#[derive(Clone, Copy, Debug)]
struct Start {
    height: f64,
    pitch: f64,
}

/// What the frontend's sample is, for a wheel event or a touch start.
#[derive(Clone, Copy, Debug)]
enum Sample {
    /// What the frontend's cache serves: its kept sample while the camera
    /// has not moved or only moved along its view direction since, else
    /// the ellipsoid ahead, measured now.
    Cached,
    /// Measured now: the ellipsoid ahead.
    Ground,
    /// Measured now: something half way to the ellipsoid.
    Nearer,
    /// Measured now: a facade [`FACADE`] meters ahead, or the ellipsoid
    /// when that is nearer; from above the ellipsoid, wherever the camera
    /// looks.
    Facade,
    /// Measured now: nothing hit.
    Miss,
}

#[derive(Clone, Copy, Debug)]
enum Jump {
    SetCamera,
    LookAt,
    /// A 300 ms flight.
    FlyTo,
    /// A flight of no duration.
    FlyToAtOnce,
}

#[derive(Clone, Debug)]
enum Step {
    /// A wheel event of this `deltaY`.
    Wheel {
        delta: f32,
        sample: Sample,
    },
    /// Two fingers come down; fingers already down lift first.
    TouchStart(Sample),
    /// The fingers move apart (positive) or together by this many pixels
    /// each, in one frame; they come down first with a cached sample.
    Pinch(i8),
    /// The fingers move down (positive) or up by this many pixels, in one
    /// frame: a tilt.
    TwoFingerSwipe(i8),
    TouchEnd,
    /// Two fingers come down (fingers already down lift first), and a
    /// `moveCamera` forward of `percent` of the distance to what the
    /// frontend measured runs to its end while they stay down.
    TranslateInGesture {
        sample: Sample,
        percent: u8,
    },
    /// A wheel event of `delta` carrying `sample`, ten frames for its zoom,
    /// a `moveCamera` forward of `percent` of the distance to what the
    /// frontend measured that runs to its end, then another wheel event of
    /// `delta` with a cached sample.
    TranslateInWheelStream {
        delta: f32,
        sample: Sample,
        percent: u8,
    },
    /// `moveCamera` by an amount that moves the camera about `percent` of
    /// the distance to the point the frontend last measured (else to the
    /// surface ahead, else of its height), then `frames` frames (30 let it
    /// end).
    Translate {
        direction: CameraDirection,
        percent: u8,
        frames: u8,
    },
    /// The camera moved to `height` meters above the start's place.
    Jump {
        jump: Jump,
        height: u16,
    },
    Frames(u8),
}

fn generate_sample() -> impl Strategy<Value = Sample> {
    prop_oneof![
        3 => Just(Sample::Cached),
        1 => Just(Sample::Ground),
        3 => Just(Sample::Nearer),
        3 => Just(Sample::Facade),
        1 => Just(Sample::Miss),
    ]
}

fn generate_step() -> impl Strategy<Value = Step> {
    use CameraDirection::*;
    let wheel = || prop::sample::select(vec![-1000f32, -300., -100., -10., 100., 1000.]);
    let direction = prop_oneof![
        6 => Just(Forward),
        1 => Just(Backward),
        1 => Just(Right),
        1 => Just(Up),
        1 => Just(Down),
    ];
    let jump = prop::sample::select(vec![
        Jump::SetCamera,
        Jump::LookAt,
        Jump::FlyTo,
        Jump::FlyToAtOnce,
    ]);
    prop_oneof![
        3 => (wheel(), generate_sample()).prop_map(|(delta, sample)| Step::Wheel { delta, sample }),
        1 => (wheel(), generate_sample(), 1u8..=200).prop_map(|(delta, sample, percent)| {
            Step::TranslateInWheelStream { delta, sample, percent }
        }),
        1 => generate_sample().prop_map(Step::TouchStart),
        2 => (generate_sample(), 1u8..=200)
            .prop_map(|(sample, percent)| Step::TranslateInGesture { sample, percent }),
        5 => prop_oneof![3 => 1i8..=30, 1 => -30i8..=-1].prop_map(Step::Pinch),
        1 => prop_oneof![1i8..=20, -20i8..=-1].prop_map(Step::TwoFingerSwipe),
        1 => Just(Step::TouchEnd),
        4 => (direction, 1u8..=200, prop_oneof![2 => Just(1u8), 1 => 2u8..=29, 2 => Just(30u8)])
            .prop_map(|(direction, percent, frames)| Step::Translate { direction, percent, frames }),
        1 => (jump, 10u16..=3000).prop_map(|(jump, height)| Step::Jump { jump, height }),
        3 => (1u8..=40).prop_map(Step::Frames),
    ]
}

fn generate_start() -> impl Strategy<Value = Start> {
    let looking_down = (
        prop::sample::select(vec![30., 500., 2000.]),
        prop::sample::select(vec![-41., -80.]),
    );
    let looking_up = (prop::sample::select(vec![1.7, 5.]), Just(20.));
    prop_oneof![looking_down, looking_up].prop_map(|(height, pitch)| Start { height, pitch })
}

/// How the camera moved between two poses, as `cameraMoveBetween`
/// (`web/navara_three/src/pick/terrainDistance.ts`) tells it from the
/// camera's world matrix.
#[derive(PartialEq)]
enum CameraMove {
    None,
    /// Along its view direction only.
    Zoom,
    Other,
}

fn camera_move_between(from: &Transform, to: &Transform) -> CameraMove {
    if from == to {
        return CameraMove::None;
    }
    if from.rotation.angle_between(to.rotation) > 1e-9 {
        return CameraMove::Other;
    }
    let moved = to.translation - from.translation;
    let along = moved.dot(from.forward());
    let off = (moved - from.forward() * along).length();
    if off <= 1e-6 * along.abs().max(1.) {
        CameraMove::Zoom
    } else {
        CameraMove::Other
    }
}

/// Distance along the view ray to the ellipsoid ahead, if it meets it.
fn view_ray_hit(camera: &Transform) -> Option<f64> {
    let radii = Vec3::new(WGS84_A, WGS84_A, WGS84_B);
    let (o, d) = (camera.translation / radii, camera.forward() / radii);
    let (a, b, c) = (d.dot(d), 2. * o.dot(d), o.dot(o) - 1.);
    let discriminant = b * b - 4. * a * c;
    if discriminant < 0. {
        return None;
    }
    let near = (-b - discriminant.sqrt()) / (2. * a);
    (near > 0.).then_some(near)
}

/// The frontend's side of the distance samples, as the page's
/// `TerrainDistanceCache.get` serves them within its age limit: it measures
/// the ellipsoid ahead of a camera above it, and serves the sample it keeps
/// while the camera has only moved along its view direction since.
#[derive(Default)]
struct Frontend {
    /// The kept sample and the camera pose it was measured at.
    kept: Option<(Option<f64>, Transform)>,
}

impl Frontend {
    /// The distance and whether it was measured at `camera`.
    fn serve(&mut self, sample: Sample, camera: &Transform) -> (Option<f64>, bool) {
        if let (Sample::Cached, Some((distance, pose))) = (sample, self.kept) {
            match camera_move_between(&pose, camera) {
                CameraMove::None => return (distance, true),
                CameraMove::Zoom => return (distance, false),
                CameraMove::Other => {}
            }
        }
        let above = above_ellipsoid(camera.translation);
        let ground = above.then(|| view_ray_hit(camera)).flatten();
        let distance = match sample {
            Sample::Cached | Sample::Ground => ground,
            Sample::Nearer => ground.map(|d| 0.5 * d),
            Sample::Facade => above.then(|| ground.map_or(FACADE, |d| d.min(FACADE))),
            Sample::Miss => None,
        };
        self.kept = Some((distance, *camera));
        (distance, true)
    }

    /// The point the kept sample reached.
    fn point(&self) -> Option<Vec3> {
        let (distance, pose) = self.kept?;
        Some(pose.translation + pose.forward() * distance?)
    }

    /// Whether the camera is past the point the kept sample reached.
    fn passed(&self, camera: &Transform) -> bool {
        self.point()
            .is_some_and(|point| (point - camera.translation).dot(camera.forward()) <= 0.)
    }
}

/// The input a frame carries, for the failure message and the reach states.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Input {
    None,
    Wheel,
    Pinch,
    Tilt,
    Translate,
}

macro_rules! reach_states {
    ($($(#[$doc:meta])* $name:ident,)*) => {
        /// The states a case reached: an invariant over a state no case
        /// reaches passes vacuously.
        #[derive(Default)]
        struct Reach {
            $($(#[$doc])* $name: bool,)*
        }

        impl Reach {
            const NAMES: &[&str] = &[$(stringify!($name),)*];

            fn flags(&self) -> Vec<bool> {
                vec![$(self.$name,)*]
            }
        }
    };
}

reach_states! {
    /// A pinch frame checked after a translation moved the camera since
    /// the last sample.
    pinch_after_translation,
    /// A pinch frame checked after `setCamera`, `lookAt` or `flyTo` moved
    /// the camera since the last sample.
    pinch_after_jump,
    /// A wheel frame checked with a sample sent as not current after a
    /// translation moved the camera since it.
    wheel_with_older_sample_after_translation,
    /// A wheel or pinch frame checked once the camera passed the point the
    /// frontend's kept sample reached.
    zoom_past_the_sample,
    /// A wheel frame checked with that sample sent as not current.
    wheel_with_older_sample_past_it,
    /// A pinch frame checked after the same fingers tilted the camera.
    pinch_after_tilt,
    /// A wheel or pinch frame checked within 50 m of the surface ahead.
    zoom_near_the_surface,
    /// A wheel or pinch zoom-out frame checked looking past the globe with
    /// a distance kept.
    zoom_out_looking_past_the_globe_at_a_surface,
}

struct Explorer {
    rig: ZoomRig,
    start: Start,
    frontend: Frontend,
    fingers: Option<[navara_math::Vec2; 2]>,
    translated_since_sample: bool,
    jumped_since_sample: bool,
    older_sample: bool,
    tilted_with_fingers: bool,
    /// Whether the last wheel or pinch input zooms out.
    zooming_out: bool,
    next_flight: u32,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start) -> Self {
        let mut rig = ZoomRig::with_camera(start.change(start.height));
        rig.app.add_plugins(navara_input::InputPlugin);
        Self {
            rig,
            start,
            frontend: Frontend::default(),
            fingers: None,
            translated_since_sample: false,
            jumped_since_sample: false,
            older_sample: false,
            tilted_with_fingers: false,
            zooming_out: false,
            next_flight: 1,
            reach: Reach::default(),
        }
    }

    fn inertia(&mut self) -> (Vec3, f32) {
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.rig.app.world()).expect("one camera");
        (inertia.translate, inertia.translate_time)
    }

    fn send_sample(&mut self, sample: Sample) {
        let camera = self.rig.camera();
        let (distance, current) = self.frontend.serve(sample, &camera);
        self.rig.set_terrain_distance(distance, current);
        self.older_sample = !current;
        if current {
            self.translated_since_sample = false;
            self.jumped_since_sample = false;
        }
    }

    fn touch(&mut self, state: navara_input::TouchState, fingers: [navara_math::Vec2; 2]) {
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

    fn fingers_down(&mut self, sample: Sample) -> Result<[navara_math::Vec2; 2], String> {
        self.send_sample(sample);
        self.touch(navara_input::TouchState::Start, FINGERS);
        self.fingers = Some(FINGERS);
        self.tilted_with_fingers = false;
        self.frame(Input::None)?;
        Ok(FINGERS)
    }

    fn lift(&mut self) -> Result<(), String> {
        if let Some(fingers) = self.fingers.take() {
            self.touch(navara_input::TouchState::End, fingers);
            self.frame(Input::None)?;
        }
        Ok(())
    }

    /// Runs a frame and checks `zoom_never_passes_the_surface` over it.
    fn frame(&mut self, input: Input) -> Result<(), String> {
        let before = self.rig.camera();
        let (_, time_before) = self.inertia();
        let kept = self.rig.controller().terrain_hit_distance.is_some();
        self.rig.frame(FRAME);
        let after = self.rig.camera();
        let (translate, time_after) = self.inertia();
        let translated =
            input == Input::Translate || (translate != Vec3::ZERO && time_after != time_before);
        let zoom_only = !translated && before.rotation.angle_between(after.rotation) < 1e-6;
        if !zoom_only || !above_ellipsoid(before.translation) {
            return Ok(());
        }
        let zoom = matches!(input, Input::Wheel | Input::Pinch);
        let reach = &mut self.reach;
        if input == Input::Pinch {
            reach.pinch_after_translation |= self.translated_since_sample;
            reach.pinch_after_jump |= self.jumped_since_sample;
            reach.pinch_after_tilt |= self.tilted_with_fingers;
        }
        if input == Input::Wheel && self.older_sample {
            reach.wheel_with_older_sample_after_translation |= self.translated_since_sample;
            reach.wheel_with_older_sample_past_it |= self.frontend.passed(&before);
        }
        if zoom {
            reach.zoom_past_the_sample |= self.frontend.passed(&before);
            reach.zoom_near_the_surface |= view_ray_hit(&before).is_some_and(|d| d < 50.);
            reach.zoom_out_looking_past_the_globe_at_a_surface |=
                self.zooming_out && kept && view_ray_hit(&before).is_none();
        }
        if !above_ellipsoid(after.translation) {
            return Err(format!(
                "zoom_never_passes_the_surface: a frame of {input:?} took the camera below the ellipsoid"
            ));
        }
        Ok(())
    }

    fn step(&mut self, step: &Step) -> Result<(), String> {
        match *step {
            Step::Wheel { delta, sample } => {
                self.send_sample(sample);
                self.zooming_out = delta > 0.;
                self.rig.send_wheel(delta);
                self.frame(Input::Wheel)?;
            }
            Step::TouchStart(sample) => {
                self.lift()?;
                self.fingers_down(sample)?;
            }
            Step::Pinch(dx) => {
                let mut fingers = match self.fingers {
                    Some(fingers) => fingers,
                    None => self.fingers_down(Sample::Cached)?,
                };
                fingers[0].x -= dx as f64;
                fingers[1].x += dx as f64;
                self.fingers = Some(fingers);
                self.zooming_out = dx < 0;
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(Input::Pinch)?;
            }
            Step::TwoFingerSwipe(dy) => {
                let mut fingers = match self.fingers {
                    Some(fingers) => fingers,
                    None => self.fingers_down(Sample::Cached)?,
                };
                for finger in &mut fingers {
                    finger.y += dy as f64;
                }
                self.fingers = Some(fingers);
                self.tilted_with_fingers = true;
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(Input::Tilt)?;
            }
            Step::TouchEnd => self.lift()?,
            Step::TranslateInWheelStream {
                delta,
                sample,
                percent,
            } => {
                self.step(&Step::Wheel { delta, sample })?;
                self.step(&Step::Frames(10))?;
                self.step(&Step::Translate {
                    direction: CameraDirection::Forward,
                    percent,
                    frames: 30,
                })?;
                self.step(&Step::Wheel {
                    delta,
                    sample: Sample::Cached,
                })?;
            }
            Step::TranslateInGesture { sample, percent } => {
                self.step(&Step::TouchStart(sample))?;
                self.step(&Step::Translate {
                    direction: CameraDirection::Forward,
                    percent,
                    frames: 30,
                })?;
            }
            Step::Translate {
                direction,
                percent,
                frames,
            } => {
                self.translated_since_sample = true;
                let camera = self.rig.camera();
                let height = CRS::Geocentric
                    .to_lle(WGS84_64, camera.translation, 0.)
                    .height
                    .val();
                let span = self
                    .frontend
                    .point()
                    .map(|point| (point - camera.translation).length())
                    .or_else(|| view_ray_hit(&camera))
                    .unwrap_or(height.abs());
                self.rig
                    .app
                    .world_mut()
                    .write_message(CameraEvent::Translate {
                        amount: percent as f64 / 100. * span / TRANSLATE_PER_AMOUNT,
                        direction: CamDirType::Standard(direction),
                    });
                self.frame(Input::Translate)?;
                for _ in 1..frames {
                    self.frame(Input::None)?;
                }
            }
            Step::Jump { jump, height } => {
                self.jumped_since_sample = true;
                let height = height as f64;
                let event = match jump {
                    Jump::SetCamera => self.start.change(height),
                    Jump::LookAt => CameraEvent::LookAt {
                        target: Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, 0.),
                        offset: Vec3::new(0., -height, height),
                    },
                    Jump::FlyTo | Jump::FlyToAtOnce => {
                        let CameraEvent::Change {
                            position,
                            orientation,
                            ..
                        } = self.start.change(height)
                        else {
                            unreachable!()
                        };
                        self.next_flight += 1;
                        CameraEvent::FlyTo {
                            position,
                            orientation,
                            duration: Some(match jump {
                                Jump::FlyTo => 300.,
                                _ => 0.,
                            }),
                            max_height: None,
                            distance: None,
                            easing: None,
                            id: self.next_flight,
                        }
                    }
                };
                self.rig.app.world_mut().write_message(event);
                self.frame(Input::None)?;
            }
            Step::Frames(n) => {
                for _ in 0..n {
                    self.frame(Input::None)?;
                }
            }
        }
        Ok(())
    }
}

/// Longitude and latitude of the place cases start over.
const TOKYO_BAY: (f64, f64) = (139.841, 35.5718);

impl Start {
    /// `setCamera` to `height` meters above the start's place, at its pitch.
    fn change(self, height: f64) -> CameraEvent {
        CameraEvent::Change {
            position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, height)),
            orientation: Some(CameraOrientation {
                heading: Some(-70.),
                pitch: Some(self.pitch),
                roll: Some(0.),
            }),
            distance: None,
        }
    }
}

fn run_case(start: Start, steps: &[Step]) -> Result<Reach, String> {
    let mut explorer = Explorer::new(start);
    for (i, step) in steps.iter().enumerate() {
        explorer
            .step(step)
            .map_err(|e| format!("{e}; at step {i} of {start:?}: {steps:?}"))?;
    }
    Ok(explorer.reach)
}

/// A fixed seed and [`PR_CASES`] cases unless `PROPTEST_RNG_SEED` and
/// `PROPTEST_CASES` say otherwise; failing seeds go to
/// `proptest-regressions/` and are replayed first.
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

/// Runs the exploration under `config`: fails on the first case that breaks
/// the rule, or when too few cases reach a [`Reach`] state.
fn explore(config: ProptestConfig) -> Result<(), String> {
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let cases_reaching = std::cell::RefCell::new(vec![0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    runner
        .run(&strategy, |(start, steps)| {
            let reach = run_case(start, &steps).map_err(TestCaseError::fail)?;
            for (count, reached) in cases_reaching.borrow_mut().iter_mut().zip(reach.flags()) {
                *count += usize::from(reached);
            }
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    let per_state = check_reached(&cases_reaching.borrow(), min_cases)?;
    // Written past the test harness's capture so that every run shows it.
    writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
    Ok(())
}

/// The count per [`Reach`] state, as printed; an error when fewer than
/// `min_cases` cases reached a state.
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

/// Wheel, pinch and two-finger tilt input mixed with `moveCamera`,
/// `setCamera`, `lookAt` and `flyTo` in any order never lets a zoom take
/// the camera from above the ellipsoid to below it.
#[test]
fn zoom_from_above_never_passes_the_surface() {
    if let Err(e) = explore(exploration_config()) {
        panic!("{e}");
    }
}

/// A reach state below its minimum count fails the exploration.
#[test]
fn a_reach_state_below_its_minimum_fails() {
    let at_minimum = vec![MIN_CASES_PER_STATE; Reach::NAMES.len()];
    check_reached(&at_minimum, MIN_CASES_PER_STATE).unwrap();
    for (i, name) in Reach::NAMES.iter().enumerate() {
        let mut counts = at_minimum.clone();
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE).unwrap_err();
        assert!(e.contains(&format!("reached [{name:?}]")), "{e}");
    }
}

/// The fingers go down 500 m above the surface, a translation moves the
/// camera forward, and pinches follow: each scales with the distance left
/// from where the translation took the camera.
#[test]
fn a_pinch_after_a_translation_stays_above_the_surface() {
    let mut steps = vec![
        Step::TouchStart(Sample::Ground),
        Step::Translate {
            direction: CameraDirection::Forward,
            percent: 45,
            frames: 40,
        },
    ];
    for _ in 0..22 {
        steps.extend([Step::Pinch(15), Step::Frames(8)]);
    }
    let start = Start {
        height: 500.,
        pitch: -41.,
    };
    run_case(start, &steps).unwrap();
}
