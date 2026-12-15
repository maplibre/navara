use bevy_ecs::{component::Component, resource::Resource};
use navara_core::{
    Aabb, BoundingVolume, CRS, Plane, WGS84_64, WGS84_B_64, adjust_angle_for_lerp,
    ease_in_out_cubic, ease_in_out_quad, ease_in_out_quint, ease_linear, ease_out_cubic, lerp,
    vec3_to_xyz, xyz_to_vec3,
};
use navara_event_store::CameraFlightEnded;
use navara_math::{EPSILON10, EqualEpsilon, FloatType, Mat3, Quat, Transform, Vec3};

use crate::{
    CameraOrientation,
    helpers::{get_heading, get_pitch, get_roll},
};

#[derive(Component)]
pub struct CameraMarker;

// TODO: Support orthogonal camera.
/// Frustum for perspective camera.
#[derive(Component, Debug)]
pub struct CameraFrustum {
    pub near: FloatType,
    pub far: FloatType,
    /// Vertical field of view in radians (the horizontal extent is derived
    /// from it via `aspect_ratio`).
    pub fov: FloatType,
    pub aspect_ratio: FloatType,
    pub sse_denominator: FloatType,
    pub planes: [Plane; 6],
}

impl CameraFrustum {
    pub fn new(
        transform: &Transform,
        near: FloatType,
        far: FloatType,
        fov: FloatType,
        aspect_ratio: FloatType,
    ) -> Self {
        let mut this = Self {
            near,
            far,
            fov,
            sse_denominator: 0.,
            aspect_ratio,
            planes: [Default::default(); 6],
        };

        this.update_sse_denominator();
        this.update_planes(transform);

        this
    }

    /// Whether `fov_deg` (vertical field of view in **degrees**) can be used
    /// as a perspective fov: 1° up to (not including) 180°.
    ///
    /// 180° or more is not a perspective projection (`tan(fov / 2)` is
    /// infinite), and NaN would poison the planes and the SSE. NaN fails
    /// the range check, so it is rejected too.
    pub fn is_valid_fov_deg(fov_deg: FloatType) -> bool {
        (1.0..180.0).contains(&fov_deg)
    }

    pub fn update_sse_denominator(&mut self) {
        self.sse_denominator = 2. * (self.fov * 0.5).tan();
    }

    pub fn update_planes(&mut self, transform: &Transform) {
        let fov = self.fov;
        let half_v_side = self.far * (fov * 0.5).tan();
        let half_h_side = half_v_side * self.aspect_ratio;
        let front_far = self.far * transform.forward();

        let forward = transform.forward();
        let right = transform.right();
        let up = transform.up();

        let near_center = transform.translation + forward * self.near;
        let far_center = transform.translation + front_far;

        self.planes = [
            // Near
            Plane::from_point_normal(near_center, forward),
            // Far
            Plane::from_point_normal(far_center, -forward),
            // Right
            Plane::from_point_normal(
                transform.translation,
                (front_far - right * half_h_side).cross(up).normalize(),
            ),
            // Left
            Plane::from_point_normal(
                transform.translation,
                up.cross(front_far + right * half_h_side).normalize(),
            ),
            // Top
            Plane::from_point_normal(
                transform.translation,
                right.cross(front_far - up * half_v_side).normalize(),
            ),
            // Bottom
            Plane::from_point_normal(
                transform.translation,
                (front_far + up * half_v_side).cross(right).normalize(),
            ),
        ];
    }

    pub fn intersection_with_aabb(&self, aabb: &Aabb) -> bool {
        for plane in self.planes.iter() {
            if !aabb.is_on_or_forward_plane(plane) {
                return false;
            }
        }
        true
    }

    /// Conservative frustum vs bounding volume test. Returns true if the
    /// volume is on the forward side of every frustum plane (i.e. not
    /// definitively outside any plane). Dispatches to the underlying Aabb /
    /// Obb plane test.
    pub fn intersection_with_bounding_volume(&self, bv: &BoundingVolume) -> bool {
        self.planes.iter().all(|p| bv.is_on_or_forward_plane(p))
    }

    /// Returns true if the point is inside or on the boundary of all frustum planes.
    pub fn contains_point(&self, point: Vec3) -> bool {
        self.planes
            .iter()
            .all(|p| p.get_distance_to_point(point) >= 0.0)
    }

    /// Returns true if a sphere (center + radius) intersects the frustum.
    /// A sphere is considered visible if its center is within `radius` distance
    /// of the forward side of every frustum plane.
    pub fn contains_sphere(&self, center: Vec3, radius: FloatType) -> bool {
        self.planes
            .iter()
            .all(|p| p.get_distance_to_point(center) >= -radius)
    }

    /// Adjusts the near and far clipping planes based on camera distance from Earth.
    /// Uses linear division to create three zones between minimum and maximum zoom distance.
    ///
    /// - Zone 1 (Near ground): near = 1.0, far = 1e6
    /// - Zone 2 (Mid altitude): near = 100.0, far = 1e8
    /// - Zone 3 (Far/Space): near = 1000.0, far = 1e9
    pub fn adjust_near_far(&mut self, distance: FloatType) -> bool {
        let (new_near, new_far) = Self::auto_near_far(distance);

        let changed = (self.near - new_near).abs() > 0.01 || (self.far - new_far).abs() > 1.0;

        if changed {
            self.near = new_near;
            self.far = new_far;
        }

        changed
    }

    /// The near and far plane distances [`Self::adjust_near_far`] picks for a
    /// camera `distance` from the globe's center.
    pub fn auto_near_far(distance: FloatType) -> (FloatType, FloatType) {
        let base = WGS84_B_64;

        // Ref: https://en.wikipedia.org/wiki/K%C3%A1rm%C3%A1n_line
        let threshold1 = base + 50_000.0;
        let threshold2 = base + 100_000.0;

        if distance < threshold1 {
            (1.0, 1e6)
        } else if distance < threshold2 {
            (100.0, 1e8)
        } else {
            (1000.0, 1e9)
        }
    }
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub enum CameraStatusType {
    Change,
    LookAt,
    Rotate,

    MoveStart,
    Moving,
    MoveEnd,
}

#[derive(Component, Clone, Default)]
pub struct CameraStatus {
    pub(super) initialized: bool,
    pub status: Vec<CameraStatusType>,
}

#[derive(Component)]
pub struct CameraController {
    pub enabled: bool,
    pub enable_spin: bool,
    pub enable_zoom: bool,
    pub enable_tilt: bool,
    pub enable_look: bool,
    pub enable_translate: bool,
    pub auto_adjust_near_far: bool,
    /// Distance from the globe center below which zoom, translate and tilt stop,
    /// lowered by [`Self::surface_floor`].
    pub minimum_zoom_distance: FloatType,
    pub maximum_zoom_distance: FloatType,
    /// Height (meters above the ellipsoid, never positive) the rendered
    /// sea level is moved to by the terrain exaggeration, so the camera can
    /// follow terrain sunk below the ellipsoid. Kept in sync by the tile plugin.
    pub surface_floor: FloatType,
    pub spin_speed: FloatType,
    pub zoom_speed: FloatType,
    /// Whether the camera is kept from passing through the surface: wheel
    /// and pinch zoom stop at the near plane distance from the surface at the
    /// center of the view. Without it they pass it, down to
    /// [`Self::minimum_camera_radius`].
    pub enable_collision_detection: bool,
    pub spin_duration: f32,
    pub zoom_duration: f32,
    pub translate_duration: f32,
    pub enable_follow: bool,
    pub free_look: bool,
    pub follow_target_cur: Option<Vec3>,
    pub follow_target_pre: Option<Vec3>,
    pub follow_offset: Option<Vec3>,
    /// The surface point the frontend last measured at the center of the
    /// view, in world space, with its distance along the view ray when it
    /// arrived; `None` when it hit nothing. Zoom scales with it (see
    /// [`Self::zoom_distance`]).
    pub terrain_sample: Option<(Vec3, f64)>,
    /// The point a tilt turns about for the whole gesture (from the first
    /// button or finger down to the last one up), and the distance a drag
    /// scales with: the point measured when the gesture started and its
    /// distance from the camera then, moved along with each zoom step since;
    /// `None` until the gesture first needs them when it measured nothing.
    /// A drag's own moves keep the distance, so each frame of the same
    /// motion turns the camera by the same angle.
    pub gesture_anchor: Option<(Vec3, f64)>,
    /// A programmatic move (`setCamera`, a flight, `moveCamera`, follow
    /// mode) took the camera elsewhere since the gesture's anchor was
    /// taken: the next sample a gesture move brings takes it again (see
    /// [`Self::needs_gesture_sample`]).
    pub gesture_anchor_moved: bool,
    /// A drag (or a turn about another point) in the gesture took
    /// [`Self::gesture_anchor`] off the view ray since it was taken: the tilt
    /// that follows takes its pivot on the view ray again.
    pub gesture_anchor_left_view: bool,
    /// A flight, follow mode or a translation moves the camera on: a gesture
    /// move asks for no sample until it ends (see
    /// [`Self::needs_gesture_sample`]).
    pub camera_animating: bool,
    /// Whether a user's drag or tilt (a left or right drag, Ctrl with the
    /// left button, one finger, or two fingers that swipe or twist) moves
    /// the camera: from the end of the first frame its turn moves the camera
    /// until the end of the frame the camera comes to rest, the first
    /// without such input that has no inertia left (one that moves the
    /// camera and reports [`CameraStatusType::MoveEnd`], or, with a
    /// `spin_duration` no longer than a frame, the frame after the last
    /// input, which moves nothing), whether or not a button or finger is
    /// still down, so a drag paused past its inertia ends one motion and its
    /// next move starts another, a frame later at the earliest. A wheel zoom
    /// or a programmatic move ends it, and none starts in the frame of a
    /// programmatic move; a pinch keeps it, as two fingers
    /// alternate between pinch and twist frames. While it lasts, the drawn
    /// surface measured at the center of the view keeps the height it had
    /// when the motion started (`navara_tile::ViewSurface`).
    pub gesture_moving: bool,
    /// Without collision detection, a point the frontend measured that a
    /// zoom carried the camera past along its view ray: the surface behind
    /// the camera, which zoom scales with both ways while the camera stays on
    /// that view ray (see [`Self::passed_surface`]).
    pub surface_behind: Option<Vec3>,
    /// [`Self::terrain_sample`] arrived after the last programmatic move:
    /// only then may it become [`Self::surface_behind`].
    pub sample_since_move: bool,
    /// With collision detection, how far (meters, along the geodetic normal)
    /// the camera shown lies above the pose input, camera events, flights
    /// and follow mode asked for, so that it stays the near plane distance
    /// above the ground ([`CameraGround`]). It is provisional: removed before
    /// each frame's step and taken again after it, so a drag rides over a
    /// ridge and comes back down. An input that carries a terrain sample,
    /// `moveCamera` and switching collision detection off commit it, making
    /// the camera shown the pose asked for (see [`crate::CameraSet`]).
    pub lift: FloatType,
    /// The lifts commits made part of the pose asked for, in all (see
    /// [`Self::lifted`]).
    pub(crate) committed_lift: FloatType,
    /// An input carrying a terrain sample arrived since the last frame:
    /// [`crate::remove_lift`] commits the lift.
    pub(crate) commit_lift: bool,
    /// The camera shown, the pose asked for and the lift: as
    /// [`crate::apply_lift`] left them, for [`crate::remove_lift`] to take
    /// the lift off exactly, then as `remove_lift` found them, for
    /// `apply_lift` to leave a camera nothing moved as it was.
    pub(crate) lift_frame: Option<LiftFrame>,
}

/// The camera shown, the pose asked for and the lift between them.
#[derive(Clone, Copy, Debug)]
pub(crate) struct LiftFrame {
    /// The camera shown.
    pub(crate) shown: Transform,
    /// The pose asked for: the camera shown without its lift.
    pub(crate) asked: Transform,
    pub(crate) lift: FloatType,
}

/// The height (meters above the ellipsoid, exaggerated as drawn) of the
/// loaded terrain at the camera's longitude and latitude, measured each frame
/// in [`crate::CameraSet::Ground`] for collision detection. `None` where no
/// terrain tile with its own mesh covers that point (no terrain layer, or
/// none loaded there yet), above the highest ground the terrain can reach,
/// and with collision detection off.
#[derive(Component, Clone, Copy, Debug, Default, PartialEq)]
pub struct CameraGround {
    pub height: Option<FloatType>,
}

impl CameraController {
    /// Distance from the globe center the camera may not go below.
    pub fn minimum_camera_radius(&self) -> FloatType {
        self.minimum_zoom_distance + self.surface_floor
    }

    /// How far (meters) the collision lift has moved the camera up in all:
    /// [`Self::lift`] and the lifts commits made part of the pose asked for.
    /// A commit, which moves no camera, leaves it as it was, so it changes
    /// only as the lift moves the camera.
    pub fn lifted(&self) -> FloatType {
        self.committed_lift + self.lift
    }

    /// Whether a move from `from` to `to` (positions from the globe center)
    /// ends below [`Self::minimum_camera_radius`] without moving away from the
    /// center. The floor rises when the exaggeration is reduced, and a camera
    /// left below it must still be able to move out.
    pub fn sinks_below_floor(&self, from: Vec3, to: Vec3) -> bool {
        let radius = to.length();
        radius <= self.minimum_camera_radius() && radius < from.length()
    }

    /// [`Self::zoom_duration`], or the smallest positive duration when it is
    /// not positive, so such a zoom input moves the camera in its first frame.
    pub fn zoom_inertia_duration(&self) -> f32 {
        self.zoom_duration.max(f32::MIN_POSITIVE)
    }

    /// Takes the point the frontend measured at the center of the view
    /// (`None`: nothing there), from the camera's present pose or from one
    /// it has moved from along its view ray since, for the zoom.
    pub fn set_terrain_sample(&mut self, point: Option<Vec3>, camera: &Transform) {
        // The frontend measured the camera shown, which the input then moves
        // from: the lift becomes the camera's own pose at the start of the
        // next frame (`remove_lift`), outside follow mode.
        self.commit_lift = true;
        let camera = &self.pose_moved_from(camera);
        self.keep_passed_sample(camera);
        self.sample_since_move = true;
        self.terrain_sample = point.and_then(|point| {
            let along = (point - camera.translation).dot(camera.forward());
            (along > 0.).then_some((point, along))
        });
    }

    /// Starts a gesture with the point the frontend measured when its first
    /// button or finger came down (`None`: nothing there, or no sample): the
    /// point a tilt turns about, as it is, until the gesture ends. Also takes
    /// it again from the sample of a gesture move after a programmatic move
    /// (see [`Self::needs_gesture_sample`]).
    pub fn start_gesture(&mut self, point: Option<Vec3>, camera: &Transform) {
        let camera = self.pose_moved_from(camera);
        self.gesture_anchor = point.map(|point| (point, (point - camera.translation).length()));
        self.gesture_anchor_moved = false;
        self.gesture_anchor_left_view = false;
    }

    /// The pose the next frame's step moves from, for the camera `shown`:
    /// `shown` itself where the lift is committed or there is none, else (in
    /// follow mode, whose target and offset set the pose) the pose asked
    /// for, without the lift.
    pub(crate) fn pose_moved_from(&self, shown: &Transform) -> Transform {
        if self.lift == 0. || !self.enable_follow {
            return *shown;
        }
        match self.lift_frame {
            Some(last) if last.shown == *shown => last.asked,
            _ => Transform {
                translation: crate::collision::lift_along_normal(shown.translation, -self.lift),
                ..*shown
            },
        }
    }

    /// Whether the held gesture takes its point again from the sample its
    /// next move brings: a programmatic move took the camera elsewhere
    /// since the point was taken, and no flight, follow mode or translation
    /// moves it on (a sample would stand for a pose already left; the first
    /// gesture move after it ends asks once). The user's own drags, tilts
    /// and zooms never ask for it, so a tilt keeps turning about one point.
    pub fn needs_gesture_sample(&self) -> bool {
        self.gesture_anchor_moved && !self.camera_animating
    }

    /// The engine moved the camera by a programmatic move.
    pub(crate) fn engine_moved_camera(&mut self) {
        self.gesture_anchor_moved = true;
        self.surface_behind = None;
        self.sample_since_move = false;
        self.gesture_moving = false;
    }

    /// Follows [`Self::gesture_moving`] at the end of a frame's step, with
    /// `turned` whether a drag or tilt input turned the camera in the frame,
    /// `moving` whether any inertia is left and `interrupted` whether a
    /// wheel zoom or a programmatic move moved the camera in it.
    pub(crate) fn follow_gesture_motion(
        &mut self,
        inertia: &CameraInertia,
        turned: bool,
        moving: bool,
        interrupted: bool,
    ) {
        // Only a drag or a tilt sets the spin; a zoom or a translation clears
        // it. An inertia shorter than a frame has run out by now.
        let turning = inertia.spin != Vec3::ZERO && inertia.spin_time < self.spin_duration;
        if interrupted {
            self.gesture_moving = false;
        } else if turned || (moving && turning) {
            self.gesture_moving = true;
        } else if !moving {
            self.gesture_moving = false;
        }
    }

    /// Without collision detection, takes the sample's point as the surface
    /// behind the camera once a zoom carried the camera past it along the
    /// view ray, unless a programmatic move came since the sample.
    pub(crate) fn keep_passed_sample(&mut self, camera: &Transform) {
        if self.enable_collision_detection || !self.sample_since_move {
            return;
        }
        if let Some((point, _)) = self.terrain_sample
            && along_view_line_turned(point, camera).is_some_and(|along| along <= 0.)
        {
            self.surface_behind = Some(point);
            self.terrain_sample = None;
        }
    }

    /// The distance along the view ray to [`Self::surface_behind`], negative
    /// behind the camera, while it lies near the view ray's line (see
    /// [`along_view_line_turned`]); once a turn of the view or a sideways
    /// move took it further off, it is dropped.
    pub(crate) fn passed_surface(&mut self, camera: &Transform) -> Option<f64> {
        let along = self
            .surface_behind
            .and_then(|point| along_view_line_turned(point, camera));
        if along.is_none() {
            self.surface_behind = None;
        }
        along
    }

    /// Without collision detection, the distance a zoom scales with below the
    /// surface it passed: back to that surface, at least
    /// [`PASS_THROUGH_MIN_DISTANCE`]; `None` when no such surface lies
    /// behind the camera on its view ray.
    pub(crate) fn passed_surface_behind(&mut self, camera: &Transform) -> Option<f64> {
        if self.enable_collision_detection {
            return None;
        }
        self.keep_passed_sample(camera);
        self.passed_surface(camera)
            .filter(|along| *along <= 0.)
            .map(|along| (-along).max(PASS_THROUGH_MIN_DISTANCE))
    }

    /// The distance from `camera` to the point it looks at, which sizes
    /// what is drawn at the ground resolution of the view (the heatmap's
    /// kernels): to the measured point while it lies near the view ray
    /// ([`SampleDistance::Near`]); once a drag took it off the ray, the
    /// distance it had when it arrived ([`SampleDistance::Moved`]), unless a
    /// programmatic move came since; else to where the view ray meets the
    /// ellipsoid. A tilt turns about the measured point and a pan keeps the
    /// distance it arrived with, so neither changes it.
    ///
    /// `None` when the view ray meets neither.
    pub fn view_target_distance(&self, camera: &Transform) -> Option<f64> {
        match self.zoom_distance(camera) {
            Some(SampleDistance::Near(along)) => return Some(along),
            Some(SampleDistance::Moved(arrived)) if self.sample_since_move => {
                return Some(arrived);
            }
            _ => {}
        }
        let (_, distance) = crate::calc_camera_target_and_distance(camera, WGS84_64)?;
        distance.is_finite().then_some(distance)
    }

    /// The distance to the measured surface a zoom from `camera` scales
    /// with: to the sample's point while it lies near the view ray; once a
    /// move since the sample took it off or past the camera, the distance it
    /// had when it arrived, as [`SampleDistance::Moved`].
    pub fn zoom_distance(&self, camera: &Transform) -> Option<SampleDistance> {
        let (point, arrived) = self.terrain_sample?;
        Some(match near_view_ray(point, camera) {
            Some(along) => SampleDistance::Near(along),
            None => SampleDistance::Moved(arrived),
        })
    }
}

/// The distance to a measured surface, see [`CameraController::zoom_distance`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SampleDistance {
    /// Along the view ray to the measured point.
    Near(f64),
    /// The measured point is off the view ray or behind the camera; the
    /// distance it had when it arrived.
    Moved(f64),
}

/// Distance along the view ray of `camera` to `point` while the point lies
/// ahead and near enough to the ray to stand for the surface at its center.
/// A turn of the view ray by an angle d changes the distance to a surface it
/// meets at the angle a by about d / tan(a) of it, so the point may be off by
/// [`NEAR_VIEW_RAY`] times tan(a) (or by that much at most, from a steeper
/// angle), with the ellipsoid's surface at the point standing for the
/// surface's.
fn near_view_ray(point: Vec3, camera: &Transform) -> Option<f64> {
    near_view_line(point, camera).filter(|along| *along > 0.)
}

/// The distance along the view ray to `point` (negative behind the
/// camera) while `point` lies off the ray's line by at most
/// [`PASSED_SURFACE_TURN`] times (d + max(d, [`PASS_THROUGH_MIN_DISTANCE`]))
/// for its distance d along it: 10% of d from 10 m on, 0.5 m plus 5% of d
/// nearer (0.65 m at 3 m). A tilt or twist that measured nothing turns the
/// view about a point max(d, 10 m) ahead, so one of up to
/// [`PASSED_SURFACE_TURN`] rad keeps a surface the camera passed, as do the
/// twist frames of a pinch; a drag
/// keeps it only while it moves the camera sideways by less than that
/// offset, and any programmatic move drops it
/// ([`CameraController::engine_moved_camera`]).
fn along_view_line_turned(point: Vec3, camera: &Transform) -> Option<f64> {
    let to_point = point - camera.translation;
    let forward = camera.forward();
    let along = to_point.dot(forward);
    let off = (to_point - forward * along).length();
    let pivot = along.abs().max(PASS_THROUGH_MIN_DISTANCE);
    (off <= PASSED_SURFACE_TURN * (along.abs() + pivot)).then_some(along)
}

/// Without collision detection, the least distance a zoom input scales
/// with, so that near a surface the camera moves on in steps of a fixed size
/// and passes it instead of halving its distance.
pub(crate) const PASS_THROUGH_MIN_DISTANCE: f64 = 10.;

/// The largest tilt or twist, in radians (about 3 degrees), that keeps
/// [`CameraController::surface_behind`] (see [`along_view_line_turned`]):
/// three frames of a tilt of 0.002 of the canvas, with their inertia, turn
/// the view by about 2 degrees.
const PASSED_SURFACE_TURN: f64 = 0.05;

/// [`near_view_ray`] ahead of the camera or behind it: the distance along
/// the view ray, negative behind.
fn near_view_line(point: Vec3, camera: &Transform) -> Option<f64> {
    let to_point = point - camera.translation;
    let forward = camera.forward();
    let along = to_point.dot(forward);
    let off = (to_point - forward * along).length();
    let normal = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_vec3(vec3_to_xyz(point)))
        .normalize_or_zero();
    let sin = forward.dot(normal).abs().min(1.);
    let tan = sin / (1. - sin * sin).sqrt().max(sin);
    (off <= (NEAR_VIEW_RAY * tan * along.abs().max(1.)).max(ON_VIEW_RAY)).then_some(along)
}

/// How far off the view ray a point the frontend placed on it may lie and
/// still count, whatever the angle the ray meets the surface at: a
/// millimeter, ten times the sideways move the frontend keeps serving a
/// point through (`cameraLeftViewRay`), so that the engine counts every
/// point the frontend serves unless the camera moved between the sample and
/// the frame it applies in.
const ON_VIEW_RAY: FloatType = 1e-3;

/// The largest share of its distance a measured point may lie off the view
/// ray (from a surface met at 45 degrees or steeper; about 1.1 degrees) and
/// still stand for the surface at the center of the view: a move along the
/// ray keeps it there, and a frame's programmatic rotation
/// (`rotateAround(0.002)`) between a sample and the zoom it comes with moves
/// it less, unless the surface is near or met at a grazing angle.
const NEAR_VIEW_RAY: FloatType = 0.02;

impl Default for CameraController {
    fn default() -> Self {
        Self {
            enabled: true,
            enable_spin: true,
            enable_zoom: true,
            enable_tilt: true,
            enable_look: true,
            enable_translate: true,
            auto_adjust_near_far: true,
            minimum_zoom_distance: WGS84_B_64,
            maximum_zoom_distance: WGS84_B_64 * 10.0,
            surface_floor: 0.,
            spin_speed: 2.0,
            zoom_speed: 0.6,
            enable_collision_detection: true,
            spin_duration: 500.,
            zoom_duration: 100.,
            translate_duration: 500.,
            enable_follow: false,
            free_look: false,
            follow_target_cur: None,
            follow_target_pre: None,
            follow_offset: None,
            terrain_sample: None,
            gesture_anchor: None,
            gesture_anchor_moved: false,
            gesture_anchor_left_view: false,
            camera_animating: false,
            gesture_moving: false,
            surface_behind: None,
            sample_since_move: false,
            lift: 0.,
            committed_lift: 0.,
            commit_lift: false,
            lift_frame: None,
        }
    }
}

#[derive(Component)]
pub struct CameraInertia {
    pub spin: Vec3,
    pub spin_time: f32,
    pub translate: Vec3,
    pub translate_time: f32,
    /// Distance the current zoom input moves the camera back along its view
    /// ray over the inertia (negative: forward).
    pub zoom: FloatType,
    pub zoom_time: f32,
    /// Eased progress of [`Self::zoom`] already applied, from 0 to 1.
    pub zoom_progress: FloatType,
    pub pan: Vec3,
}

impl Default for CameraInertia {
    fn default() -> Self {
        Self {
            spin: Vec3::ZERO,
            spin_time: 500.,
            translate: Vec3::ZERO,
            translate_time: 500.,
            zoom: 0.,
            zoom_time: 100.,
            zoom_progress: 1.,
            pan: Vec3::ZERO,
        }
    }
}

impl CameraInertia {
    pub fn spin(&mut self, v: Vec3) {
        self.spin = v;
        self.spin_time = 0.;
        self.zoom = 0.;
        self.translate = Vec3::ZERO;
    }

    pub fn zoom(&mut self, v: f64) {
        self.zoom = v;
        self.zoom_time = 0.;
        self.zoom_progress = 0.;
        self.spin = Vec3::ZERO;
        self.translate = Vec3::ZERO;
    }

    pub fn translate(&mut self, v: Vec3) {
        self.translate = v;
        self.translate_time = 0.;
        self.spin = Vec3::ZERO;
        self.zoom = 0.;
    }

    pub fn stop_all(&mut self, controller: &CameraController) {
        self.spin = Vec3::ZERO;
        self.zoom = 0.;
        self.translate = Vec3::ZERO;

        self.spin_time = controller.spin_duration;
        self.translate_time = controller.translate_duration;
        self.zoom_time = controller.zoom_inertia_duration();
    }
}

#[derive(Component, Clone)]
pub struct Orbit {
    pub horizon_quat: Quat,
    pub vertical_quat: Quat,
    pub default_world_quat: Option<Quat>,
    pub world_quat: Quat,
    pub tilt_quat: Quat,
    pub pivot: Vec3,
    pub horizontal_rotation_axis: Vec3,
    pub vertical_rotation_axis: Vec3,
    pub local_up: Vec3,
    pub local_forward: Vec3,
    pub local_position: Vec3,
    // Fixed rotation axis and pivot for consistent rotation
    pub fixed_rotation_axis: Option<Vec3>,
    pub fixed_rotation_pivot: Option<Vec3>,
    pub is_tilting: bool,
}

impl Default for Orbit {
    fn default() -> Self {
        let controller = CameraController::default();
        let r = controller.minimum_zoom_distance * 3.;

        Self {
            horizon_quat: Quat::IDENTITY,
            vertical_quat: Quat::IDENTITY,
            world_quat: Quat::from_mat3(&Mat3::from_cols(Vec3::NEG_X, Vec3::NEG_Y, Vec3::Z)),
            tilt_quat: Quat::IDENTITY,
            default_world_quat: None,
            local_up: Vec3::Z,
            local_position: Vec3::NEG_Y * r,
            local_forward: Vec3::Y,
            vertical_rotation_axis: Vec3::NEG_X,
            horizontal_rotation_axis: Vec3::Z,
            pivot: Vec3::ZERO,
            fixed_rotation_axis: None,
            fixed_rotation_pivot: None,
            is_tilting: false,
        }
    }
}

impl Orbit {
    pub fn get_default_world_quat(&mut self) -> Quat {
        match self.default_world_quat.take() {
            Some(d) => d,
            None => self.world_quat,
        }
    }

    /// Where [`crate::system::commit`] puts the camera.
    pub fn world_position(&self) -> Vec3 {
        let quat = self.horizon_quat * self.vertical_quat;
        self.pivot + self.world_quat * (quat * self.local_position)
    }

    pub fn set_quat(&mut self, transform: &Transform, world: Quat, center: Vec3, tilt: bool) {
        self.horizon_quat = Quat::IDENTITY;
        self.vertical_quat = Quat::IDENTITY;
        self.world_quat = world;
        self.is_tilting = tilt;

        if tilt {
            self.tilt_quat = world;
        }

        self.pivot = center;

        let position = transform.transform_point(Vec3::ZERO);

        let inverse = self.world_quat.inverse();

        let direction = position - center;

        self.local_forward = if tilt {
            inverse * -direction.normalize_or_zero()
        } else {
            inverse * transform.forward()
        };

        self.local_position = inverse * direction;

        if tilt {
            // Preserve the current up direction (which contains roll) instead of forcing to Z
            self.local_up = inverse * transform.up();
            self.horizontal_rotation_axis = Vec3::Z;

            if self.local_up.dot(self.local_forward).abs() >= 0.99999 {
                // When looking nearly straight up/down, fall back to Z
                self.local_up = Vec3::Z;
                self.vertical_rotation_axis = self.local_forward.cross(self.local_up);
            } else {
                self.vertical_rotation_axis = inverse * transform.right();
            };

            return;
        } else {
            self.vertical_rotation_axis = inverse * transform.right();
        }

        if self.tilt_quat == Quat::IDENTITY {
            return;
        }

        // Get the up direction from the tilt quaternion
        let tilt_up = self.tilt_quat * Vec3::Z;
        // Get the vertical rotation axis in world space
        let world_vertical_axis = self.world_quat * self.vertical_rotation_axis;

        // Make the rotation direction opposite, since `tilt_up` is opposite when you move the camera a lot.
        let tilt_horizontal_rotation_axis = if tilt_up.dot(-position.normalize()) > 0.0 {
            world_vertical_axis.cross(tilt_up).normalize_or_zero()
        } else {
            tilt_up.cross(world_vertical_axis).normalize_or_zero()
        };

        self.horizontal_rotation_axis = inverse * tilt_horizontal_rotation_axis;
        self.local_up = self
            .vertical_rotation_axis
            .cross(self.local_forward)
            .normalize();
    }
}

#[derive(Default, Debug)]
pub struct FlightOptions {
    pub lon: FloatType,
    pub lat: FloatType,
    pub height: FloatType,
    pub heading: FloatType,
    pub pitch: FloatType,
    pub roll: FloatType,
}

/// Easing applied to the flight's normalized time.
/// The `u8` mapping is part of the WASM API contract and must stay in sync
/// with `FLY_TO_EASING_CODE` on the TypeScript side.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FlyToEasing {
    Linear,
    QuadInOut,
    CubicInOut,
    CubicOut,
    #[default]
    QuinticInOut,
}

impl FlyToEasing {
    pub fn apply(&self, t: FloatType) -> FloatType {
        match self {
            FlyToEasing::Linear => ease_linear(t),
            FlyToEasing::QuadInOut => ease_in_out_quad(t),
            FlyToEasing::CubicInOut => ease_in_out_cubic(t),
            FlyToEasing::CubicOut => ease_out_cubic(t),
            FlyToEasing::QuinticInOut => ease_in_out_quint(t),
        }
    }
}

impl TryFrom<u8> for FlyToEasing {
    type Error = ();

    fn try_from(v: u8) -> Result<Self, Self::Error> {
        Ok(match v {
            0 => FlyToEasing::Linear,
            1 => FlyToEasing::QuadInOut,
            2 => FlyToEasing::CubicInOut,
            3 => FlyToEasing::CubicOut,
            4 => FlyToEasing::QuinticInOut,
            _ => return Err(()),
        })
    }
}

/// Allocates ids for `flyTo` flights. The id is returned to the caller
/// synchronously and echoed back through `CameraFlightEnded`, letting the
/// caller match a flight's terminal record to its pending promise.
#[derive(Resource, Debug)]
pub struct FlightIdAllocator {
    next: u32,
}

impl Default for FlightIdAllocator {
    fn default() -> Self {
        Self { next: 1 }
    }
}

impl FlightIdAllocator {
    pub fn allocate(&mut self) -> u32 {
        let id = self.next;
        self.next = self.next.wrapping_add(1);
        id
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartFlyResult {
    /// The flight animation started.
    Started,
    /// The camera is already at the target pose; nothing to animate.
    NoOp,
    /// `duration <= 0`: the caller must apply the end pose immediately.
    Instant,
}

#[derive(Component, Default)]
pub struct CameraFlight {
    pub start_options: FlightOptions,
    pub end_options: FlightOptions,

    pub time: FloatType,
    pub duration: FloatType,
    pub max_height: FloatType,
    pub easing: FlyToEasing,
    height_function: Option<Box<dyn Fn(FloatType) -> FloatType + Send + Sync + 'static>>,

    /// Id of the in-progress flight, `None` when idle.
    current_id: Option<u32>,
    /// The fit a `fitBounds` flight lands on, re-solved when the canvas
    /// resizes before the flight ends. Applies only while its id is the
    /// current flight's.
    pub(crate) fit: Option<crate::fit_bounds::ActiveFit>,
    /// Terminal records drained into the `EventStore` once per frame.
    pub ended: Vec<CameraFlightEnded>,
}

impl CameraFlight {
    #[allow(clippy::too_many_arguments)]
    pub fn fly_to(
        &mut self,
        id: u32,
        transform: &Transform,
        frustum: &CameraFrustum,
        controller: &CameraController,
        pos: &Vec3,
        orient: &CameraOrientation,
        duration: &Option<FloatType>,
        max_height: &Option<FloatType>,
        easing: Option<FlyToEasing>,
    ) -> StartFlyResult {
        let lle = CRS::Geocentric.to_lle(WGS84_64, transform.translation, 0.0);
        let start = lle.deg();

        self.set_start_options(
            start.lng.val(),
            start.lat.val(),
            start.height.val(),
            get_heading(transform),
            get_pitch(transform),
            get_roll(transform),
        );

        self.set_end_options(
            pos.x,
            pos.y,
            pos.z,
            orient.get_heading(),
            orient.get_pitch(),
            orient.get_roll(),
        );

        self.start_fly(
            id, duration, max_height, easing, frustum, transform, controller,
        )
    }

    fn set_start_options(
        &mut self,
        lon: FloatType,
        lat: FloatType,
        height: FloatType,
        heading: FloatType,
        pitch: FloatType,
        roll: FloatType,
    ) {
        self.start_options.lon = lon;
        self.start_options.lat = lat;
        self.start_options.height = height;
        self.start_options.heading = heading;
        self.start_options.pitch = pitch;
        self.start_options.roll = roll;
    }

    fn set_end_options(
        &mut self,
        lon: FloatType,
        lat: FloatType,
        height: FloatType,
        heading: FloatType,
        pitch: FloatType,
        roll: FloatType,
    ) {
        self.end_options.lon = lon;
        self.end_options.lat = lat;
        self.end_options.height = height;
        self.end_options.heading = heading;
        self.end_options.pitch = pitch;
        self.end_options.roll = roll;
    }

    /// Smallest absolute angular difference between two angles in degrees.
    fn angle_diff_deg(a: FloatType, b: FloatType) -> FloatType {
        let d = (a - b).rem_euclid(360.0);
        d.min(360.0 - d)
    }

    fn options_changed(&self) -> bool {
        // Angles are degrees; compare their wrapped difference (a heading pair
        // differing by a multiple of 360 is the same pose).
        if Self::angle_diff_deg(self.start_options.heading, self.end_options.heading) > EPSILON10 {
            return true;
        }

        if Self::angle_diff_deg(self.start_options.pitch, self.end_options.pitch) > EPSILON10 {
            return true;
        }

        if Self::angle_diff_deg(self.start_options.roll, self.end_options.roll) > EPSILON10 {
            return true;
        }

        if Self::angle_diff_deg(self.start_options.lon, self.end_options.lon) > EPSILON10 {
            return true;
        }

        if !self
            .start_options
            .lat
            .equal_diff_epsilon(self.end_options.lat, EPSILON10)
        {
            return true;
        }

        if !self
            .start_options
            .height
            .equal_diff_epsilon(self.end_options.height, EPSILON10)
        {
            return true;
        }

        false
    }

    // Default duration derived from the flight distance:
    // `min(ceil(distance / 1_000_000) + 2, 3)` seconds, converted to ms.
    // ref: https://github.com/CesiumGS/cesium/blob/main/packages/engine/Source/Scene/Camera.js
    fn default_duration_ms(&self, transform: &Transform) -> FloatType {
        let end_ecef = CRS::Geographic.to_vec3(
            WGS84_64,
            Vec3::new(
                self.end_options.lon,
                self.end_options.lat,
                self.end_options.height,
            ),
            0.0,
        );
        let distance = (end_ecef - transform.translation).length();
        ((distance / 1_000_000.0).ceil() + 2.0).min(3.0) * 1000.0
    }

    #[allow(clippy::too_many_arguments)]
    fn start_fly(
        &mut self,
        id: u32,
        duration: &Option<FloatType>,
        max_height: &Option<FloatType>,
        easing: Option<FlyToEasing>,
        frustum: &CameraFrustum,
        transform: &Transform,
        controller: &CameraController,
    ) -> StartFlyResult {
        // A new flyTo always supersedes the in-progress flight, even when the
        // new target turns out to be a no-op.
        if let Some(old_id) = self.current_id.take() {
            self.ended.push(CameraFlightEnded {
                id: old_id,
                completed: false,
            });
            self.height_function = None;
            self.time = 0.;
            self.duration = 0.;
        }

        if !self.options_changed() {
            // Already at the target pose: report immediate completion.
            self.ended.push(CameraFlightEnded {
                id,
                completed: true,
            });
            return StartFlyResult::NoOp;
        }

        let duration = duration.unwrap_or_else(|| self.default_duration_ms(transform));
        if duration <= 0.0 {
            // A zero-duration flight applies the end pose immediately.
            self.time = 0.;
            self.duration = 0.;
            self.ended.push(CameraFlightEnded {
                id,
                completed: true,
            });
            return StartFlyResult::Instant;
        }

        // Heading and roll take the short way around; pitch is intentionally
        // lerped as-is.
        self.start_options.heading =
            adjust_angle_for_lerp(self.start_options.heading, self.end_options.heading);
        self.start_options.roll =
            adjust_angle_for_lerp(self.start_options.roll, self.end_options.roll);

        // Fly the short way across the antimeridian.
        let lon_diff = self.start_options.lon - self.end_options.lon;
        if lon_diff < -180.0 {
            self.start_options.lon += 360.0;
        } else if lon_diff > 180.0 {
            self.end_options.lon += 360.0;
        }

        self.time = 0.;
        self.duration = duration;
        // Default easing: quintic in/out, but cubic-out when descending
        // from high altitude.
        self.easing = easing.unwrap_or(
            if self.start_options.height > self.end_options.height
                && self.start_options.height > 11500.0
            {
                FlyToEasing::CubicOut
            } else {
                FlyToEasing::QuinticInOut
            },
        );
        if let Some(h) = max_height {
            self.max_height = *h;
        } else {
            self.max_height = self.get_altitude(transform, frustum, controller);
        }

        self.height_function = Some(Self::create_height_function(
            self.start_options.height,
            self.end_options.height,
            self.max_height,
        ));
        self.current_id = Some(id);

        StartFlyResult::Started
    }

    pub fn is_flying(&self) -> bool {
        self.time < self.duration
    }

    /// Id of the in-progress flight, `None` when idle.
    pub fn current_id(&self) -> Option<u32> {
        self.current_id
    }

    /// Moves the end position (`[lng, lat, height]`, degrees and meters) of
    /// the flight in progress, keeping its timing, easing and arc height.
    pub(crate) fn retarget(&mut self, position: Vec3) {
        if !self.is_flying() {
            return;
        }
        // Keep the short way across the antimeridian chosen at the start.
        let mut lon = position.x;
        while lon - self.start_options.lon > 180.0 {
            lon -= 360.0;
        }
        while lon - self.start_options.lon < -180.0 {
            lon += 360.0;
        }
        self.end_options.lon = lon;
        self.end_options.lat = position.y;
        self.end_options.height = position.z;
        self.height_function = Some(Self::create_height_function(
            self.start_options.height,
            self.end_options.height,
            self.max_height,
        ));
    }

    /// True while a flight owns the camera (i.e. its terminal record has not
    /// been emitted yet).
    pub fn is_active(&self) -> bool {
        self.current_id.is_some()
    }

    /// Cancels the in-progress flight, if any. Its pending promise on the JS
    /// side resolves as not completed.
    pub fn cancel(&mut self) {
        if let Some(id) = self.current_id.take() {
            self.ended.push(CameraFlightEnded {
                id,
                completed: false,
            });
        }
        self.time = 0.;
        self.duration = 0.;
        self.height_function = None;
    }

    pub fn update(&mut self, delta_time: FloatType) -> Option<(Vec3, CameraOrientation)> {
        if self.is_flying() {
            self.time += delta_time;
            if self.time > self.duration {
                self.time = self.duration;
            }

            if let Some(f) = &self.height_function {
                let t = self.easing.apply(self.time / self.duration);
                let height = f(t);

                let lon = lerp(self.start_options.lon, self.end_options.lon, t);
                let lat = lerp(self.start_options.lat, self.end_options.lat, t);
                let heading = lerp(self.start_options.heading, self.end_options.heading, t);
                let pitch = lerp(self.start_options.pitch, self.end_options.pitch, t);
                let roll = lerp(self.start_options.roll, self.end_options.roll, t);

                let position = Vec3::new(lon, lat, height);
                let orientation = CameraOrientation {
                    pitch: Some(pitch),
                    heading: Some(heading),
                    roll: Some(roll),
                };

                // The final sample lands exactly on t = 1; emit the terminal
                // record in the same frame.
                if !self.is_flying()
                    && let Some(id) = self.current_id.take()
                {
                    self.ended.push(CameraFlightEnded {
                        id,
                        completed: true,
                    });
                }

                return Some((position, orientation));
            }
        }

        None
    }

    // ref: https://github.com/CesiumGS/cesium/blob/fb314464d211abf51649b17151137db7a403502a/packages/engine/Source/Scene/CameraFlightPath.js#L22
    fn get_altitude(
        &self,
        transform: &Transform,
        frustum: &CameraFrustum,
        controller: &CameraController,
    ) -> FloatType {
        let cam_start = transform.translation;
        let cam_end = CRS::Geographic.to_vec3(
            WGS84_64,
            Vec3::new(
                self.end_options.lon,
                self.end_options.lat,
                self.end_options.height,
            ),
            0.0,
        );
        let diff = cam_end - cam_start;

        let up = transform.up();
        let right = transform.right();

        let dx = (up * diff.dot(up)).length();
        let dy = (right * diff.dot(right)).length();

        // The frustum extents are derived from the vertical fov.
        let tan_theta = (0.5 * frustum.fov).tan();
        let near = frustum.near;
        let top = near * tan_theta;
        let right = frustum.aspect_ratio * top;

        // Scale the fit-both-points estimate by 0.2, cap it at 1e9 m, and
        // clamp to the controller's zoom limit.
        ((dx * near / right).max(dy * near / top) * 0.2)
            .min(1_000_000_000.0)
            .min(controller.maximum_zoom_distance)
    }

    // ref: https://github.com/CesiumGS/cesium/blob/fb314464d211abf51649b17151137db7a403502a/packages/engine/Source/Scene/CameraFlightPath.js#L75
    fn create_height_function(
        start_height: FloatType,
        end_height: FloatType,
        option_altitude: FloatType,
    ) -> Box<dyn Fn(FloatType) -> FloatType + Send + Sync + 'static> {
        let altitude = option_altitude;
        let max_height = start_height.max(end_height);

        if max_height < altitude {
            let power = 4.0;
            let factor = 1000.0;

            let s = -((altitude - start_height) * factor).powf(1.0 / power);
            let e = ((altitude - end_height) * factor).powf(1.0 / power);

            Box::new(move |t: FloatType| {
                let x = t * (e - s) + s;
                -x.powf(power) / factor + altitude
            })
        } else {
            Box::new(move |t: FloatType| start_height * (1.0 - t) + end_height * t)
        }
    }
}

#[cfg(test)]
mod test {
    use approx::assert_abs_diff_eq;
    use navara_core::{Aabb, Angle, BoundingVolume, CRS, Obb, Plane, WGS84_64};
    use navara_math::{EPSILON5, Transform, Vec3};

    use super::{CameraController, CameraFlight, CameraFrustum, FlyToEasing, StartFlyResult};

    #[test]
    fn is_frustum_plane_correct() {
        let camera = Transform::from_xyz(0., 0., -10.);
        let camera = camera.looking_at(Vec3::new(0., 0., 0.), Vec3::Y);

        let frustum = CameraFrustum::new(&camera, 0.1, 1000., Angle::new(50.).rad().val(), 1.);
        debug_assert_eq!(
            frustum.planes[0],
            Plane::from_point_normal(Vec3::new(0., 0., -9.9), Vec3::new(0., 0., 1.))
        );
        debug_assert_eq!(
            frustum.planes[1],
            Plane::from_point_normal(Vec3::new(0., 0., 990.), Vec3::new(0., 0., -1.))
        );
        assert_abs_diff_eq!(
            frustum.planes[2].distance,
            Plane::from_point_normal(
                Vec3::new(0., 0., -10.),
                Vec3::new(-0.9063078, 0.0, 0.42261827)
            )
            .distance,
            epsilon = EPSILON5
        );
        assert_abs_diff_eq!(
            frustum.planes[3].distance,
            Plane::from_point_normal(
                Vec3::new(0., 0., -10.),
                Vec3::new(-0.9063078, 0.0, 0.42261827)
            )
            .distance,
            epsilon = EPSILON5
        );
        assert_abs_diff_eq!(
            frustum.planes[4].distance,
            Plane::from_point_normal(
                Vec3::new(0., 0., -10.),
                Vec3::new(-0.9063078, 0.0, 0.42261827)
            )
            .distance,
            epsilon = EPSILON5
        );
        assert_abs_diff_eq!(
            frustum.planes[5].distance,
            Plane::from_point_normal(
                Vec3::new(0., 0., -10.),
                Vec3::new(-0.9063078, 0.0, 0.42261827)
            )
            .distance,
            epsilon = EPSILON5
        );
    }

    #[test]
    fn is_valid_fov_deg_accepts_only_perspective_range() {
        assert!(CameraFrustum::is_valid_fov_deg(1.));
        assert!(CameraFrustum::is_valid_fov_deg(60.));
        assert!(CameraFrustum::is_valid_fov_deg(179.9));

        assert!(!CameraFrustum::is_valid_fov_deg(0.));
        assert!(!CameraFrustum::is_valid_fov_deg(0.5));
        assert!(!CameraFrustum::is_valid_fov_deg(180.));
        assert!(!CameraFrustum::is_valid_fov_deg(-60.));
        assert!(!CameraFrustum::is_valid_fov_deg(f64::NAN as _));
        assert!(!CameraFrustum::is_valid_fov_deg(f64::INFINITY as _));
    }

    #[test]
    fn frustum_should_intersect_with_aabb() {
        let camera = Transform::from_xyz(0., 0., -10.);
        let camera = camera.looking_at(Vec3::new(0., 0., 0.), Vec3::Y);

        let frustum = CameraFrustum::new(&camera, 0.1, 1000., Angle::new(50.).rad().val(), 1.);

        let aabb = Aabb::from_vec3(&[Vec3::new(-10., -1., 10.), Vec3::new(10., 1., 30.)]);
        debug_assert!(frustum.intersection_with_aabb(&aabb));

        let aabb = Aabb::from_vec3(&[Vec3::new(10., 10., 100.), Vec3::new(20., 20., 100.)]);
        debug_assert!(frustum.intersection_with_aabb(&aabb));

        let aabb = Aabb::from_vec3(&[
            Vec3::new(-1000., -1000., -1000.),
            Vec3::new(1000., 1000., -9.8),
        ]);
        debug_assert!(frustum.intersection_with_aabb(&aabb));

        // Out of top
        let aabb = Aabb::from_vec3(&[Vec3::new(100., 100., 10.), Vec3::new(120., 120., 10.)]);
        debug_assert!(!frustum.intersection_with_aabb(&aabb));

        // Out of bottom
        let aabb = Aabb::from_vec3(&[Vec3::new(-100., -100., 10.), Vec3::new(-120., -120., 10.)]);
        debug_assert!(!frustum.intersection_with_aabb(&aabb));
    }

    #[test]
    fn contains_point_inside_frustum() {
        let camera = Transform::from_xyz(0., 0., -10.);
        let camera = camera.looking_at(Vec3::new(0., 0., 0.), Vec3::Y);
        let frustum = CameraFrustum::new(&camera, 0.1, 1000., Angle::new(50.).rad().val(), 1.);

        // Point in front of camera, within frustum
        assert!(frustum.contains_point(Vec3::new(0., 0., 10.)));
        // Point behind camera
        assert!(!frustum.contains_point(Vec3::new(0., 0., -20.)));
        // Point far to the side
        assert!(!frustum.contains_point(Vec3::new(100., 100., 10.)));
    }

    /// The new `intersection_with_bounding_volume` must match the
    /// AABB-specific path for Aabb-wrapped volumes, and must additionally
    /// reject OBBs that lie outside the frustum even when their axis-aligned
    /// hull would have looked like a false positive.
    #[test]
    fn intersection_with_bounding_volume_handles_both_variants() {
        let camera = Transform::from_xyz(0., 0., -10.).looking_at(Vec3::ZERO, Vec3::Y);
        let frustum = CameraFrustum::new(&camera, 0.1, 1000., Angle::new(50.).rad().val(), 1.);

        // Aabb path mirrors `intersection_with_aabb`.
        let aabb = Aabb::from_vec3(&[Vec3::new(-10., -1., 10.), Vec3::new(10., 1., 30.)]);
        let bv: BoundingVolume = aabb.clone().into();
        assert_eq!(
            frustum.intersection_with_bounding_volume(&bv),
            frustum.intersection_with_aabb(&aabb),
        );

        // OBB inside the frustum at (0, 0, 10).
        let obb_inside = Obb::new(
            Vec3::new(0., 0., 10.),
            [
                Vec3::new(1., 0., 0.),
                Vec3::new(0., 1., 0.),
                Vec3::new(0., 0., 1.),
            ],
        );
        let bv: BoundingVolume = obb_inside.into();
        assert!(frustum.intersection_with_bounding_volume(&bv));

        // OBB far above the frustum (no axis-aligned slack involved).
        let obb_outside = Obb::new(
            Vec3::new(0., 200., 10.),
            [
                Vec3::new(1., 0., 0.),
                Vec3::new(0., 1., 0.),
                Vec3::new(0., 0., 1.),
            ],
        );
        let bv: BoundingVolume = obb_outside.into();
        assert!(!frustum.intersection_with_bounding_volume(&bv));

        // OBB rotated 45° around Z, near the boundary — must still be
        // considered visible (the projection radius onto each plane normal
        // accounts for the rotation).
        let s = 1.0_f64 / 2.0_f64.sqrt();
        let obb_rotated = Obb::new(
            Vec3::new(0., 0., 10.),
            [
                Vec3::new(s, s, 0.),
                Vec3::new(-s, s, 0.),
                Vec3::new(0., 0., 1.),
            ],
        );
        let bv: BoundingVolume = obb_rotated.into();
        assert!(frustum.intersection_with_bounding_volume(&bv));
    }

    #[test]
    fn contains_sphere_partially_overlapping() {
        let camera = Transform::from_xyz(0., 0., -10.);
        let camera = camera.looking_at(Vec3::new(0., 0., 0.), Vec3::Y);
        let frustum = CameraFrustum::new(&camera, 0.1, 1000., Angle::new(50.).rad().val(), 1.);

        // Point behind camera but large sphere reaches into frustum
        // Near plane is at z = -9.9, point is at z = -15 (5.1 behind near plane)
        // With radius 10, sphere extends to z = -5 which is in front of near plane
        assert!(frustum.contains_sphere(Vec3::new(0., 0., -15.), 10.0));

        // Point far behind camera, sphere too small to reach
        assert!(!frustum.contains_sphere(Vec3::new(0., 0., -100.), 5.0));

        // Point in frustum, any radius works
        assert!(frustum.contains_sphere(Vec3::new(0., 0., 10.), 1.0));
    }

    type Pose = (f64, f64, f64, f64, f64, f64); // lon, lat, height, heading, pitch, roll

    fn flight_with_pose(start: Pose, end: Pose) -> CameraFlight {
        let mut flight = CameraFlight::default();
        flight.set_start_options(start.0, start.1, start.2, start.3, start.4, start.5);
        flight.set_end_options(end.0, end.1, end.2, end.3, end.4, end.5);
        flight
    }

    fn test_frustum() -> CameraFrustum {
        CameraFrustum::new(
            &Transform::default(),
            0.1,
            1000.,
            Angle::new(50.).rad().val(),
            1.,
        )
    }

    fn start(
        flight: &mut CameraFlight,
        id: u32,
        duration: Option<f64>,
        easing: Option<FlyToEasing>,
    ) -> StartFlyResult {
        flight.start_fly(
            id,
            &duration,
            &Some(10_000.),
            easing,
            &test_frustum(),
            &Transform::default(),
            &CameraController::default(),
        )
    }

    #[test]
    fn options_changed_compares_angles_in_degrees() {
        let pose: Pose = (139.7, 35.6, 1000., 10., -45., 0.);

        // Identical pose: unchanged.
        assert!(!flight_with_pose(pose, pose).options_changed());

        // Regression: headings differing by 2π degrees (~6.2832°) used to be
        // normalized with a ±π (radians) helper and compare equal.
        let mut end = pose;
        end.3 += std::f64::consts::TAU;
        assert!(flight_with_pose(pose, end).options_changed());

        // A full 360° turn is the same pose.
        let mut end = pose;
        end.3 += 360.;
        assert!(!flight_with_pose(pose, end).options_changed());

        // lon 180 and -180 are the same meridian.
        let start = (180., 0., 1000., 0., -90., 0.);
        let end = (-180., 0., 1000., 0., -90., 0.);
        assert!(!flight_with_pose(start, end).options_changed());
    }

    #[test]
    fn start_fly_takes_short_path_across_antimeridian() {
        // Tokyo → Bangkok: |diff| < 180, no adjustment.
        let mut flight = flight_with_pose(
            (139.7, 35.6, 1000., 0., -90., 0.),
            (100.5, 13.7, 1000., 0., -90., 0.),
        );
        assert_eq!(
            start(&mut flight, 1, Some(1000.), None),
            StartFlyResult::Started
        );
        assert_abs_diff_eq!(flight.start_options.lon, 139.7);
        assert_abs_diff_eq!(flight.end_options.lon, 100.5);

        // Tokyo → San Francisco: the short way crosses the Pacific, so the
        // destination is unwrapped past the antimeridian (-122.4 → 237.6).
        let mut flight = flight_with_pose(
            (139.7, 35.6, 1000., 0., -90., 0.),
            (-122.4, 37.7, 1000., 0., -90., 0.),
        );
        assert_eq!(
            start(&mut flight, 1, Some(1000.), None),
            StartFlyResult::Started
        );
        assert_abs_diff_eq!(flight.end_options.lon, 237.6, epsilon = 1e-9);

        // 170 → -170 must cross the antimeridian: end becomes 190.
        let mut flight = flight_with_pose(
            (170., 0., 1000., 0., -90., 0.),
            (-170., 0., 1000., 0., -90., 0.),
        );
        assert_eq!(
            start(&mut flight, 1, Some(1000.), None),
            StartFlyResult::Started
        );
        assert_abs_diff_eq!(flight.end_options.lon, 190.);

        // Mirrored: -170 → 170 shifts the start instead.
        let mut flight = flight_with_pose(
            (-170., 0., 1000., 0., -90., 0.),
            (170., 0., 1000., 0., -90., 0.),
        );
        assert_eq!(
            start(&mut flight, 1, Some(1000.), None),
            StartFlyResult::Started
        );
        assert_abs_diff_eq!(flight.start_options.lon, 190.);
    }

    #[test]
    fn default_duration_derives_from_flight_distance() {
        let pose: Pose = (139.7, 35.6, 1000., 0., -90., 0.);
        let mut end = pose;
        end.3 = 90.; // heading change only → zero flight distance

        // Camera exactly at the destination: min(ceil(0) + 2, 3) = 2 s.
        let transform = Transform {
            translation: CRS::Geographic.to_vec3(WGS84_64, Vec3::new(pose.0, pose.1, pose.2), 0.0),
            ..Default::default()
        };
        let mut flight = flight_with_pose(pose, end);
        let result = flight.start_fly(
            1,
            &None,
            &Some(10_000.),
            None,
            &test_frustum(),
            &transform,
            &CameraController::default(),
        );
        assert_eq!(result, StartFlyResult::Started);
        assert_abs_diff_eq!(flight.duration, 2000.);

        // Any distance beyond 0 m caps at 3 s.
        let mut flight = flight_with_pose(pose, end);
        let result = flight.start_fly(
            2,
            &None,
            &Some(10_000.),
            None,
            &test_frustum(),
            &Transform::default(), // Earth's center: ~6378 km away
            &CameraController::default(),
        );
        assert_eq!(result, StartFlyResult::Started);
        assert_abs_diff_eq!(flight.duration, 3000.);

        // Explicit duration wins.
        let mut flight = flight_with_pose(pose, end);
        start(&mut flight, 3, Some(750.), None);
        assert_abs_diff_eq!(flight.duration, 750.);
    }

    #[test]
    fn zero_duration_is_instant() {
        let mut flight = flight_with_pose(
            (139.7, 35.6, 1000., 0., -90., 0.),
            (135.0, 34.7, 1000., 0., -90., 0.),
        );
        assert_eq!(
            start(&mut flight, 7, Some(0.), None),
            StartFlyResult::Instant
        );
        assert!(!flight.is_flying());
        assert!(!flight.is_active());
        assert_eq!(flight.ended.len(), 1);
        assert_eq!(flight.ended[0].id, 7);
        assert!(flight.ended[0].completed);
    }

    #[test]
    fn default_easing_is_quintic_in_out_or_cubic_out_on_high_descent() {
        // Descending from above 11,500 m → cubic-out.
        let mut flight = flight_with_pose(
            (139.7, 35.6, 20_000., 0., -90., 0.),
            (139.7, 35.6, 100., 0., -90., 0.),
        );
        start(&mut flight, 1, Some(1000.), None);
        assert_eq!(flight.easing, FlyToEasing::CubicOut);

        // Ascending → quintic in/out.
        let mut flight = flight_with_pose(
            (139.7, 35.6, 100., 0., -90., 0.),
            (139.7, 35.6, 20_000., 0., -90., 0.),
        );
        start(&mut flight, 2, Some(1000.), None);
        assert_eq!(flight.easing, FlyToEasing::QuinticInOut);

        // Explicit easing wins.
        let mut flight = flight_with_pose(
            (139.7, 35.6, 20_000., 0., -90., 0.),
            (139.7, 35.6, 100., 0., -90., 0.),
        );
        start(&mut flight, 3, Some(1000.), Some(FlyToEasing::Linear));
        assert_eq!(flight.easing, FlyToEasing::Linear);
    }

    #[test]
    fn flight_lifecycle_emits_terminal_records() {
        let start_pose: Pose = (139.7, 35.6, 1000., 0., -90., 0.);
        let end_pose: Pose = (135.0, 34.7, 1000., 0., -90., 0.);

        // Completion.
        let mut flight = flight_with_pose(start_pose, end_pose);
        start(&mut flight, 1, Some(1000.), None);
        assert!(flight.is_active());
        assert!(flight.update(1000.).is_some());
        assert!(!flight.is_active());
        assert_eq!(flight.ended.len(), 1);
        assert_eq!(flight.ended[0].id, 1);
        assert!(flight.ended[0].completed);

        // A new flight supersedes the current one.
        let mut flight = flight_with_pose(start_pose, end_pose);
        start(&mut flight, 1, Some(1000.), None);
        flight.update(500.);
        flight.set_start_options(137., 35., 1000., 0., -90., 0.);
        flight.set_end_options(130., 33., 1000., 0., -90., 0.);
        start(&mut flight, 2, Some(1000.), None);
        assert_eq!(flight.ended.len(), 1);
        assert_eq!(flight.ended[0].id, 1);
        assert!(!flight.ended[0].completed);
        flight.update(1000.);
        assert_eq!(flight.ended.len(), 2);
        assert_eq!(flight.ended[1].id, 2);
        assert!(flight.ended[1].completed);

        // Cancel.
        let mut flight = flight_with_pose(start_pose, end_pose);
        start(&mut flight, 3, Some(1000.), None);
        flight.cancel();
        assert!(!flight.is_active());
        assert!(!flight.is_flying());
        assert_eq!(flight.ended.len(), 1);
        assert_eq!(flight.ended[0].id, 3);
        assert!(!flight.ended[0].completed);
        assert!(flight.update(16.).is_none());

        // No-op start resolves immediately.
        let mut flight = flight_with_pose(start_pose, start_pose);
        assert_eq!(
            start(&mut flight, 4, Some(1000.), None),
            StartFlyResult::NoOp
        );
        assert_eq!(flight.ended.len(), 1);
        assert_eq!(flight.ended[0].id, 4);
        assert!(flight.ended[0].completed);

        // Even a no-op flyTo interrupts the in-progress flight first.
        let mut flight = flight_with_pose(start_pose, end_pose);
        start(&mut flight, 5, Some(1000.), None);
        flight.update(500.);
        flight.set_start_options(137., 35., 1000., 0., -90., 0.);
        flight.set_end_options(137., 35., 1000., 0., -90., 0.);
        assert_eq!(
            start(&mut flight, 6, Some(1000.), None),
            StartFlyResult::NoOp
        );
        assert!(!flight.is_active());
        assert!(!flight.is_flying());
        assert_eq!(flight.ended.len(), 2);
        assert_eq!(flight.ended[0].id, 5);
        assert!(!flight.ended[0].completed);
        assert_eq!(flight.ended[1].id, 6);
        assert!(flight.ended[1].completed);
    }

    #[test]
    fn get_altitude_clamps_to_live_controller() {
        let flight = flight_with_pose(
            (139.7, 35.6, 1000., 0., -90., 0.),
            (135.0, 34.7, 1000., 0., -90., 0.),
        );

        let frustum = CameraFrustum::new(
            &Transform::default(),
            0.1,
            1000.,
            Angle::new(50.).rad().val(),
            2.,
        );

        // The transform sits at Earth's center, so the raw altitude is huge and
        // must clamp to the *live* controller's maximum zoom distance.
        let controller = CameraController {
            maximum_zoom_distance: 1234.,
            ..Default::default()
        };
        let altitude = flight.get_altitude(&Transform::default(), &frustum, &controller);
        assert_abs_diff_eq!(altitude, 1234.);
    }

    /// A camera `height` m above the ellipsoid on the equator at lng 0,
    /// looking straight down, and the equator's radius there.
    fn camera_above_equator(height: f64) -> (Transform, f64) {
        let radius = WGS84_64.a;
        let camera = Transform::from_xyz(radius + height, 0., 0.).looking_at(Vec3::ZERO, Vec3::Z);
        (camera, radius)
    }

    #[test]
    fn view_target_distance_without_a_sample_meets_the_ellipsoid() {
        let (camera, _) = camera_above_equator(5000.);
        let controller = CameraController::default();
        assert_abs_diff_eq!(
            controller.view_target_distance(&camera).unwrap(),
            5000.,
            epsilon = 1e-3
        );
    }

    #[test]
    fn view_target_distance_is_none_when_the_view_ray_meets_nothing() {
        let (camera, radius) = camera_above_equator(5000.);
        let away = Transform::from_translation(camera.translation)
            .looking_at(Vec3::new(2. * radius, 0., 0.), Vec3::Z);
        assert_eq!(CameraController::default().view_target_distance(&away), None);
    }

    #[test]
    fn view_target_distance_measures_to_a_sample_on_the_view_ray() {
        // Terrain 1,000 m high under a camera 5,000 m above the ellipsoid.
        let (camera, radius) = camera_above_equator(5000.);
        let mut controller = CameraController::default();
        controller.set_terrain_sample(Some(Vec3::new(radius + 1000., 0., 0.)), &camera);
        assert_abs_diff_eq!(
            controller.view_target_distance(&camera).unwrap(),
            4000.,
            epsilon = 1e-3
        );
    }

    #[test]
    fn view_target_distance_keeps_through_a_tilt_about_the_sample() {
        let (camera, radius) = camera_above_equator(5000.);
        let point = Vec3::new(radius + 1000., 0., 0.);
        let mut controller = CameraController::default();
        controller.set_terrain_sample(Some(point), &camera);
        // Tilted 80 degrees from straight down about the measured point: the
        // view ray now meets the ellipsoid far beyond it.
        for degrees in [30., 60., 80.] {
            let turn = navara_math::Quat::from_rotation_y(f64::to_radians(degrees));
            let tilted = Transform::from_translation(point + turn * (camera.translation - point))
                .looking_at(point, Vec3::Z);
            assert_abs_diff_eq!(
                controller.view_target_distance(&tilted).unwrap(),
                4000.,
                epsilon = 1e-3
            );
        }
    }

    #[test]
    fn view_target_distance_keeps_the_sample_s_distance_through_a_pan() {
        let (camera, radius) = camera_above_equator(5000.);
        let mut controller = CameraController::default();
        controller.set_terrain_sample(Some(Vec3::new(radius + 1000., 0., 0.)), &camera);
        // A drag moved the camera sideways, off the measured point.
        let panned = Transform::from_translation(camera.translation + Vec3::new(0., 2000., 0.))
            .looking_at(Vec3::new(0., 2000., 0.), Vec3::Z);
        assert_abs_diff_eq!(
            controller.view_target_distance(&panned).unwrap(),
            4000.,
            epsilon = 1e-3
        );
    }

    #[test]
    fn view_target_distance_meets_the_ellipsoid_after_a_programmatic_move() {
        let (camera, radius) = camera_above_equator(5000.);
        let mut controller = CameraController::default();
        controller.set_terrain_sample(Some(Vec3::new(radius + 1000., 0., 0.)), &camera);
        // `setCamera` took the camera elsewhere: the sample's distance says
        // nothing of where it is now.
        controller.engine_moved_camera();
        let (moved, _) = camera_above_equator(20_000.);
        let moved = Transform::from_translation(moved.translation + Vec3::new(0., 2000., 0.))
            .looking_at(Vec3::new(0., 2000., 0.), Vec3::Z);
        let distance = controller.view_target_distance(&moved).unwrap();
        assert!((distance - 20_000.).abs() < 1., "{distance}");
    }
}
