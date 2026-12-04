//! Random sequences of camera input and programmatic camera moves, run
//! through the touch and camera systems frame by frame against a frontend
//! that serves terrain samples as the page does, with the zoom rules checked
//! after every frame.
//!
//! The frontend ([`Frontend`]) mirrors `TerrainSampleCache.get` and
//! `registerInputEvents` (`web/navara_three/src/pick/terrainSample.ts`,
//! `web/navara_three/src/input.ts`). A wheel event and a touch start carry
//! the point it serves and start a gesture; a two-finger move carries one
//! for the zoom only; a wheel event or a move carries none while its own
//! follow flag is set or a flight it asked for has not reported its end. It
//! measures again, blocking, when it has no sample, when the sample's point
//! lies behind the camera or more than a pixel off the view direction (a
//! sample that hit nothing: once the camera turned or moved sideways), or
//! when its sample is older than 250 ms with no readback in flight;
//! otherwise it serves the sample it keeps and starts a readback of the
//! present view, which lands two frames later or at a
//! [`Step::RefreshLands`]. What it hits is the terrain (the ellipsoid raised
//! by 0 or 300 m) or a ball it put there when it measured something half way
//! to the terrain or a facade 30 m ahead (also when the view misses the
//! globe); or nothing. Programmatic moves (`moveCamera`, `setCamera`,
//! `lookAt`, `flyTo`, auto-rotation, follow mode) come between inputs, and
//! in the frame of an input after its sample was measured (also a
//! `setCamera` that only pitches the view). Cases start looking down,
//! looking up from just above the terrain, or at a grazing view.
//!
//! Rules, each failure message starting with its name:
//!
//! - `zoom_never_passes_the_surface`: a frame in which a zoom moved the
//!   camera (no translation, flight or follow mode did; the frame may also
//!   turn it) and that starts outside every surface ends outside it, when
//!   the input that started the zoom carried a point near the view ray as
//!   the engine saw it (within [`NEAR_VIEW_RAY`] of its distance times the
//!   tangent of the angle the ray meets the surface at). The surfaces are
//!   the terrain and, for a zoom-in, the balls the frontend knew of when it
//!   measured that point; a zoom-out backs toward what no sample measures.
//!   Without such a point (nothing hit, a point the camera passed, or one a
//!   jump, a translation or a turn in the input's frame took off the ray),
//!   and for a zoom-out looking past the globe, which the engine bounds by
//!   the ellipsoid below, the engine knows no terrain: the frame then ends
//!   above the ellipsoid.
//! - `zoom_in_keeps_moving`: a wheel input of deltaY -100 or less that
//!   carried such a point at least 10 m beyond the near plane, and whose zoom
//!   runs its 100 ms with no other input or move (outside follow mode, which
//!   zooms by its own step), takes the camera at least 20% of the way to the
//!   point, less the near plane (one -100 notch moves 28.6%).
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
/// `TERRAIN_SAMPLE_MAX_AGE_MS`.
const MAX_AGE_MS: f64 = 250.;
/// Frames a readback takes to land.
const REFRESH_FRAMES: u32 = 2;
/// How far ahead a [`Scene::Facade`] is, in meters.
const FACADE: f64 = 30.;
/// About how far a `moveCamera` of amount 1 moves the camera at 60 fps over
/// the default 500 ms.
const TRANSLATE_PER_AMOUNT: f64 = 6.9;
/// The engine's `NEAR_VIEW_RAY`: a point stands for the surface at the
/// center of the view within this share of its distance from the view ray,
/// times the tangent of the angle the ray meets the surface at (capped at 1).
const NEAR_VIEW_RAY: f64 = 0.02;
/// The angle one pixel spans at the center of the rig's 720 px tall canvas
/// with its 50 degree field of view.
const PIXEL: f64 = 50. * std::f64::consts::PI / 180. / 720.;
/// One frame of the examples' auto-rotation, `view.rotateAround(0.002)`.
const ROTATE_AROUND: f64 = 0.002;

/// Where the fingers come down, in canvas pixels.
const FINGERS: [navara_math::Vec2; 2] = [
    navara_math::Vec2::new(590., 360.),
    navara_math::Vec2::new(690., 360.),
];

/// Longitude and latitude of the place cases start over.
const TOKYO_BAY: (f64, f64) = (139.841, 35.5718);

/// The camera a case starts from over Tokyo Bay, `height` meters above the
/// terrain, which stands `raise` meters above the ellipsoid.
#[derive(Clone, Copy, Debug)]
struct Start {
    height: f64,
    pitch: f64,
    raise: f64,
}

impl Start {
    /// `setCamera` to `height` meters above the terrain at the start's pitch.
    fn change(self, height: f64) -> CameraEvent {
        CameraEvent::Change {
            position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, self.raise + height)),
            orientation: Some(CameraOrientation {
                heading: Some(-70.),
                pitch: Some(self.pitch),
                roll: Some(0.),
            }),
            distance: None,
        }
    }
}

/// What the frontend hits at the center of the view when it measures.
#[derive(Clone, Copy, Debug)]
enum Scene {
    /// The terrain.
    Ground,
    /// Something half way to the terrain.
    Nearer,
    /// A facade [`FACADE`] meters ahead, or the terrain when nearer; above
    /// the terrain, wherever the camera looks.
    Facade,
    /// Nothing (a hole while tiles load).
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

/// A programmatic move that reaches the engine in the frame of a wheel
/// event, after the frontend measured its sample.
#[derive(Clone, Copy, Debug)]
enum SameFrameMove {
    /// `moveCamera` forward by about this percent of the distance ahead.
    Forward(u8),
    /// A frame of auto-rotation ([`Explorer::rotate_event`]).
    Rotate,
    /// A jump to this many meters above the terrain.
    Jump(Jump, u16),
    /// `setCamera` where the camera is, pitched down by this many tenths of
    /// a degree.
    Pitch(u8),
}

#[derive(Clone, Debug)]
enum Step {
    /// A wheel event of this `deltaY`.
    Wheel {
        delta: f32,
        scene: Scene,
    },
    /// `count` wheel events of `delta`, `gap` frames apart.
    WheelStream {
        delta: f32,
        count: u8,
        gap: u8,
    },
    /// `notches` wheel events of `delta` out and at once as many back in,
    /// two frames apart, then 10 frames.
    OutAndIn {
        notches: u8,
        delta: f32,
    },
    /// Two fingers come down; fingers already down lift first.
    TouchStart(Scene),
    /// The fingers move apart (positive) or together by this many pixels
    /// each, in one frame; they come down first when none are.
    Pinch {
        dx: i8,
        scene: Scene,
    },
    /// The fingers move down (positive) or up by this many pixels, in one
    /// frame: a tilt.
    TwoFingerSwipe(i8),
    /// The fingers turn about their middle by this many degrees, in one
    /// frame: a rotation.
    TwoFingerTurn(i8),
    TouchEnd,
    /// Two fingers come down, and a `moveCamera` forward of `percent` of the
    /// distance to what the frontend measured runs `frames` frames while they
    /// stay down (30 let it end).
    TranslateInGesture {
        scene: Scene,
        percent: u8,
        frames: u8,
    },
    /// `moveCamera` by an amount that moves the camera about `percent` of
    /// the distance to the point the frontend last measured (else to the
    /// terrain ahead, else of its height), then `frames` frames (30 let it
    /// end).
    Translate {
        direction: CameraDirection,
        percent: u8,
        frames: u8,
    },
    /// The camera moved to `height` meters above the terrain at the start's
    /// place.
    Jump {
        jump: Jump,
        height: u16,
    },
    /// A move and a wheel event of deltaY -100 in one frame.
    MoveThenZoom(SameFrameMove),
    /// Auto-rotation ([`Explorer::rotate_event`]) each frame for `frames`
    /// frames, with a wheel event of deltaY -100 every `gap` frames.
    AutoRotate {
        frames: u8,
        gap: u8,
    },
    /// Follow mode on (following the start's place from 200 m) or off.
    Follow(bool),
    /// The frontend's readback in flight lands.
    RefreshLands,
    Frames(u8),
}

fn generate_scene() -> impl Strategy<Value = Scene> {
    prop_oneof![
        4 => Just(Scene::Ground),
        2 => Just(Scene::Nearer),
        2 => Just(Scene::Facade),
        1 => Just(Scene::Miss),
    ]
}

fn generate_jump() -> impl Strategy<Value = Jump> {
    prop::sample::select(vec![
        Jump::SetCamera,
        Jump::LookAt,
        Jump::FlyTo,
        Jump::FlyToAtOnce,
    ])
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
    let same_frame_move = prop_oneof![
        (1u8..=100).prop_map(SameFrameMove::Forward),
        Just(SameFrameMove::Rotate),
        (generate_jump(), 10u16..=3000)
            .prop_map(|(jump, height)| SameFrameMove::Jump(jump, height)),
        (2u8..=20).prop_map(SameFrameMove::Pitch),
    ];
    prop_oneof![
        3 => (wheel(), generate_scene()).prop_map(|(delta, scene)| Step::Wheel { delta, scene }),
        1 => (wheel(), 2u8..=6, 1u8..=3)
            .prop_map(|(delta, count, gap)| Step::WheelStream { delta, count, gap }),
        2 => (2u8..=6, prop::sample::select(vec![100f32, 300., 1000.]))
            .prop_map(|(notches, delta)| Step::OutAndIn { notches, delta }),
        1 => generate_scene().prop_map(Step::TouchStart),
        4 => (prop_oneof![3 => 1i8..=30, 1 => -30i8..=-1], generate_scene())
            .prop_map(|(dx, scene)| Step::Pinch { dx, scene }),
        1 => prop_oneof![1i8..=20, -20i8..=-1].prop_map(Step::TwoFingerSwipe),
        1 => prop_oneof![1i8..=10, -10i8..=-1].prop_map(Step::TwoFingerTurn),
        1 => Just(Step::TouchEnd),
        2 => (generate_scene(), 1u8..=200, prop::sample::select(vec![8u8, 14, 30]))
            .prop_map(|(scene, percent, frames)| Step::TranslateInGesture { scene, percent, frames }),
        3 => (direction, 1u8..=200, prop_oneof![2 => Just(1u8), 1 => 2u8..=29, 2 => Just(30u8)])
            .prop_map(|(direction, percent, frames)| Step::Translate { direction, percent, frames }),
        1 => (generate_jump(), 10u16..=3000).prop_map(|(jump, height)| Step::Jump { jump, height }),
        2 => same_frame_move.prop_map(Step::MoveThenZoom),
        2 => (8u8..=40, 7u8..=12).prop_map(|(frames, gap)| Step::AutoRotate { frames, gap }),
        1 => any::<bool>().prop_map(Step::Follow),
        1 => Just(Step::RefreshLands),
        3 => (1u8..=40).prop_map(Step::Frames),
    ]
}

fn generate_start() -> impl Strategy<Value = Start> {
    let looking_down = (
        prop::sample::select(vec![30., 500., 2000.]),
        prop::sample::select(vec![-41., -80.]),
    );
    let looking_up = (prop::sample::select(vec![1.7, 5.]), Just(20.));
    let grazing = (Just(10.), prop::sample::select(vec![-0.5, -0.2]));
    (
        prop_oneof![3 => looking_down, 1 => looking_up, 1 => grazing],
        prop::sample::select(vec![0., 300.]),
    )
        .prop_map(|((height, pitch), raise)| Start {
            height,
            pitch,
            raise,
        })
}

/// `cameraLeftViewRay` (`web/navara_three/src/pick/terrainSample.ts`):
/// whether the camera turned or moved sideways between two poses.
fn camera_left_view_ray(from: &Transform, to: &Transform) -> bool {
    if from.rotation.angle_between(to.rotation) > 1e-9 {
        return true;
    }
    let moved = to.translation - from.translation;
    let along = moved.dot(from.forward());
    let off = (moved - from.forward() * along).length();
    off > 1e-6 * along.abs().max(1.)
}

fn radii(raise: f64) -> Vec3 {
    Vec3::new(WGS84_A + raise, WGS84_A + raise, WGS84_B + raise)
}

/// Whether `point` lies outside the ellipsoid raised by `raise` meters.
fn above(point: Vec3, raise: f64) -> bool {
    let p = point / radii(raise);
    p.dot(p) > 1.
}

/// `pointLeftView` (`web/navara_three/src/pick/terrainSample.ts`): whether
/// `point` lies behind the camera or more than a pixel off its view
/// direction.
fn point_left_view(point: Vec3, camera: &Transform) -> bool {
    let to_point = point - camera.translation;
    let along = to_point.dot(camera.forward());
    let off = (to_point - camera.forward() * along).length();
    along <= 0. || off > PIXEL.tan() * along
}

/// Distance along the view ray to the ellipsoid raised by `raise` meters,
/// if the ray meets it ahead.
fn view_ray_hit(camera: &Transform, raise: f64) -> Option<f64> {
    let r = radii(raise);
    let (o, d) = (camera.translation / r, camera.forward() / r);
    let (a, b, c) = (d.dot(d), 2. * o.dot(d), o.dot(o) - 1.);
    let discriminant = b * b - 4. * a * c;
    if discriminant < 0. {
        return None;
    }
    let near = (-b - discriminant.sqrt()) / (2. * a);
    (near > 0.).then_some(near)
}

/// Distance along the view ray of `camera` to `point` while the point lies
/// ahead and near enough to the ray to stand for the surface at its center:
/// within [`NEAR_VIEW_RAY`] of its distance times the tangent (at most 1) of
/// the angle the ray meets the ellipsoid's surface at the point.
fn along_view_ray(point: Vec3, camera: &Transform) -> Option<f64> {
    let forward = camera.forward();
    let to_point = point - camera.translation;
    let along = to_point.dot(forward);
    let off = (to_point - forward * along).length();
    let normal = (point / (radii(0.) * radii(0.))).normalize();
    let sin = forward.dot(normal).abs().min(1.);
    let cos = (1. - sin * sin).sqrt();
    let share = NEAR_VIEW_RAY * sin / cos.max(sin);
    (along > 0. && off <= share * along.max(1.)).then_some(along)
}

/// A ball standing for something on the terrain the frontend measured
/// (something nearer, a facade): its center and radius.
type Ball = (Vec3, f64);

/// Distance along the view ray of `camera` to `ball`, if it meets it ahead.
fn ball_hit(camera: &Transform, (center, radius): Ball) -> Option<f64> {
    let to_center = center - camera.translation;
    let along = to_center.dot(camera.forward());
    let off2 = to_center.length_squared() - along * along;
    let half = (radius * radius - off2).sqrt();
    let near = along - half;
    (half.is_finite() && near > 0.).then_some(near)
}

/// The frontend's side of the terrain samples, and the surfaces it sees.
struct Frontend {
    raise: f64,
    /// The balls the frontend measured, part of the surface from then on.
    balls: Vec<Ball>,
    /// The frontend's clock, in milliseconds.
    now: f64,
    /// The kept sample: the point hit, the camera pose and the time it was
    /// measured at, and how many balls there were.
    sample: Option<(Option<Vec3>, Transform, f64, usize)>,
    /// The readback in flight: the point it hit, the pose it was measured
    /// at, the frames since it started, and how many balls there were.
    refresh: Option<(Option<Vec3>, Transform, u32, usize)>,
    /// Whether the kept sample came from a readback that landed.
    from_refresh: bool,
}

impl Frontend {
    fn new(raise: f64) -> Self {
        Self {
            raise,
            balls: vec![],
            now: 0.,
            sample: None,
            refresh: None,
            from_refresh: false,
        }
    }

    /// Distance along the view ray to the nearest surface ahead: the
    /// terrain or a ball.
    fn hit(&self, camera: &Transform) -> Option<f64> {
        if !self.outside(camera.translation) {
            return None;
        }
        self.balls
            .iter()
            .filter_map(|ball| ball_hit(camera, *ball))
            .chain(view_ray_hit(camera, self.raise))
            .reduce(f64::min)
    }

    /// Whether `point` lies above the terrain and outside every ball.
    fn outside(&self, point: Vec3) -> bool {
        self.outside_known(point, self.balls.len())
    }

    /// Whether `point` lies above the terrain and outside the first `known`
    /// balls: the ones there were when a sample was measured, of which the
    /// engine can know.
    fn outside_known(&self, point: Vec3, known: usize) -> bool {
        above(point, self.raise)
            && self.balls[..known]
                .iter()
                .all(|(center, radius)| (point - *center).length() > *radius)
    }

    /// Measures the center of the view of `camera` with `scene` there,
    /// putting a ball for something nearer or a facade into the world.
    fn measure(&mut self, scene: Scene, camera: &Transform) -> Option<Vec3> {
        let ahead = self.hit(camera);
        let radius = match (scene, ahead) {
            (Scene::Nearer, Some(d)) => Some((0.5 * d, 0.25 * d)),
            (Scene::Facade, _) if self.outside(camera.translation) => {
                Some((ahead.map_or(FACADE, |d| d.min(FACADE)), FACADE))
            }
            _ => None,
        };
        if let Some((near, radius)) = radius {
            let center = camera.translation + camera.forward() * (near + radius);
            self.balls.push((center, radius));
        }
        let distance = match scene {
            Scene::Miss => None,
            _ => self.hit(camera),
        };
        distance.map(|d| camera.translation + camera.forward() * d)
    }

    /// `TerrainSampleCache.get` at `camera`: the point served, and how many
    /// balls there were when it was measured.
    fn get(&mut self, scene: Scene, camera: &Transform) -> (Option<Vec3>, usize) {
        let stale = match self.sample {
            None => true,
            Some((point, pose, at, _)) => {
                let left = match point {
                    Some(point) => point_left_view(point, camera),
                    None => camera_left_view_ray(&pose, camera),
                };
                left || (self.refresh.is_none() && self.now - at > MAX_AGE_MS)
            }
        };
        if stale {
            let point = self.measure(scene, camera);
            self.sample = Some((point, *camera, self.now, self.balls.len()));
            self.from_refresh = false;
        } else if self.refresh.is_none() {
            let point = self.measure(scene, camera);
            self.refresh = Some((point, *camera, 0, self.balls.len()));
        }
        let (point, .., known) = self.sample.expect("a sample");
        (point, known)
    }

    fn refresh_lands(&mut self) {
        if let Some((point, pose, _, known)) = self.refresh.take() {
            self.sample = Some((point, pose, self.now, known));
            self.from_refresh = true;
        }
    }

    fn tick(&mut self) {
        self.now += FRAME;
        if let Some((_, _, frames, _)) = &mut self.refresh {
            *frames += 1;
            if *frames >= REFRESH_FRAMES {
                self.refresh_lands();
            }
        }
    }
}

/// What a zoom input started with.
struct Zoom {
    /// The point the engine kept when the input came, and how many balls
    /// there were when it was measured; none for a zoom-out, which backs
    /// toward what no sample measures.
    point: Option<Vec3>,
    known_balls: usize,
    /// The point lay near the view ray ahead as the engine saw it: the frame
    /// must stay outside every surface.
    measured: bool,
    /// For `zoom_in_keeps_moving`: the pose and the distance to the point.
    keeps_moving: Option<(Transform, f64)>,
    frames: u32,
    interrupted: bool,
    pinch: bool,
    /// A programmatic move reached the engine in the input's frame.
    moved: Option<SameFrameMove>,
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
    /// A pinch checked against the terrain after a translation moved the
    /// camera since the frontend last measured.
    pinch_after_translation,
    /// A pinch checked against the terrain right after a jump while the
    /// fingers were down.
    pinch_after_jump,
    /// A zoom checked against the terrain with a point from a readback that
    /// landed after the camera moved on.
    zoom_with_a_landed_readback,
    /// A zoom checked against the terrain in a frame a `rotateAround`
    /// reached the engine after the sample.
    zoom_in_the_frame_of_a_rotation,
    /// A zoom checked against the ellipsoid in a frame a jump or a
    /// translation reached the engine after the sample.
    zoom_in_the_frame_of_a_jump,
    /// A zoom checked against raised terrain within 100 m of it.
    zoom_near_raised_terrain,
    /// A zoom checked against the surfaces toward a ball the frontend
    /// measured (something nearer, a facade).
    zoom_toward_a_ball,
    /// A zoom checked against the surfaces at a view meeting the terrain at
    /// less than 2 degrees.
    zoom_at_a_grazing_view,
    /// A zoom checked in a frame a `setCamera` pitching the view reached the
    /// engine after the sample.
    zoom_in_the_frame_of_a_pitch_change,
    /// A zoom input carrying a point the camera has passed.
    zoom_past_a_measured_point,
    /// A zoom-out looking past the globe with a point kept.
    zoom_out_looking_past_the_globe_at_a_surface,
    /// `zoom_in_keeps_moving` checked.
    zoom_in_checked_for_moving,
    /// `zoom_in_keeps_moving` checked right after a zoom-out, with a point
    /// the frontend measured before the camera backed out.
    zoom_in_checked_after_a_zoom_out,
}

struct Explorer {
    rig: ZoomRig,
    start: Start,
    frontend: Frontend,
    fingers: Option<[navara_math::Vec2; 2]>,
    follow: bool,
    /// The point the engine keeps: the last one sent, and how many balls
    /// there were when it was measured.
    point: Option<Vec3>,
    known_balls: usize,
    zoom: Option<Zoom>,
    translated_since_sample: bool,
    /// A jump came while the fingers were down, since their last pinch.
    jumped_in_gesture: bool,
    /// The flights the frontend has asked for and not yet seen end.
    pending_flights: Vec<u32>,
    zoomed_out_since_sample: bool,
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
            frontend: Frontend::new(start.raise),
            fingers: None,
            follow: false,
            point: None,
            known_balls: 0,
            zoom: None,
            translated_since_sample: false,
            jumped_in_gesture: false,
            pending_flights: vec![],
            zoomed_out_since_sample: false,
            next_flight: 1,
            reach: Reach::default(),
        }
    }

    /// The translation and its time, and the zoom and its time.
    fn inertia(&mut self) -> (Vec3, f32, f64, f32) {
        let mut inertias = self.rig.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.rig.app.world()).expect("one camera");
        (
            inertia.translate,
            inertia.translate_time,
            inertia.zoom,
            inertia.zoom_time,
        )
    }

    /// Whether a flight owns the camera.
    fn flying(&mut self) -> bool {
        let mut flights = self.rig.app.world_mut().query::<&CameraFlight>();
        flights
            .single(self.rig.app.world())
            .expect("one camera")
            .is_active()
    }

    /// Forgets the flights whose end the engine reported, as the frontend
    /// settles their promises after the frame.
    fn read_flight_ends(&mut self) {
        let mut flights = self.rig.app.world_mut().query::<&CameraFlight>();
        let flight = flights.single(self.rig.app.world()).expect("one camera");
        let ended: Vec<u32> = flight.ended.iter().map(|end| end.id).collect();
        self.pending_flights.retain(|id| !ended.contains(id));
    }

    /// Whether a wheel event or a two-finger move carries a sample now, as
    /// the frontend tells it from its own follow flag and pending flights.
    fn zooms(&mut self) -> bool {
        !self.follow && self.pending_flights.is_empty()
    }

    /// Whether the engine is in follow mode; it ignores turning it off
    /// during a flight.
    fn engine_follows(&mut self) -> bool {
        self.rig.controller().enable_follow
    }

    /// Sends the frontend's sample with an input; a two-finger move's does
    /// not start a gesture.
    fn send_sample(&mut self, scene: Scene, starts_gesture: bool) {
        let camera = self.rig.camera();
        let measured_before = self.frontend.sample.map(|(_, pose, ..)| pose);
        let (point, known) = self.frontend.get(scene, &camera);
        self.known_balls = known;
        if starts_gesture {
            self.rig.send_point(point);
        } else {
            self.rig.send_move_point(point);
        }
        self.point = point;
        let measured_now = self.frontend.sample.map(|(_, pose, ..)| pose);
        if measured_now != measured_before {
            self.translated_since_sample = false;
            self.zoomed_out_since_sample = false;
        }
    }

    fn write(&mut self, event: CameraEvent) {
        self.rig.app.world_mut().write_message(event);
    }

    /// Starts the check of a zoom input about to apply.
    fn start_zoom(&mut self, wheel: Option<f32>, out: bool, moved: Option<SameFrameMove>) {
        let camera = self.rig.camera();
        let near = self.rig.near();
        let along = self.point.and_then(|point| along_view_ray(point, &camera));
        let displaced = matches!(
            moved,
            Some(SameFrameMove::Forward(_) | SameFrameMove::Jump(..))
        );
        let past_the_globe = out && view_ray_hit(&camera, 0.).is_none();
        if self
            .point
            .is_some_and(|point| (point - camera.translation).dot(camera.forward()) <= 0.)
        {
            self.reach.zoom_past_a_measured_point = true;
        }
        if past_the_globe && self.point.is_some() {
            self.reach.zoom_out_looking_past_the_globe_at_a_surface = true;
        }
        // Follow mode zooms by its own step, and a flight ignores input.
        let applies = !self.engine_follows() && !self.flying();
        let keeps_moving = match (wheel, along) {
            (Some(delta), Some(along))
                if delta <= -100.
                    && applies
                    && moved.is_none()
                    && along - near >= 10.
                    && above(camera.translation, self.start.raise) =>
            {
                Some((camera, along))
            }
            _ => None,
        };
        self.zoom = Some(Zoom {
            point: self.point,
            known_balls: if out { 0 } else { self.known_balls },
            measured: along.is_some() && !displaced && !past_the_globe,
            keeps_moving,
            frames: 0,
            interrupted: false,
            pinch: wheel.is_none(),
            moved,
        });
        if out {
            self.zoomed_out_since_sample = true;
        }
    }

    /// Runs a frame and checks the rules over it; `moved` when a
    /// programmatic move reaches the engine in it.
    fn frame(&mut self, moved: bool) -> Result<(), String> {
        let before = self.rig.camera();
        let (_, translate_before, _, zoom_time_before) = self.inertia();
        let flying = self.flying();
        let follows = self.engine_follows();
        let zoom_duration = self.rig.controller().zoom_inertia_duration();
        let input_frame = self.zoom.as_ref().is_some_and(|z| z.frames == 0);
        self.rig.frame(FRAME);
        self.frontend.tick();
        self.read_flight_ends();
        let after = self.rig.camera();
        let (translate, translate_after, zoom_step, _) = self.inertia();
        let translated = translate != Vec3::ZERO && translate_after != translate_before;
        // Each inertia clears the others, so a zoom that moved the camera in
        // this frame is the only gesture that did, also in a frame that
        // turned it.
        let zoomed = zoom_step != 0. && (input_frame || zoom_time_before < zoom_duration);
        let checked = zoomed
            && !(moved && !input_frame)
            && !translated
            && !flying
            && !self.flying()
            && !follows
            && !self.engine_follows();
        if let Some(zoom) = &mut self.zoom {
            zoom.frames += 1;
            // A turn in the input's frame reached the engine before the zoom:
            // the point counts as the engine saw it, from the view ray the
            // zoom moves along.
            if input_frame
                && matches!(
                    zoom.moved,
                    Some(SameFrameMove::Rotate | SameFrameMove::Pitch(_))
                )
            {
                zoom.measured &= zoom
                    .point
                    .is_some_and(|point| along_view_ray(point, &after).is_some());
            }
        }
        let raise = self.start.raise;
        if let Some(zoom) = self.zoom.as_ref().filter(|_| checked) {
            let reach = &mut self.reach;
            if input_frame {
                reach.zoom_in_the_frame_of_a_pitch_change |=
                    matches!(zoom.moved, Some(SameFrameMove::Pitch(_)));
            }
            if zoom.measured
                && self
                    .frontend
                    .outside_known(before.translation, zoom.known_balls)
            {
                if input_frame {
                    reach.pinch_after_translation |= zoom.pinch && self.translated_since_sample;
                    reach.pinch_after_jump |= zoom.pinch && self.jumped_in_gesture;
                    reach.zoom_with_a_landed_readback |= self.frontend.from_refresh;
                    reach.zoom_in_the_frame_of_a_rotation |=
                        matches!(zoom.moved, Some(SameFrameMove::Rotate));
                    reach.zoom_near_raised_terrain |=
                        raise > 0. && view_ray_hit(&before, raise).is_some_and(|d| d < 100.);
                    reach.zoom_toward_a_ball |= zoom
                        .point
                        .is_some_and(|point| above(point - point.normalize(), raise));
                    let normal = (before.translation / (radii(0.) * radii(0.))).normalize();
                    reach.zoom_at_a_grazing_view |=
                        before.forward().dot(normal).abs() < 2f64.to_radians().sin();
                }
                if !self
                    .frontend
                    .outside_known(after.translation, zoom.known_balls)
                {
                    return Err(format!(
                        "zoom_never_passes_the_surface: a frame of the zoom started {} frames ago took the camera into a surface",
                        zoom.frames - 1
                    ));
                }
            } else if above_ellipsoid(before.translation) {
                reach.zoom_in_the_frame_of_a_jump |= input_frame && zoom.moved.is_some();
                if !above_ellipsoid(after.translation) {
                    return Err(format!(
                        "zoom_never_passes_the_surface: a frame of the zoom started {} frames ago took the camera below the ellipsoid",
                        zoom.frames - 1
                    ));
                }
            }
        }
        if let Some(zoom) = &self.zoom
            && !zoom.interrupted
            && zoom.frames == 7
            && let Some((start, along)) = zoom.keeps_moving
        {
            self.reach.zoom_in_checked_for_moving = true;
            if self.zoomed_out_since_sample {
                self.reach.zoom_in_checked_after_a_zoom_out = true;
            }
            let near = self.rig.near();
            let moved = moved_forward(&start, &after);
            if moved < 0.2 * (along - near) {
                return Err(format!(
                    "zoom_in_keeps_moving: a zoom-in moved {moved} m toward a point {along} m away"
                ));
            }
        }
        Ok(())
    }

    fn wheel(
        &mut self,
        delta: f32,
        scene: Scene,
        moved: Option<SameFrameMove>,
    ) -> Result<(), String> {
        if self.zooms() {
            self.send_sample(scene, true);
        }
        if let Some(moved) = moved {
            let event = self.same_frame_event(moved);
            self.write(event);
        }
        self.start_zoom(Some(delta), delta > 0., moved);
        self.rig.send_wheel(delta);
        self.frame(moved.is_some())
    }

    fn same_frame_event(&mut self, moved: SameFrameMove) -> CameraEvent {
        match moved {
            SameFrameMove::Forward(percent) => {
                self.translated_since_sample = true;
                self.translate_event(CameraDirection::Forward, percent)
            }
            SameFrameMove::Rotate => self.rotate_event(),
            SameFrameMove::Jump(jump, height) => self.jump_event(jump, height),
            SameFrameMove::Pitch(tenths) => {
                let camera = self.rig.camera();
                let lle = CRS::Geocentric
                    .to_lle(WGS84_64, camera.translation, 0.)
                    .deg();
                CameraEvent::Change {
                    position: Some(Vec3::new(lle.lng.val(), lle.lat.val(), lle.height.val())),
                    orientation: Some(CameraOrientation {
                        heading: Some(get_heading(&camera)),
                        pitch: Some(get_pitch(&camera) - tenths as f64 / 10.),
                        roll: Some(get_roll(&camera)),
                    }),
                    distance: None,
                }
            }
        }
    }

    /// One frame of auto-rotation: `rotateAround(0.002)` about the surface
    /// at the center of the view as the examples turn it, or, with the view
    /// ray past the globe (where it would turn the camera about the globe
    /// center, moving it kilometers), a turn in place about the vertical.
    fn rotate_event(&mut self) -> CameraEvent {
        let camera = self.rig.camera();
        let axis = view_ray_hit(&camera, 0.)
            .is_none()
            .then(|| camera.translation.normalize());
        CameraEvent::RotateAroundAxis {
            axis,
            angle: ROTATE_AROUND,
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

    fn fingers_down(&mut self, scene: Scene) -> Result<[navara_math::Vec2; 2], String> {
        self.send_sample(scene, true);
        self.touch(navara_input::TouchState::Start, FINGERS);
        self.fingers = Some(FINGERS);
        self.frame(false)?;
        Ok(FINGERS)
    }

    fn lift(&mut self) -> Result<(), String> {
        self.jumped_in_gesture = false;
        if let Some(fingers) = self.fingers.take() {
            self.touch(navara_input::TouchState::End, fingers);
            self.frame(false)?;
        }
        Ok(())
    }

    fn translate_event(&mut self, direction: CameraDirection, percent: u8) -> CameraEvent {
        let camera = self.rig.camera();
        let raise = self.start.raise;
        let height = CRS::Geocentric
            .to_lle(WGS84_64, camera.translation, 0.)
            .height
            .val()
            - raise;
        let span = self
            .point
            .map(|point| (point - camera.translation).length())
            .or_else(|| view_ray_hit(&camera, raise))
            .unwrap_or(height.abs());
        CameraEvent::Translate {
            amount: percent as f64 / 100. * span / TRANSLATE_PER_AMOUNT,
            direction: CamDirType::Standard(direction),
        }
    }

    fn jump_event(&mut self, jump: Jump, height: u16) -> CameraEvent {
        self.jumped_in_gesture = self.fingers.is_some();
        let height = height as f64;
        match jump {
            Jump::SetCamera => self.start.change(height),
            Jump::LookAt => CameraEvent::LookAt {
                target: Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, self.start.raise),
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
                self.pending_flights.push(self.next_flight);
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
        }
    }

    fn step(&mut self, step: &Step) -> Result<(), String> {
        if !matches!(step, Step::Frames(_) | Step::RefreshLands)
            && let Some(zoom) = &mut self.zoom
        {
            zoom.interrupted = true;
        }
        match *step {
            Step::Wheel { delta, scene } => self.wheel(delta, scene, None)?,
            Step::WheelStream { delta, count, gap } => {
                for _ in 0..count {
                    self.wheel(delta, Scene::Ground, None)?;
                    for _ in 1..gap {
                        self.frame(false)?;
                    }
                }
            }
            Step::OutAndIn { notches, delta } => {
                for delta in [delta, -delta] {
                    self.step(&Step::WheelStream {
                        delta,
                        count: notches,
                        gap: 2,
                    })?;
                }
                for _ in 0..10 {
                    self.frame(false)?;
                }
            }
            Step::TouchStart(scene) => {
                self.lift()?;
                self.fingers_down(scene)?;
            }
            Step::Pinch { dx, scene } => {
                let mut fingers = match self.fingers {
                    Some(fingers) => fingers,
                    None => self.fingers_down(Scene::Ground)?,
                };
                fingers[0].x -= dx as f64;
                fingers[1].x += dx as f64;
                self.fingers = Some(fingers);
                if self.zooms() {
                    self.send_sample(scene, false);
                }
                self.start_zoom(None, dx < 0, None);
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(false)?;
                self.jumped_in_gesture = false;
            }
            Step::TwoFingerSwipe(dy) => {
                let mut fingers = match self.fingers {
                    Some(fingers) => fingers,
                    None => self.fingers_down(Scene::Ground)?,
                };
                for finger in &mut fingers {
                    finger.y += dy as f64;
                }
                self.fingers = Some(fingers);
                if self.zooms() {
                    self.send_sample(Scene::Ground, false);
                }
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(false)?;
            }
            Step::TwoFingerTurn(degrees) => {
                let mut fingers = match self.fingers {
                    Some(fingers) => fingers,
                    None => self.fingers_down(Scene::Ground)?,
                };
                let middle = (fingers[0] + fingers[1]) * 0.5;
                let (sin, cos) = (degrees as f64).to_radians().sin_cos();
                for finger in &mut fingers {
                    let v = *finger - middle;
                    *finger = middle
                        + navara_math::Vec2::new(v.x * cos - v.y * sin, v.x * sin + v.y * cos);
                }
                self.fingers = Some(fingers);
                if self.zooms() {
                    self.send_sample(Scene::Ground, false);
                }
                self.touch(navara_input::TouchState::Move, fingers);
                self.frame(false)?;
            }
            Step::TouchEnd => self.lift()?,
            Step::TranslateInGesture {
                scene,
                percent,
                frames,
            } => {
                self.step(&Step::TouchStart(scene))?;
                self.step(&Step::Translate {
                    direction: CameraDirection::Forward,
                    percent,
                    frames,
                })?;
            }
            Step::Translate {
                direction,
                percent,
                frames,
            } => {
                self.translated_since_sample = true;
                let event = self.translate_event(direction, percent);
                self.write(event);
                self.frame(true)?;
                for _ in 1..frames {
                    self.frame(false)?;
                }
            }
            Step::Jump { jump, height } => {
                let event = self.jump_event(jump, height);
                self.write(event);
                self.frame(true)?;
            }
            Step::MoveThenZoom(moved) => self.wheel(-100., Scene::Ground, Some(moved))?,
            Step::AutoRotate { frames, gap } => {
                for frame in 0..frames {
                    if frame % gap == gap - 1 {
                        self.wheel(-100., Scene::Ground, Some(SameFrameMove::Rotate))?;
                    } else {
                        let event = self.rotate_event();
                        self.write(event);
                        self.frame(true)?;
                    }
                }
            }
            Step::Follow(on) => {
                let event = if on {
                    CameraEvent::Follow {
                        enabled: true,
                        target: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, self.start.raise)),
                        offset: Some(Vec3::new(0., -200., 200.)),
                    }
                } else {
                    CameraEvent::Follow {
                        enabled: false,
                        target: None,
                        offset: None,
                    }
                };
                self.follow = on;
                self.write(event);
                self.frame(true)?;
            }
            Step::RefreshLands => self.frontend.refresh_lands(),
            Step::Frames(n) => {
                for _ in 0..n {
                    self.frame(false)?;
                }
            }
        }
        Ok(())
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
/// a rule, or when too few cases reach a [`Reach`] state.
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

/// Wheel, pinch and two-finger tilt input mixed with programmatic camera
/// moves in any order, against a frontend that serves terrain samples as
/// the page does, never lets a zoom take the camera from above the surface
/// to below it, nor a zoom-in stop short of the point it measured.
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

/// The fingers go down 500 m above raised terrain, a translation moves the
/// camera forward, and pinches follow: each scales with the distance left
/// to the terrain from where the translation took the camera.
#[test]
fn a_pinch_after_a_translation_stays_above_the_surface() {
    let mut steps = vec![Step::TranslateInGesture {
        scene: Scene::Ground,
        percent: 45,
        frames: 30,
    }];
    for _ in 0..22 {
        steps.extend([
            Step::Pinch {
                dx: 15,
                scene: Scene::Ground,
            },
            Step::Frames(8),
        ]);
    }
    let start = Start {
        height: 500.,
        pitch: -41.,
        raise: 300.,
    };
    run_case(start, &steps).unwrap();
}

/// At a grazing view, a `setCamera` that pitches the view down reaches the
/// engine in the frame of a wheel input, after its sample: the point
/// measured along the old view ray stands for nothing on the new one, so the
/// zoom never takes the camera below the ellipsoid.
#[test]
fn a_grazing_pitch_change_in_the_input_frame_stays_above_the_ground() {
    let mut below = vec![];
    for (pitch, turn, delta) in [
        (-0.5, 1.0, -1000f32),
        (-0.5, 1.0, -100.),
        (-0.2, 1.0, -100.),
        (-0.2, 0.5, -100.),
        (-0.5, 0.5, -1000.),
        (-2.0, 1.0, -1000.),
    ] {
        let start = Start {
            height: 10.,
            pitch,
            raise: 0.,
        };
        let turned = Start {
            pitch: pitch - turn,
            ..start
        };
        let mut rig = ZoomRig::with_camera(start.change(10.));
        let camera = rig.camera();
        let ground = view_ray_hit(&camera, 0.).expect("looks at the ground");
        rig.send_point(Some(camera.translation + camera.forward() * ground));
        rig.app.world_mut().write_message(turned.change(10.));
        rig.send_wheel(delta);
        for frame in 0..30 {
            rig.frame(FRAME);
            if !above_ellipsoid(rig.camera().translation) {
                below.push((pitch, turn, delta, frame));
                break;
            }
        }
    }
    assert!(below.is_empty(), "below the ellipsoid: {below:?}");
}
