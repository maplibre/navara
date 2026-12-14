//! Random sequences of camera input and programmatic camera moves, run
//! through the touch and camera systems frame by frame against a frontend
//! that serves terrain samples as the page does, with the zoom and tilt
//! rules checked after every frame.
//!
//! The frontend ([`Frontend`]) mirrors `TerrainSampleCache.get`,
//! `registerInputEvents` and the depth pick
//! (`web/navara_three/src/pick/terrainSample.ts`, `web/navara_three/src/input.ts`,
//! `web/navara_three/src/pick/pickTerrain.ts`). Its pick reads the texel
//! nearest the center of the view, up to half a device pixel either way at
//! a pixel ratio of 1 to 3, along that texel's own ray, and the cache places
//! the point on the view ray at its view depth. The press that starts a
//! gesture (a mouse down, the fingers coming down) carries the point it
//! serves; so do a wheel event and a two-finger move the engine takes for a
//! pinch (`Core.nextTouchGesture`), for the zoom only; a tilt or rotation
//! move carries none, and a wheel event or a pinch carries none while its own
//! follow flag is set or a flight it asked for has not reported its end. A
//! gesture move (a mouse move with a button down, a touch move) carries one
//! when the engine asks for it after a programmatic move
//! (`Core.needsGestureSample`), and the held gesture takes its point again
//! from it. It
//! measures again, blocking, when it has no sample, when the camera turned or
//! moved sideways since the sample's pose or passed its point, or when its
//! sample is older than 250 ms with no readback in flight; otherwise it
//! serves the sample it keeps and starts a readback of the present view,
//! which lands two frames later or at a [`Step::RefreshLands`]. The engine's
//! input layer starts a gesture on the first button or finger down
//! ([`navara_input::HeldInputs`]). What the frontend hits is the terrain (the
//! ellipsoid raised by 0 or 300 m), a face the case starts level at (a
//! mountain side 520 or 1,384 m ahead, a facade 30 m ahead), or a ball it put
//! there when it measured something half way to the terrain or a facade 30 m
//! ahead (also when the view misses the globe); or nothing. Programmatic
//! moves (`moveCamera`, `setCamera`, `lookAt`, `flyTo`, auto-rotation, follow
//! mode) come between inputs, and in the frame of an input after its sample
//! was measured (also a `setCamera` that only pitches the view, a turn in
//! place, and auto-rotation in each frame of a tilt). Cases start looking
//! down, looking up from just above the terrain, at a grazing view, level at
//! a face, or over terrain 430 m below sea level, the camera below the
//! ellipsoid.
//!
//! Rules, each failure message starting with its name:
//!
//! - `zoom_never_passes_the_surface`: a frame in which a zoom moved the
//!   camera (no translation, flight or follow mode did; the frame may also
//!   turn it) and that starts outside every surface ends outside it, when
//!   the input that started the zoom carried a point near the view ray as
//!   the engine saw it (within [`NEAR_VIEW_RAY`] of its distance times the
//!   tangent of the angle the ray meets the surface at, or a millimeter). The
//!   surfaces are the terrain and, for a zoom-in, the balls the frontend knew
//!   of when it measured that point, but for those a move back along the
//!   view took the camera through since (a zoom-in after backing out through a surface the sample
//!   measured beyond may enter it, as on main: that is for collision
//!   detection); a zoom-out backs toward what no sample measures. Without such a point (nothing hit, a point the camera passed,
//!   or one a jump, a translation or a turn in the input's frame took off the
//!   ray), and for a zoom-out looking past the globe, which the engine bounds
//!   by the ellipsoid below, the engine knows no terrain: the frame then ends
//!   above the ellipsoid.
//! - `zoom_in_stays_within_the_point_it_carried`: a zoom-in whose input left
//!   the engine a point (no translation, flight, follow mode or later
//!   programmatic move moving the camera during it, no translation or jump in
//!   its frame) moves the camera at most half of the larger of the point's
//!   distance along the view ray when the input came and when it was sent
//!   (the engine bounds a point a move took off the ray by the distance it
//!   had), plus what a rotation in its frame moves the camera along the view,
//!   also below the ellipsoid.
//! - `zoom_in_keeps_moving`: a wheel input of deltaY -100 or less that
//!   carried such a point at least 10 m beyond the near plane, and whose zoom
//!   runs its 100 ms with no other input or move (outside follow mode, which
//!   zooms by its own step), takes the camera at least 20% of the way to the
//!   point, less the near plane (one -100 notch moves 28.6%). Without
//!   collision detection, below a surface the engine keeps as passed
//!   (`CameraController::surface_behind`), 20% of the nearer of that way and
//!   the distance back to the surface, at least 10 m, which the zoom scales
//!   with then.
//! - `tilt_keeps_its_pivot`: a frame in which a held gesture tilts or rotates
//!   the camera (a two-finger move the engine takes for one, a right-button
//!   or ctrl+left drag; no flight, follow mode or translation in the frame)
//!   turns it about the point the previous such frame turned about, unless a
//!   programmatic move, a drag or a zoom past the point came between; about
//!   the point the press that started the gesture measured, or the one a
//!   move brought after a programmatic move, unless a drag or a zoom past it
//!   came since or a programmatic move keeps it to be taken again (the
//!   ellipsoid ahead stands in); and it does not take the gesture's point off
//!   the view ray.
//! - `tilt_pivot_lies_ahead`: such a frame turns the camera about a point
//!   beyond the near plane along its view ray, and
//!   `tilt_turns_the_view_a_little`: by at most [`MAX_TILT_TURN`] degrees
//!   when no programmatic move turns it in the frame (a zoom past the
//!   gesture's point flipped the view).
//! - `gesture_point_moves_only_with_the_camera`: the engine takes the
//!   gesture's point for one to take again only in a frame a programmatic
//!   move, a translation, a flight or follow mode moved the camera; and
//!   `no_gesture_sample_during_an_animation`: it asks a gesture move for a
//!   sample only while no flight, follow mode or translation moves the
//!   camera.
//! - `tilt_keeps_the_horizon_level`: such a frame does not change the angle
//!   of the camera's right vector to the plane level at the pivot by more
//!   than 0.001 degrees (the tilt turns about the pivot's vertical and the
//!   camera's own right, which keep it).
//!
//! The exploration runs with `enableCollisionDetection` on and again with it
//! off. Without it a zoom may pass any surface, and the distance a step
//! scales with counts as at least 10 m (a -100 notch then moves 2.86 m or
//! more), so `zoom_never_passes_the_surface` and
//! `zoom_in_stays_within_the_point_it_carried` are not checked, nor the
//! reach states only they count ([`NOT_CHECKED_WITHOUT_COLLISION`]); the
//! other rules are.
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
/// Where the terrain stands when a case starts below sea level, in meters
/// above the ellipsoid.
const BELOW_SEA_LEVEL: f64 = -430.;
/// How far one tilt frame may turn the view, in degrees.
const MAX_TILT_TURN: f64 = 15.;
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
/// terrain, which stands `raise` meters above the ellipsoid; with a face
/// (a mountain side, a facade) `wall` meters ahead along the view ray, and
/// the frontend's pick reading the texel `texel` CSS pixels right and down
/// of the center of the view.
#[derive(Clone, Copy, Debug)]
struct Start {
    height: f64,
    pitch: f64,
    raise: f64,
    wall: Option<f64>,
    texel: (f64, f64),
}

impl Start {
    /// A start with no face ahead and the texel of an even-sized canvas at
    /// a pixel ratio of 1, half a pixel right and down of the center.
    fn at(height: f64, pitch: f64, raise: f64) -> Self {
        Self {
            height,
            pitch,
            raise,
            wall: None,
            texel: (0.5, 0.5),
        }
    }

    /// `setCamera` to `height` meters above the terrain at the start's pitch;
    /// below the ellipsoid, as a target the camera looks at from 1 km (a
    /// camera position is set no lower than the ellipsoid).
    fn change(self, height: f64) -> CameraEvent {
        let orientation = Some(CameraOrientation {
            heading: Some(-70.),
            pitch: Some(self.pitch),
            roll: Some(0.),
        });
        let height = self.raise + height;
        if height < 0. {
            let distance = 1000.;
            let target = height + distance * self.pitch.to_radians().sin();
            return CameraEvent::Change {
                position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, target)),
                orientation,
                distance: Some(distance),
            };
        }
        CameraEvent::Change {
            position: Some(Vec3::new(TOKYO_BAY.0, TOKYO_BAY.1, height)),
            orientation,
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
    /// `rotateAroundAxis` about the vertical at the camera by this many
    /// tenths of a degree: a turn in place, also below the ellipsoid.
    Turn(u8),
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
    /// The left button drags by `dx`, `dy` thousandths of the canvas height
    /// each frame for `frames` frames, from a mouse down measuring `scene`.
    MouseDrag {
        dx: i8,
        dy: i8,
        frames: u8,
        scene: Scene,
    },
    /// The left button drags by `dx`, `dy` thousandths of the canvas height
    /// each frame for `drag` frames, then ctrl is pressed with the button
    /// still down and the drag tilts for `tilt` frames.
    DragThenTilt {
        dx: i8,
        dy: i8,
        drag: u8,
        tilt: u8,
        scene: Scene,
    },
    /// The right button drags by `dy` thousandths of the canvas height each
    /// frame for `frames` frames: a tilt.
    MouseTilt {
        dy: i8,
        frames: u8,
        scene: Scene,
    },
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
    /// A move and a two-finger tilt move in one frame; the fingers come down
    /// first when none are.
    MoveThenTilt(SameFrameMove),
    /// Auto-rotation and a two-finger tilt move in each of `frames` frames.
    AutoRotateTilt(u8),
    /// The fingers come down measuring `scene` while a wheel zoom whose
    /// sample hit nothing runs on, 20 frames, then a tilt move.
    ZoomThroughPress(Scene),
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
        (2u8..=20).prop_map(SameFrameMove::Turn),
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
        1 => (-20i8..=20, -20i8..=20, 1u8..=20, generate_scene())
            .prop_map(|(dx, dy, frames, scene)| Step::MouseDrag { dx, dy, frames, scene }),
        1 => (prop_oneof![1i8..=20, -20i8..=-1], 1u8..=40, generate_scene())
            .prop_map(|(dy, frames, scene)| Step::MouseTilt { dy, frames, scene }),
        1 => (-20i8..=20, -20i8..=20, 1u8..=20, 1u8..=20, generate_scene())
            .prop_map(|(dx, dy, drag, tilt, scene)| Step::DragThenTilt { dx, dy, drag, tilt, scene }),
        4 => (generate_scene(), 1u8..=200, prop::sample::select(vec![8u8, 14, 30]))
            .prop_map(|(scene, percent, frames)| Step::TranslateInGesture { scene, percent, frames }),
        3 => (direction, 1u8..=200, prop_oneof![2 => Just(1u8), 1 => 2u8..=29, 2 => Just(30u8)])
            .prop_map(|(direction, percent, frames)| Step::Translate { direction, percent, frames }),
        2 => (generate_jump(), 10u16..=3000).prop_map(|(jump, height)| Step::Jump { jump, height }),
        2 => same_frame_move.clone().prop_map(Step::MoveThenZoom),
        2 => same_frame_move.prop_map(Step::MoveThenTilt),
        1 => (2u8..=20).prop_map(Step::AutoRotateTilt),
        3 => generate_scene().prop_map(Step::ZoomThroughPress),
        2 => (8u8..=40, 7u8..=12).prop_map(|(frames, gap)| Step::AutoRotate { frames, gap }),
        1 => any::<bool>().prop_map(Step::Follow),
        1 => Just(Step::RefreshLands),
        3 => (1u8..=40).prop_map(Step::Frames),
    ]
}

fn generate_start() -> impl Strategy<Value = Start> {
    let looking_down = (
        prop::sample::select(vec![30., 100., 500., 2000.]),
        prop::sample::select(vec![-41., -80.]),
        Just(None),
        Just(false),
    );
    let looking_up = (
        prop::sample::select(vec![1.7, 5.]),
        Just(20.),
        Just(None),
        Just(false),
    );
    let grazing = (
        Just(10.),
        prop::sample::select(vec![-0.5, -0.2]),
        Just(None),
        Just(false),
    );
    // Level at a face: at pitch 0 the view ray misses the globe.
    let level = (
        prop::sample::select(vec![10., 1800.]),
        prop::sample::select(vec![0., 1., -1.]),
        prop::sample::select(vec![FACADE, 520., 1384.]).prop_map(Some),
        Just(false),
    );
    // Over terrain below sea level (the Dead Sea shore, 430 m below the
    // ellipsoid): the camera is below the ellipsoid too.
    let below = (
        prop::sample::select(vec![30., 100.]),
        prop::sample::select(vec![-41., -10.]),
        Just(None),
        Just(true),
    );
    // The texel the pick reads, `floor(center * dpr) + 0.5` device pixels
    // across: up to half a device pixel either way of the center.
    let offset = || prop::sample::select(vec![-0.45, -0.25, 0., 0.25, 0.5]);
    (
        prop_oneof![3 => looking_down, 1 => looking_up, 1 => grazing, 2 => level, 2 => below],
        prop_oneof![1 => Just(0.), 2 => Just(300.)],
        prop::sample::select(vec![1., 2., 3.]),
        offset(),
        offset(),
    )
        .prop_map(|((height, pitch, wall, below), raise, dpr, x, y)| Start {
            height,
            pitch,
            raise: if below { BELOW_SEA_LEVEL } else { raise },
            wall,
            texel: (x / dpr, y / dpr),
        })
}

/// `cameraLeftViewRay` (`web/navara_three/src/pick/terrainSample.ts`):
/// whether the camera turned or moved more than 0.1 mm sideways between two
/// poses.
fn camera_left_view_ray(from: &Transform, to: &Transform) -> bool {
    if from.rotation.angle_between(to.rotation) > 1e-9 {
        return true;
    }
    let moved = to.translation - from.translation;
    let along = moved.dot(from.forward());
    let off = (moved - from.forward() * along).length();
    off > 1e-4
}

fn radii(raise: f64) -> Vec3 {
    Vec3::new(WGS84_A + raise, WGS84_A + raise, WGS84_B + raise)
}

/// Whether `point` lies outside the ellipsoid raised by `raise` meters.
fn above(point: Vec3, raise: f64) -> bool {
    let p = point / radii(raise);
    p.dot(p) > 1.
}

/// Distance along the view ray to the ellipsoid raised by `raise` meters,
/// if the ray meets it ahead.
fn view_ray_hit(camera: &Transform, raise: f64) -> Option<f64> {
    ray_hit(camera.translation, camera.forward(), raise)
}

/// Distance along the ray from `origin` in the unit direction `dir` to the
/// ellipsoid raised by `raise` meters, if the ray meets it ahead.
fn ray_hit(origin: Vec3, dir: Vec3, raise: f64) -> Option<f64> {
    let r = radii(raise);
    let (o, d) = (origin / r, dir / r);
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
/// the angle the ray meets the ellipsoid's surface at the point, or within a
/// millimeter.
fn along_view_ray(point: Vec3, camera: &Transform) -> Option<f64> {
    let forward = camera.forward();
    let to_point = point - camera.translation;
    let along = to_point.dot(forward);
    let off = (to_point - forward * along).length();
    let normal = (point / (radii(0.) * radii(0.))).normalize();
    let sin = forward.dot(normal).abs().min(1.);
    let cos = (1. - sin * sin).sqrt();
    let share = NEAR_VIEW_RAY * sin / cos.max(sin);
    (along > 0. && off <= (share * along.max(1.)).max(1e-3)).then_some(along)
}

/// The ellipsoid's normal at `point`: the local vertical.
fn vertical_at(point: Vec3) -> Vec3 {
    (point / (radii(0.) * radii(0.))).normalize()
}

/// The angle of the camera's right vector out of the plane perpendicular to
/// the ellipsoid's normal at `point`, in degrees.
fn roll_at(camera: &Transform, point: Vec3) -> f64 {
    camera
        .right()
        .dot(vertical_at(point))
        .clamp(-1., 1.)
        .asin()
        .to_degrees()
}

/// A ball standing for something on the terrain the frontend measured
/// (something nearer, a facade): its center and radius.
type Ball = (Vec3, f64);

/// Distance along the ray from `origin` in the unit direction `dir` to
/// `ball`, if it meets it ahead.
fn ball_ray_hit(origin: Vec3, dir: Vec3, (center, radius): Ball) -> Option<f64> {
    let to_center = center - origin;
    let along = to_center.dot(dir);
    let off2 = to_center.length_squared() - along * along;
    let half = (radius * radius - off2).sqrt();
    let near = along - half;
    (half.is_finite() && near > 0.).then_some(near)
}

/// The frontend's side of the terrain samples, and the surfaces it sees.
struct Frontend {
    raise: f64,
    /// The texel the pick reads, in CSS pixels right and down of the center
    /// of the view.
    texel: (f64, f64),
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
    fn new(start: Start, camera: &Transform) -> Self {
        // A face ahead: a mountain side, or a facade [`FACADE`] meters tall.
        let balls = start
            .wall
            .map(|wall| {
                let radius = if wall > FACADE { 3000. } else { FACADE };
                (
                    camera.translation + camera.forward() * (wall + radius),
                    radius,
                )
            })
            .into_iter()
            .collect();
        Self {
            raise: start.raise,
            texel: start.texel,
            balls,
            now: 0.,
            sample: None,
            refresh: None,
            from_refresh: false,
        }
    }

    /// Distance along the view ray to the nearest surface ahead: the
    /// terrain or a ball.
    fn hit(&self, camera: &Transform) -> Option<f64> {
        self.ray_hit(camera.translation, camera.forward())
    }

    /// Distance along the ray from `origin` in the unit direction `dir` to
    /// the nearest surface ahead.
    fn ray_hit(&self, origin: Vec3, dir: Vec3) -> Option<f64> {
        if !self.outside(origin) {
            return None;
        }
        self.balls
            .iter()
            .filter_map(|ball| ball_ray_hit(origin, dir, *ball))
            .chain(ray_hit(origin, dir, self.raise))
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
        self.outside_known_but(point, known, &[])
    }

    /// [`Self::outside_known`], but for the balls of `passed`.
    fn outside_known_but(&self, point: Vec3, known: usize, passed: &[usize]) -> bool {
        above(point, self.raise)
            && self.balls[..known]
                .iter()
                .enumerate()
                .filter(|(i, _)| !passed.contains(i))
                .all(|(_, (center, radius))| (point - *center).length() > *radius)
    }

    /// The balls the camera went through moving from `from` to `to`.
    fn passed(&self, from: Vec3, to: Vec3) -> impl Iterator<Item = usize> + '_ {
        let (path, length) = ((to - from).normalize_or_zero(), from.distance(to));
        self.balls
            .iter()
            .enumerate()
            .filter(move |(_, (center, radius))| {
                let along = (*center - from).dot(path).clamp(0., length);
                (from + path * along).distance(*center) < *radius
            })
            .map(|(i, _)| i)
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
        if let Scene::Miss = scene {
            return None;
        }
        // The pick reads the texel nearest the center, along its own ray
        // (`pickTerrain.ts` `_texelCenter`), and the cache places the point
        // on the view ray at its view depth (`onViewRay`).
        let (x, y) = self.texel;
        let dir = (Quat::from_axis_angle(camera.right(), -y * PIXEL)
            * Quat::from_axis_angle(camera.up(), -x * PIXEL))
            * camera.forward();
        let along = self.ray_hit(camera.translation, dir)? * dir.dot(camera.forward());
        (along > 0.).then(|| camera.translation + camera.forward() * along)
    }

    /// `TerrainSampleCache.get` at `camera`: the point served, and how many
    /// balls there were when it was measured.
    fn get(&mut self, scene: Scene, camera: &Transform) -> (Option<Vec3>, usize) {
        let stale = match self.sample {
            None => true,
            Some((point, pose, at, _)) => {
                let passed = point
                    .is_some_and(|point| (point - camera.translation).dot(camera.forward()) <= 0.);
                camera_left_view_ray(&pose, camera)
                    || passed
                    || (self.refresh.is_none() && self.now - at > MAX_AGE_MS)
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
    /// For `zoom_in_keeps_moving`: the pose, the distance to the point and
    /// the distance the zoom scales with.
    keeps_moving: Option<(Transform, f64, f64)>,
    frames: u32,
    interrupted: bool,
    pinch: bool,
    /// A programmatic move reached the engine in the input's frame.
    moved: Option<SameFrameMove>,
    /// For `zoom_in_stays_within_the_point_it_carried`: the pose and the
    /// distance the point bounds a zoom-in by.
    within: Option<(Transform, f64)>,
    /// A translation, a flight, follow mode or a programmatic move after the
    /// input's frame moved the camera during it.
    disturbed: bool,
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
    /// camera while the fingers were down.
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
    /// A zoom-out looking past the globe with a point kept.
    zoom_out_looking_past_the_globe_at_a_surface,
    /// `zoom_in_keeps_moving` checked.
    zoom_in_checked_for_moving,
    /// `zoom_in_keeps_moving` checked right after a zoom-out, with a point
    /// the frontend measured before the camera backed out.
    zoom_in_checked_after_a_zoom_out,
    /// A zoom checked against a measured face with the view ray missing the
    /// globe.
    zoom_at_a_level_view,
    /// `tilt_keeps_its_pivot` checked on a two-finger tilt or rotation.
    touch_tilt_checked,
    /// `tilt_keeps_its_pivot` checked on a right-button drag.
    mouse_tilt_checked,
    /// `tilt_keeps_its_pivot` checked after a programmatic move during the
    /// gesture made it take its point again from a move's sample.
    tilt_after_a_programmatic_move,
    /// `tilt_keeps_the_horizon_level` checked on a tilt after a drag in the
    /// same gesture.
    tilt_after_a_drag_in_the_gesture,
    /// `tilt_keeps_its_pivot` checked at a level view on a measured face.
    tilt_at_a_level_view,
    /// A tilt checked in the frame a programmatic move reached the engine.
    tilt_in_the_frame_of_a_programmatic_move,
    /// A tilt checked after a zoom took the camera past the gesture's point.
    tilt_after_the_camera_passed_its_point,
    /// A gesture move while a flight, follow mode or a translation moved the
    /// camera.
    gesture_move_during_an_animation,
    /// `zoom_in_stays_within_the_point_it_carried` checked.
    zoom_in_checked_within_its_point,
    /// `zoom_in_stays_within_the_point_it_carried` checked below the
    /// ellipsoid.
    zoom_below_the_ellipsoid,
}

/// The gesture the buttons or fingers held down make, for
/// `tilt_keeps_its_pivot`.
struct Gesture {
    /// The point a tilt turns about: the one the press that started the
    /// gesture measured, or the one a move of it brought after a
    /// programmatic move; none when the engine takes it itself (nothing
    /// measured, or on the view ray after a drag).
    point: Option<Vec3>,
    /// The point its last checked tilt frame turned about.
    pivot: Option<Vec3>,
    /// Since the last checked tilt frame, a programmatic move took the
    /// camera elsewhere.
    moved: bool,
    /// Since the last checked tilt frame, a drag (or a turn about another
    /// point) took the gesture's point off the view ray.
    dragged: bool,
    /// The gesture took its point again after a programmatic move.
    retaken: bool,
    /// It took its point again since the last checked tilt frame.
    retaken_since_tilt: bool,
}

struct Explorer {
    rig: ZoomRig,
    start: Start,
    /// `enableCollisionDetection`.
    collision: bool,
    frontend: Frontend,
    /// The buttons and fingers down, as the engine's input layer follows
    /// them to tell the press that starts a gesture.
    held: navara_input::HeldInputs,
    gesture: Option<Gesture>,
    fingers: Option<[navara_math::Vec2; 2]>,
    follow: bool,
    /// The point the engine keeps: the last one sent, and how many balls
    /// there were when it was measured.
    point: Option<Vec3>,
    /// The point's distance along the view ray when it was sent.
    point_arrived: f64,
    /// A rule a gesture move broke before its frame.
    violation: Option<String>,
    /// A rotation (its axis and angle) that reaches the engine in the frame
    /// of the next tilt move, the only programmatic move in it.
    same_frame_turn: Option<(Vec3, f64)>,
    /// The balls a move back along the view took the camera through since the
    /// frontend measured
    /// the sample the engine keeps: a zoom-in after backing out through one
    /// may enter it, as on main (that is for collision detection).
    passed: Vec<usize>,
    known_balls: usize,
    zoom: Option<Zoom>,
    /// A translation moved the camera while the fingers were down.
    translated_in_gesture: bool,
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
        Self::with_collision(start, true)
    }

    fn with_collision(start: Start, collision: bool) -> Self {
        let mut rig = ZoomRig::with_camera(start.change(start.height));
        rig.app.add_plugins(navara_input::InputPlugin);
        rig.controller().enable_collision_detection = collision;
        let camera = rig.camera();
        Self {
            rig,
            start,
            collision,
            frontend: Frontend::new(start, &camera),
            held: navara_input::HeldInputs::default(),
            gesture: None,
            fingers: None,
            follow: false,
            point: None,
            point_arrived: 0.,
            violation: None,
            same_frame_turn: None,
            passed: vec![],
            known_balls: 0,
            zoom: None,
            translated_in_gesture: false,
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

    /// The point the frontend serves for an input now, which the engine
    /// keeps for the zoom.
    fn sample(&mut self, scene: Scene) -> Option<Vec3> {
        let camera = self.rig.camera();
        let measured_before = self.frontend.sample.map(|(_, pose, ..)| pose);
        let (point, known) = self.frontend.get(scene, &camera);
        self.known_balls = known;
        self.point = point;
        self.point_arrived = point.map_or(0., |point| {
            (point - camera.translation).dot(camera.forward())
        });
        let measured_now = self.frontend.sample.map(|(_, pose, ..)| pose);
        if measured_now != measured_before {
            self.zoomed_out_since_sample = false;
            self.passed.clear();
        }
        point
    }

    /// An input with the sample it carries (`Some(None)`: one that hit
    /// nothing), as `Core.input` takes it: the press that starts a gesture
    /// starts it with the sample's point, and the sample is the zoom's.
    fn input(&mut self, input: navara_input::Input, sample: Option<Option<Vec3>>) {
        let camera = self.rig.camera();
        if self.held.update(&input) {
            let point = sample.flatten();
            self.rig.controller().start_gesture(point, &camera);
            self.gesture = Some(Gesture {
                point,
                pivot: None,
                moved: false,
                dragged: false,
                retaken: false,
                retaken_since_tilt: false,
            });
        } else {
            self.take_gesture_sample(sample);
        }
        if let Some(point) = sample {
            self.rig.controller().set_terrain_sample(point, &camera);
        }
        navara_input::trigger_event(self.rig.app.world_mut(), Entity::PLACEHOLDER, input);
    }

    /// The sample a gesture move carries when the engine asks for one
    /// (`Core.needsGestureSample`): what the frontend serves for it now, of
    /// the surfaces already there.
    fn gesture_sample(&mut self) -> Option<Option<Vec3>> {
        let asks = self.held.any() && self.rig.controller().needs_gesture_sample();
        let animating = self.animating();
        self.reach.gesture_move_during_an_animation |= animating && self.held.any();
        if asks && animating && self.violation.is_none() {
            self.violation = Some(
                "no_gesture_sample_during_an_animation: the engine asked a gesture move for a sample while a flight, follow mode or a translation moved the camera"
                    .into(),
            );
        }
        asks.then(|| self.sample(Scene::Ground))
    }

    /// Whether a flight, follow mode or a translation moves the camera.
    fn animating(&mut self) -> bool {
        let (translate, translate_time, ..) = self.inertia();
        let translating =
            translate != Vec3::ZERO && translate_time < self.rig.controller().translate_duration;
        self.flying() || self.engine_follows() || translating
    }

    /// As `Core.input` does with a sample a gesture move carries: the held
    /// gesture takes its point again when the engine asks for one.
    fn take_gesture_sample(&mut self, sample: Option<Option<Vec3>>) {
        let camera = self.rig.camera();
        if let Some(point) = sample
            && self.held.any()
            && self.rig.controller().needs_gesture_sample()
        {
            self.rig.controller().start_gesture(point, &camera);
            if let Some(gesture) = &mut self.gesture {
                gesture.point = point;
                gesture.moved = true;
                gesture.retaken = true;
                gesture.retaken_since_tilt = true;
            }
        }
    }

    /// Whether the engine's next frame takes the fingers at `fingers` for a
    /// pinch (`Core.nextTouchGesture`), and what it takes them for.
    fn next_touch_gesture(
        &mut self,
        fingers: [navara_math::Vec2; 2],
    ) -> Option<navara_input::TouchGesture> {
        if self.held.fingers_changed() {
            return None;
        }
        let positions = [(0, fingers[0]), (1, fingers[1])];
        self.rig
            .app
            .world()
            .resource::<navara_input::TouchList>()
            .next_gesture(&positions)
    }

    /// Two fingers move to `fingers`, carrying the sample of `scene` when
    /// the engine takes the move for a pinch; whether it takes it for a
    /// tilt or a rotation.
    fn move_fingers(&mut self, fingers: [navara_math::Vec2; 2], scene: Scene) -> bool {
        use navara_input::TouchGesture::*;
        let gesture = self.next_touch_gesture(fingers);
        let sample = self.gesture_sample().or_else(|| {
            (matches!(gesture, Some(Pinch | Spread)) && self.zooms()).then(|| self.sample(scene))
        });
        self.fingers = Some(fingers);
        for (id, position) in fingers.into_iter().enumerate() {
            let input = navara_input::Input::Touch(navara_input::TouchInput {
                state: navara_input::TouchState::Move,
                position,
                id: id as i32,
            });
            self.input(input, sample);
        }
        matches!(gesture, Some(DoubleSwipe | Rotate))
    }

    /// A two-finger tilt move of the fingers at `fingers`, with `event`
    /// reaching the engine in the same frame.
    fn tilt_fingers(
        &mut self,
        mut fingers: [navara_math::Vec2; 2],
        event: Option<CameraEvent>,
    ) -> Result<(), String> {
        for finger in &mut fingers {
            finger.y += 4.;
        }
        let tilt = self.move_fingers(fingers, Scene::Ground);
        let moved = event.is_some();
        if let Some(event) = event {
            if let CameraEvent::RotateAroundAxis { axis, angle } = event {
                // `rotateAround` turns about the vertical where the view ray
                // meets the ellipsoid.
                let camera = self.rig.camera();
                let axis = axis.unwrap_or_else(|| {
                    let ahead = view_ray_hit(&camera, 0.).unwrap_or(0.);
                    vertical_at(camera.translation + camera.forward() * ahead)
                });
                self.same_frame_turn = Some((axis, angle));
            }
            self.write(event);
        }
        self.frame_turning(moved, tilt)
    }

    fn write(&mut self, event: CameraEvent) {
        self.rig.app.world_mut().write_message(event);
    }

    /// Starts the check of a zoom input about to apply.
    fn start_zoom(&mut self, wheel: Option<f32>, out: bool, moved: Option<SameFrameMove>) {
        let camera = self.rig.camera();
        let near = self.rig.near();
        let along = self.point.and_then(|point| along_view_ray(point, &camera));
        // A `setCamera` at the camera's own position lifts a camera below the
        // ellipsoid to it.
        let displaced = matches!(
            moved,
            Some(SameFrameMove::Forward(_) | SameFrameMove::Jump(..))
        ) || matches!(moved, Some(SameFrameMove::Pitch(_)))
            && !above_ellipsoid(camera.translation);
        let past_the_globe = out && view_ray_hit(&camera, 0.).is_none();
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
                let behind = self.rig.controller().surface_behind;
                let back = behind
                    .filter(|_| !self.collision)
                    .map(|point| -(point - camera.translation).dot(camera.forward()))
                    .filter(|back| *back >= 0.);
                let scale = back.map_or(along - near, |back| {
                    (along - near).min(back.max(PASS_THROUGH_MIN_DISTANCE))
                });
                Some((camera, along, scale))
            }
            _ => None,
        };
        // The engine bounds a zoom-in by the distance to the point it keeps
        // while the point lies near the view ray, else by the nearer of the
        // distance it had when it arrived and the surface it knows.
        let within = self.point.filter(|_| !out && !displaced).map(|point| {
            let along = (point - camera.translation).dot(camera.forward());
            (camera, self.point_arrived.max(along))
        });
        self.zoom = Some(Zoom {
            point: self.point,
            known_balls: if out { 0 } else { self.known_balls },
            measured: along.is_some() && !displaced && !past_the_globe,
            keeps_moving,
            frames: 0,
            interrupted: false,
            pinch: wheel.is_none(),
            moved,
            within,
            disturbed: !applies,
        });
        if out {
            self.zoomed_out_since_sample = true;
        }
    }

    /// Runs a frame and checks the rules over it; `moved` when a
    /// programmatic move reaches the engine in it.
    fn frame(&mut self, moved: bool) -> Result<(), String> {
        self.frame_turning(moved, false)
    }

    /// [`Self::frame`], in which the held gesture tilts or rotates the
    /// camera when `tilts`.
    fn frame_turning(&mut self, moved: bool, tilts: bool) -> Result<(), String> {
        if let Some(violation) = self.violation.take() {
            return Err(violation);
        }
        if moved && let Some(gesture) = &mut self.gesture {
            gesture.moved = true;
        }
        let before = self.rig.camera();
        let (flagged_before, left_view_before) = {
            let controller = self.rig.controller();
            (
                controller.gesture_anchor_moved,
                controller.gesture_anchor_left_view,
            )
        };
        let near = self.rig.near();
        let passed_anchor = self
            .rig
            .controller()
            .gesture_anchor
            .is_some_and(|(point, _)| (point - before.translation).dot(before.forward()) <= near);
        let (_, translate_before, _, zoom_time_before) = self.inertia();
        let flying = self.flying();
        let follows = self.engine_follows();
        let zoom_duration = self.rig.controller().zoom_inertia_duration();
        let input_frame = self.zoom.as_ref().is_some_and(|z| z.frames == 0);
        self.rig.frame(FRAME);
        self.held.frame_ran();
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
        // A flight, follow mode or a translation in the frame sets the
        // pivot itself.
        let tilted = tilts && !translated && !flying && !follows && !self.engine_follows();
        let (left_view, flagged) = {
            let controller = self.rig.controller();
            (
                controller.gesture_anchor_left_view,
                controller.gesture_anchor_moved,
            )
        };
        let engine_moved = moved || translated || flying || follows || self.engine_follows();
        // A jump or a translation in the frame moves the camera by more than
        // a tilt; a rotation in it only turns it.
        let turn_in_frame = self.same_frame_turn.take();
        let jumped = engine_moved && !(turn_in_frame.is_some() && !translated);
        if flagged && !flagged_before && !engine_moved {
            return Err(
                "gesture_point_moves_only_with_the_camera: the engine took the gesture's point for one to take again with no programmatic move in the frame"
                    .into(),
            );
        }
        if tilted && let Some(gesture) = &mut self.gesture {
            let pivot = self.rig.orbit().pivot;
            // From where the camera was, unless a programmatic move took it
            // elsewhere in the frame; the tilt keeps it looking at the pivot.
            let from = if engine_moved { &after } else { &before };
            let ahead = (pivot - from.translation).dot(from.forward());
            if ahead <= near {
                return Err(format!(
                    "tilt_pivot_lies_ahead: a tilt frame turned about a point {ahead} m along the view ray, the near plane {near} m"
                ));
            }
            // A jump in the frame turns the view itself.
            let turn = before.forward().angle_between(after.forward()).to_degrees();
            if turn > MAX_TILT_TURN && !jumped {
                return Err(format!(
                    "tilt_turns_the_view_a_little: a tilt frame turned the view by {turn} degrees"
                ));
            }
            if let Some(last) = gesture.pivot
                && pivot.distance(last) > 1e-6
                && !(flagged || gesture.retaken_since_tilt || gesture.dragged || passed_anchor)
            {
                return Err(format!(
                    "tilt_keeps_its_pivot: a tilt frame turned about a point {} m from the last one, with no programmatic move or drag between",
                    pivot.distance(last)
                ));
            }
            // A programmatic move may leave the tilt a point of the ellipsoid
            // to turn about until a gesture move brings a sample: the engine
            // keeps the point to be taken again, and asks for one once no
            // flight, follow mode or translation moves the camera on.
            if !gesture.dragged
                && !passed_anchor
                && let Some(expected) = gesture.point
                && pivot.distance(expected) > 1e-6
                && !flagged
            {
                return Err(format!(
                    "tilt_keeps_its_pivot: a tilt frame turned about a point {} m from the one the gesture measured{}",
                    pivot.distance(expected),
                    if gesture.moved {
                        ", and the engine no longer asks for a sample after the programmatic move"
                    } else {
                        ""
                    }
                ));
            }
            if left_view && !left_view_before {
                return Err(
                    "tilt_keeps_its_pivot: a tilt frame took the gesture's point off the view ray"
                        .into(),
                );
            }
            // The tilt turns the camera about the pivot's vertical and about
            // its own right: the right vector's angle to the plane level at
            // the pivot stays. A rotation in the frame about another vertical
            // changes it by at most its angle times the angle between the
            // two verticals.
            let roll = (roll_at(&after, pivot) - roll_at(&before, pivot)).abs();
            let turned = turn_in_frame.map_or(0., |(axis, angle)| {
                angle.abs() * axis.angle_between(vertical_at(pivot)).to_degrees()
            });
            if roll > 1e-3 + turned && !jumped {
                return Err(format!(
                    "tilt_keeps_the_horizon_level: a tilt frame rolled the camera by {roll} degrees"
                ));
            }
            let reach = &mut self.reach;
            reach.touch_tilt_checked |= self.fingers.is_some();
            reach.mouse_tilt_checked |= self.fingers.is_none();
            reach.tilt_after_a_programmatic_move |= gesture.moved && gesture.retaken;
            reach.tilt_after_a_drag_in_the_gesture |= gesture.dragged;
            reach.tilt_at_a_level_view |= self.start.wall.is_some() && gesture.point.is_some();
            reach.tilt_in_the_frame_of_a_programmatic_move |= moved;
            reach.tilt_after_the_camera_passed_its_point |= passed_anchor;
            if gesture.dragged || passed_anchor {
                gesture.point = None;
            }
            gesture.pivot = Some(pivot);
            gesture.moved = flagged;
            gesture.dragged = false;
            gesture.retaken_since_tilt = false;
        } else if let Some(gesture) = &mut self.gesture {
            gesture.moved |= flagged;
            gesture.dragged |= left_view;
        }
        if let Some(zoom) = &mut self.zoom {
            zoom.frames += 1;
            // A turn in the input's frame reached the engine before the zoom:
            // the point counts as the engine saw it, from the view ray the
            // zoom moves along.
            if input_frame
                && matches!(
                    zoom.moved,
                    Some(SameFrameMove::Rotate | SameFrameMove::Pitch(_) | SameFrameMove::Turn(_))
                )
            {
                zoom.measured &= zoom
                    .point
                    .is_some_and(|point| along_view_ray(point, &after).is_some());
            }
        }
        let raise = self.start.raise;
        if let Some(zoom) = self.zoom.as_ref().filter(|_| checked && self.collision) {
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
                    reach.pinch_after_translation |= zoom.pinch && self.translated_in_gesture;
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
                    reach.zoom_at_a_level_view |= view_ray_hit(&before, 0.).is_none();
                }
                if !self.frontend.outside_known_but(
                    after.translation,
                    zoom.known_balls,
                    &self.passed,
                ) {
                    return Err(format!(
                        "zoom_never_passes_the_surface: a frame of the zoom started {} frames ago took the camera into a surface",
                        zoom.frames - 1
                    ));
                }
            } else if raise >= 0. && above_ellipsoid(before.translation) {
                // The engine knows the ellipsoid; below sea level, nothing.
                reach.zoom_in_the_frame_of_a_jump |= input_frame && zoom.moved.is_some();
                if !above_ellipsoid(after.translation) {
                    return Err(format!(
                        "zoom_never_passes_the_surface: a frame of the zoom started {} frames ago took the camera below the ellipsoid",
                        zoom.frames - 1
                    ));
                }
            }
        }
        let follows_now = self.engine_follows();
        if let Some(zoom) = &mut self.zoom {
            // A programmatic move after the input's frame moves the camera
            // too.
            zoom.disturbed |=
                translated || flying || follows || follows_now || (moved && !input_frame);
        }
        if let Some(zoom) = &self.zoom
            && self.collision
            && !zoom.interrupted
            && !zoom.disturbed
            && zoom.frames <= 8
            && let Some((start, bound)) = zoom.within
        {
            self.reach.zoom_in_checked_within_its_point = true;
            self.reach.zoom_below_the_ellipsoid |= !above_ellipsoid(start.translation);
            let moved = moved_forward(&start, &after);
            // The bound includes what a rotation in the input's frame moves
            // the camera by along the view.
            if moved > 0.51 * bound + 1e-6 {
                return Err(format!(
                    "zoom_in_stays_within_the_point_it_carried: a zoom-in moved the camera {moved} m toward a point {bound} m away"
                ));
            }
        }
        if let Some(zoom) = &self.zoom
            && !zoom.interrupted
            && zoom.frames == 7
            && let Some((start, along, scale)) = zoom.keeps_moving
        {
            self.reach.zoom_in_checked_for_moving = true;
            if self.zoomed_out_since_sample {
                self.reach.zoom_in_checked_after_a_zoom_out = true;
            }
            let moved = moved_forward(&start, &after);
            if moved < 0.2 * scale {
                return Err(format!(
                    "zoom_in_keeps_moving: a zoom-in moved {moved} m toward a point {along} m away"
                ));
            }
        }
        // A zoom-out (or any move back along the view) the camera went back
        // through a surface by.
        let backward = (after.translation - before.translation).dot(before.forward()) < 0.;
        let passed: Vec<_> = if backward {
            self.frontend
                .passed(before.translation, after.translation)
                .collect()
        } else {
            vec![]
        };
        for ball in passed {
            if !self.passed.contains(&ball) {
                self.passed.push(ball);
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
            self.sample(scene);
            let (point, camera) = (self.point, self.rig.camera());
            self.take_gesture_sample(Some(point));
            self.rig.controller().set_terrain_sample(point, &camera);
        }
        let mut shift = 0.;
        if let Some(moved) = moved {
            let event = self.same_frame_event(moved);
            shift = self.rotation_shift(&event);
            self.write(event);
        }
        self.start_zoom(Some(delta), delta > 0., moved);
        if let Some((_, bound)) = self.zoom.as_mut().and_then(|zoom| zoom.within.as_mut()) {
            // The rotation moves the camera along the view too, about a pivot
            // up to kilometers away.
            *bound += 2. * shift;
        }
        self.rig.send_wheel(delta);
        self.frame(moved.is_some())
    }

    fn same_frame_event(&mut self, moved: SameFrameMove) -> CameraEvent {
        match moved {
            SameFrameMove::Forward(percent) => {
                self.translated_in_gesture |= self.fingers.is_some();
                self.translate_event(CameraDirection::Forward, percent)
            }
            SameFrameMove::Rotate => self.rotate_event(),
            // `rotateAroundAxis` with an axis turns about the globe's center:
            // about the axis through the camera, a turn in place.
            SameFrameMove::Turn(tenths) => CameraEvent::RotateAroundAxis {
                axis: Some(self.rig.camera().translation.normalize()),
                angle: (tenths as f64 / 10.).to_radians(),
            },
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

    /// How far `event`, a rotation, moves the camera along its view ray: about
    /// the globe's center for a given axis, else about the vertical where the
    /// view ray meets the ellipsoid.
    fn rotation_shift(&mut self, event: &CameraEvent) -> f64 {
        let CameraEvent::RotateAroundAxis { axis, angle } = *event else {
            return 0.;
        };
        let camera = self.rig.camera();
        let orbit = self.rig.orbit();
        let (axis, pivot) = match (axis, orbit.fixed_rotation_axis, orbit.fixed_rotation_pivot) {
            (Some(axis), ..) => (axis.normalize(), Vec3::ZERO),
            // A rotation goes on about the pivot the first one took.
            (None, Some(axis), Some(pivot)) => (axis, pivot),
            (None, ..) => match view_ray_hit(&camera, 0.) {
                Some(ahead) => {
                    let pivot = camera.translation + camera.forward() * ahead;
                    (vertical_at(pivot), pivot)
                }
                None => return 0.,
            },
        };
        let turned = pivot + Quat::from_axis_angle(axis, angle) * (camera.translation - pivot);
        (turned - camera.translation).dot(camera.forward()).max(0.)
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

    /// Both fingers come down at once or lift, as one touch event.
    fn touch(
        &mut self,
        state: navara_input::TouchState,
        fingers: [navara_math::Vec2; 2],
        sample: Option<Option<Vec3>>,
    ) {
        for (id, position) in fingers.into_iter().enumerate() {
            let input = navara_input::Input::Touch(navara_input::TouchInput {
                state,
                position,
                id: id as i32,
            });
            self.input(input, sample);
        }
    }

    fn fingers_down(&mut self, scene: Scene) -> Result<[navara_math::Vec2; 2], String> {
        // The fingers start the gesture: their touch start measures.
        let sample = Some(self.sample(scene));
        self.touch(navara_input::TouchState::Start, FINGERS, sample);
        self.fingers = Some(FINGERS);
        self.frame(false)?;
        Ok(FINGERS)
    }

    fn lift(&mut self) -> Result<(), String> {
        self.jumped_in_gesture = false;
        self.translated_in_gesture = false;
        if let Some(fingers) = self.fingers.take() {
            self.touch(navara_input::TouchState::End, fingers, None);
            self.frame(false)?;
        }
        Ok(())
    }

    /// A button drags by `delta` (in canvas heights) each frame for
    /// `frames` frames, from a mouse down measuring `scene`; the mouse down
    /// always carries a sample.
    fn mouse_drag(
        &mut self,
        button: MouseButton,
        delta: navara_math::Vec2,
        frames: u8,
        scene: Scene,
    ) -> Result<(), String> {
        self.lift()?;
        let sample = Some(self.sample(scene));
        let press = |state| {
            navara_input::Input::MouseButton(navara_input::MouseButtonInput { button, state })
        };
        self.input(press(navara_input::ButtonState::Pressed), sample);
        let result = self.mouse_moves(delta, frames, button == MouseButton::Right);
        self.input(press(navara_input::ButtonState::Released), None);
        result?;
        self.frame(false)
    }

    /// `frames` mouse moves by `delta` with a button down, each carrying
    /// the sample the engine asks for; `tilts` when they tilt.
    fn mouse_moves(
        &mut self,
        delta: navara_math::Vec2,
        frames: u8,
        tilts: bool,
    ) -> Result<(), String> {
        for _ in 0..frames {
            let sample = self.gesture_sample();
            self.take_gesture_sample(sample);
            if let Some(point) = sample {
                let camera = self.rig.camera();
                self.rig.controller().set_terrain_sample(point, &camera);
            }
            self.rig.app.world_mut().write_message(MouseMotion {
                delta: [delta.x as f32, delta.y as f32].into(),
            });
            self.frame_turning(false, tilts)?;
        }
        Ok(())
    }

    /// A left drag of `drag` frames, then ctrl pressed with the button still
    /// down and `tilt` frames of a tilt, in one press.
    fn drag_then_tilt(
        &mut self,
        delta: navara_math::Vec2,
        drag: u8,
        tilt: u8,
        scene: Scene,
    ) -> Result<(), String> {
        self.lift()?;
        let sample = Some(self.sample(scene));
        let press = |state| {
            navara_input::Input::MouseButton(navara_input::MouseButtonInput {
                button: MouseButton::Left,
                state,
            })
        };
        let ctrl = |state| {
            navara_input::Input::Keyboard(navara_input::KeyboardInput {
                logical_key: navara_input::Key::Control,
                key_code: navara_input::KeyCode::ControlLeft,
                state,
            })
        };
        self.input(press(navara_input::ButtonState::Pressed), sample);
        let mut result = self.mouse_moves(delta, drag, false);
        if result.is_ok() {
            self.input(ctrl(navara_input::ButtonState::Pressed), None);
            let tilt_delta = navara_math::Vec2::new(0., delta.y.abs().max(1e-3));
            result = self.mouse_moves(tilt_delta, tilt, true);
            self.input(ctrl(navara_input::ButtonState::Released), None);
        }
        self.input(press(navara_input::ButtonState::Released), None);
        result?;
        self.frame(false)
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
                // The zoom starts from the point the move carries.
                let gesture = self.next_touch_gesture(fingers);
                let asked = self.gesture_sample().is_some();
                let sample = asked
                    || self.zooms()
                        && matches!(
                            gesture,
                            Some(
                                navara_input::TouchGesture::Pinch
                                    | navara_input::TouchGesture::Spread
                            )
                        );
                if sample && !asked {
                    self.sample(scene);
                }
                self.start_zoom(None, dx < 0, None);
                let point = sample.then_some(self.point);
                self.fingers = Some(fingers);
                for (id, position) in fingers.into_iter().enumerate() {
                    let input = navara_input::Input::Touch(navara_input::TouchInput {
                        state: navara_input::TouchState::Move,
                        position,
                        id: id as i32,
                    });
                    self.input(input, point);
                }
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
                let tilt = self.move_fingers(fingers, Scene::Ground);
                self.frame_turning(false, tilt)?;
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
                let tilt = self.move_fingers(fingers, Scene::Ground);
                self.frame_turning(false, tilt)?;
            }
            Step::TouchEnd => self.lift()?,
            Step::MouseDrag {
                dx,
                dy,
                frames,
                scene,
            } => {
                let delta = navara_math::Vec2::new(dx as f64, dy as f64) * 1e-3;
                self.mouse_drag(MouseButton::Left, delta, frames, scene)?;
            }
            Step::MouseTilt { dy, frames, scene } => {
                let delta = navara_math::Vec2::new(0., dy as f64 * 1e-3);
                self.mouse_drag(MouseButton::Right, delta, frames, scene)?;
            }
            Step::DragThenTilt {
                dx,
                dy,
                drag,
                tilt,
                scene,
            } => {
                let delta = navara_math::Vec2::new(dx as f64, dy as f64) * 1e-3;
                self.drag_then_tilt(delta, drag, tilt, scene)?;
            }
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
                self.translated_in_gesture |= self.fingers.is_some();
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
            Step::MoveThenTilt(moved) => {
                let fingers = match self.fingers {
                    Some(fingers) => fingers,
                    None => self.fingers_down(Scene::Ground)?,
                };
                let event = self.same_frame_event(moved);
                self.tilt_fingers(fingers, Some(event))?;
            }
            Step::AutoRotateTilt(frames) => {
                for _ in 0..frames {
                    let fingers = match self.fingers {
                        Some(fingers) => fingers,
                        None => self.fingers_down(Scene::Ground)?,
                    };
                    let event = self.rotate_event();
                    self.tilt_fingers(fingers, Some(event))?;
                }
            }
            Step::ZoomThroughPress(scene) => {
                self.lift()?;
                self.wheel(-1000., Scene::Miss, None)?;
                let fingers = self.fingers_down(scene)?;
                for _ in 0..20 {
                    self.frame(false)?;
                }
                self.tilt_fingers(fingers, None)?;
            }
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
    run_case_with(start, true, steps)
}

fn run_case_with(start: Start, collision: bool, steps: &[Step]) -> Result<Reach, String> {
    let mut explorer = Explorer::with_collision(start, collision);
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

/// The reach states only `zoom_never_passes_the_surface` and
/// `zoom_in_stays_within_the_point_it_carried` count, which are not checked
/// without collision detection.
const NOT_CHECKED_WITHOUT_COLLISION: &[&str] = &[
    "pinch_after_translation",
    "pinch_after_jump",
    "zoom_with_a_landed_readback",
    "zoom_in_the_frame_of_a_rotation",
    "zoom_in_the_frame_of_a_jump",
    "zoom_near_raised_terrain",
    "zoom_toward_a_ball",
    "zoom_at_a_grazing_view",
    "zoom_in_the_frame_of_a_pitch_change",
    "zoom_at_a_level_view",
    "zoom_in_checked_within_its_point",
    "zoom_below_the_ellipsoid",
];

/// Runs the exploration under `config` with `enableCollisionDetection` set
/// to `collision`: fails on the first case that breaks a rule, or when too
/// few cases reach a [`Reach`] state it checks.
fn explore(config: ProptestConfig, collision: bool) -> Result<(), String> {
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let cases_reaching = std::cell::RefCell::new(vec![0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    runner
        .run(&strategy, |(start, steps)| {
            let reach = run_case_with(start, collision, &steps).map_err(TestCaseError::fail)?;
            for (count, reached) in cases_reaching.borrow_mut().iter_mut().zip(reach.flags()) {
                *count += usize::from(reached);
            }
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    let except = if collision {
        &[][..]
    } else {
        NOT_CHECKED_WITHOUT_COLLISION
    };
    let per_state = check_reached_except(&cases_reaching.borrow(), min_cases, except)?;
    // Written past the test harness's capture so that every run shows it.
    writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
    Ok(())
}

/// The count per [`Reach`] state, as printed; an error when fewer than
/// `min_cases` cases reached a state.
fn check_reached(counts: &[usize], min_cases: usize) -> Result<String, String> {
    check_reached_except(counts, min_cases, &[])
}

/// [`check_reached`] leaving out the states `except` names.
fn check_reached_except(
    counts: &[usize],
    min_cases: usize,
    except: &[&str],
) -> Result<String, String> {
    let mut rare = vec![];
    let mut per_state = String::new();
    for (name, count) in Reach::NAMES.iter().zip(counts) {
        if *count < min_cases && !except.contains(name) {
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
    if let Err(e) = explore(exploration_config(), true) {
        panic!("{e}");
    }
}

/// The same input without collision detection keeps the tilt rules and
/// `zoom_in_keeps_moving`.
#[test]
fn the_tilt_rules_hold_without_collision_detection() {
    if let Err(e) = explore(exploration_config(), false) {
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
    run_case(Start::at(500., -41., 300.), &steps).unwrap();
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
        let start = Start::at(10., pitch, 0.);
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

/// The review's seed 202 case, shrunk: after a pinch at a facade, a long
/// translation, a two-finger tilt and zooms in and out at a nearer surface,
/// a zoom-in toward the ball measured stays outside it.
#[test]
fn a_zoom_in_after_a_turn_and_a_zoom_out_stays_outside_the_ball() {
    use CameraDirection::Forward;
    let steps = [
        Step::Pinch {
            dx: 2,
            scene: Scene::Facade,
        },
        Step::Translate {
            direction: Forward,
            percent: 140,
            frames: 30,
        },
        Step::TwoFingerSwipe(1),
        Step::Wheel {
            delta: -300.,
            scene: Scene::Facade,
        },
        Step::MoveThenZoom(SameFrameMove::Forward(1)),
        Step::Translate {
            direction: Forward,
            percent: 1,
            frames: 1,
        },
        Step::TouchStart(Scene::Nearer),
        Step::Wheel {
            delta: 100.,
            scene: Scene::Ground,
        },
        Step::Wheel {
            delta: 1000.,
            scene: Scene::Ground,
        },
        Step::AutoRotate { frames: 10, gap: 7 },
    ];
    for texel in [(0.5, 0.5), (-0.45, -0.45), (0.5 / 3., -0.25 / 3.)] {
        let start = Start {
            texel,
            ..Start::at(2000., -41., 0.)
        };
        if let Err(e) = run_case(start, &steps) {
            panic!("{e}");
        }
    }
}

/// A level view along the side of Mt. Fuji (the view ray misses the globe)
/// at a face 1,384 m or 520 m ahead: two wheel notches of deltaY -300 toward
/// it, the second one served from the sample of the first, never take the
/// camera into it, whichever texel the pick reads.
#[test]
fn two_wheel_notches_at_a_level_view_stay_outside_the_face() {
    let steps = [
        Step::Wheel {
            delta: -300.,
            scene: Scene::Ground,
        },
        Step::Frames(3),
        Step::Wheel {
            delta: -300.,
            scene: Scene::Ground,
        },
        Step::Frames(20),
    ];
    for wall in [1384., 520.] {
        for dpr in [1., 2., 3.] {
            for texel in [(0.5, 0.5), (-0.45, -0.45), (0.5, -0.45)] {
                let start = Start {
                    wall: Some(wall),
                    texel: (texel.0 / dpr, texel.1 / dpr),
                    ..Start::at(1800., 0., 0.)
                };
                let mut explorer = Explorer::new(start);
                for step in &steps {
                    if let Err(e) = explorer.step(step) {
                        panic!("face {wall} m, texel {texel:?} at dpr {dpr}: {e}");
                    }
                }
                let camera = explorer.rig.camera();
                let inside = !explorer.frontend.outside(camera.translation);
                let left = explorer.frontend.hit(&camera);
                assert!(
                    !inside && left.is_some_and(|left| left < wall),
                    "face {wall} m, texel {texel:?} at dpr {dpr}: inside {inside}, {left:?} m left"
                );
            }
        }
    }
}

/// `moveCamera` takes the camera past a wall the frontend measured, a
/// zoom-out backs it out through the wall, and a zoom-in served the sample
/// measured beyond it (the camera moved only along the view ray since, so the
/// cache keeps it) may enter the wall again, as on main: stopping at a
/// surface the camera backed out through is for collision detection. It
/// enters no other surface. Shrunk from one of the review's random seeds
/// 273209420 and 1875510140 (on beb7f1d0's generator).
#[test]
fn a_zoom_in_after_backing_out_through_a_wall_enters_no_other_surface() {
    use CameraDirection::Forward;
    let start = Start {
        wall: Some(1384.),
        texel: (-0.45, 0.),
        ..Start::at(10., 0., 300.)
    };
    let steps = [
        Step::Pinch {
            dx: 12,
            scene: Scene::Facade,
        },
        Step::TranslateInGesture {
            scene: Scene::Ground,
            percent: 39,
            frames: 8,
        },
        Step::Pinch {
            dx: 13,
            scene: Scene::Ground,
        },
        Step::TwoFingerTurn(-5),
        Step::MoveThenZoom(SameFrameMove::Forward(1)),
        Step::TranslateInGesture {
            scene: Scene::Facade,
            percent: 167,
            frames: 30,
        },
        Step::TranslateInGesture {
            scene: Scene::Ground,
            percent: 79,
            frames: 8,
        },
        Step::TranslateInGesture {
            scene: Scene::Ground,
            percent: 62,
            frames: 14,
        },
        Step::Wheel {
            delta: -300.,
            scene: Scene::Ground,
        },
        Step::Translate {
            direction: Forward,
            percent: 116,
            frames: 1,
        },
        Step::Wheel {
            delta: 1000.,
            scene: Scene::Facade,
        },
        Step::OutAndIn {
            notches: 6,
            delta: 100.,
        },
    ];
    if let Err(e) = run_case(start, &steps) {
        panic!("{e}");
    }
}

/// The other shrunk case of the same contract, at a level view along a
/// face 520 m ahead.
#[test]
fn a_zoom_in_after_backing_out_at_a_level_view_enters_no_other_surface() {
    let start = Start {
        wall: Some(520.),
        texel: (-0.45, -0.45),
        ..Start::at(1800., 0., 0.)
    };
    let steps = [
        Step::Pinch {
            dx: 19,
            scene: Scene::Facade,
        },
        Step::Pinch {
            dx: 28,
            scene: Scene::Ground,
        },
        Step::MoveThenZoom(SameFrameMove::Forward(1)),
        Step::Pinch {
            dx: -9,
            scene: Scene::Ground,
        },
        Step::AutoRotate { frames: 21, gap: 7 },
        Step::RefreshLands,
        Step::TouchStart(Scene::Ground),
        Step::Pinch {
            dx: 1,
            scene: Scene::Ground,
        },
        Step::MouseDrag {
            dx: 0,
            dy: -10,
            frames: 8,
            scene: Scene::Nearer,
        },
        Step::OutAndIn {
            notches: 4,
            delta: 1000.,
        },
    ];
    if let Err(e) = run_case(start, &steps) {
        panic!("{e}");
    }
}
