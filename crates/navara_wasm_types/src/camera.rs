use navara_math::{FloatType, Quat, Vec3};
use serde::Serialize;
use wasm_bindgen::prelude::wasm_bindgen;

#[wasm_bindgen]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum CameraDirection {
    Forward,
    Backward,
    Left,
    Right,
    Up,
    Down,
}

impl From<CameraDirection> for navara_camera::CameraDirection {
    fn from(dir: CameraDirection) -> Self {
        match dir {
            CameraDirection::Forward => navara_camera::CameraDirection::Forward,
            CameraDirection::Backward => navara_camera::CameraDirection::Backward,
            CameraDirection::Left => navara_camera::CameraDirection::Left,
            CameraDirection::Right => navara_camera::CameraDirection::Right,
            CameraDirection::Up => navara_camera::CameraDirection::Up,
            CameraDirection::Down => navara_camera::CameraDirection::Down,
        }
    }
}

#[wasm_bindgen]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum CameraStatusType {
    Change,
    LookAt,
    Rotate,

    MoveStart,
    Moving,
    MoveEnd,
}

impl From<navara_camera::CameraStatusType> for CameraStatusType {
    fn from(st: navara_camera::CameraStatusType) -> Self {
        match st {
            navara_camera::CameraStatusType::Change => CameraStatusType::Change,
            navara_camera::CameraStatusType::LookAt => CameraStatusType::LookAt,
            navara_camera::CameraStatusType::Rotate => CameraStatusType::Rotate,
            navara_camera::CameraStatusType::MoveStart => CameraStatusType::MoveStart,
            navara_camera::CameraStatusType::Moving => CameraStatusType::Moving,
            navara_camera::CameraStatusType::MoveEnd => CameraStatusType::MoveEnd,
        }
    }
}

#[wasm_bindgen]
pub struct CameraStatus {
    #[wasm_bindgen(getter_with_clone)]
    pub status: Vec<CameraStatusType>,
}

#[wasm_bindgen]
pub struct CameraOrientation {
    pub heading: FloatType,
    pub pitch: FloatType,
    pub roll: FloatType,
}

// TODO: Use TypedArray to avoid unnecessary clone.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Transform {
    pub tx: FloatType,
    pub ty: FloatType,
    pub tz: FloatType,
    pub qx: FloatType,
    pub qy: FloatType,
    pub qz: FloatType,
    pub qw: FloatType,
    pub sx: FloatType,
    pub sy: FloatType,
    pub sz: FloatType,
}

#[wasm_bindgen]
impl Transform {
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        tx: FloatType,
        ty: FloatType,
        tz: FloatType,
        qx: FloatType,
        qy: FloatType,
        qz: FloatType,
        qw: FloatType,
        sx: FloatType,
        sy: FloatType,
        sz: FloatType,
    ) -> Self {
        Self {
            tx,
            ty,
            tz,
            qx,
            qy,
            qz,
            qw,
            sx,
            sy,
            sz,
        }
    }
}

impl<'a> From<&'a navara_math::Transform> for Transform {
    fn from(t: &'a navara_math::Transform) -> Self {
        Self {
            tx: t.translation.x,
            ty: t.translation.y,
            tz: t.translation.z,
            qx: t.rotation.x,
            qy: t.rotation.y,
            qz: t.rotation.z,
            qw: t.rotation.w,
            sx: t.scale.x,
            sy: t.scale.y,
            sz: t.scale.z,
        }
    }
}

impl<'a> From<&'a Transform> for navara_math::Transform {
    fn from(t: &'a Transform) -> Self {
        navara_math::Transform {
            translation: Vec3::new(t.tx, t.ty, t.tz),
            rotation: Quat::from_xyzw(t.qx, t.qy, t.qz, t.qw),
            scale: Vec3::new(t.sx, t.sy, t.sz),
        }
    }
}

#[wasm_bindgen]
#[derive(Debug, Clone, Copy, Serialize)]
pub struct CameraFrustum {
    pub near: FloatType,
    pub far: FloatType,
    /// Vertical field of view in radians.
    pub fov: FloatType,
    pub aspect_ratio: FloatType,
}

#[wasm_bindgen]
impl CameraFrustum {
    #[wasm_bindgen(constructor)]
    pub fn new(near: FloatType, far: FloatType, fov: FloatType, aspect_ratio: FloatType) -> Self {
        Self {
            near,
            far,
            fov,
            aspect_ratio,
        }
    }
}

impl<'a> From<&'a navara_camera::CameraFrustum> for CameraFrustum {
    fn from(t: &'a navara_camera::CameraFrustum) -> Self {
        Self {
            near: t.near,
            far: t.far,
            fov: t.fov,
            aspect_ratio: t.aspect_ratio,
        }
    }
}

/// Terminal record of a `flyTo` flight, delivered once through the event
/// stream. `completed` is `false` when the flight was superseded or canceled.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy, Serialize)]
pub struct CameraFlightEndedEvent {
    pub id: u32,
    pub completed: bool,
}

impl From<navara_event_store::CameraFlightEnded> for CameraFlightEndedEvent {
    fn from(e: navara_event_store::CameraFlightEnded) -> Self {
        Self {
            id: e.id,
            completed: e.completed,
        }
    }
}

/// An event for updating camera controller settings at runtime.
///
/// This event allows partial updates to the [`CameraController`](navara_camera::CameraController)
/// component. Only fields set to `Some` will be applied; `None` fields are ignored.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy, Default)]
pub struct CameraControlUpdateEvent {
    /// Whether to automatically adjust near/far clipping planes based on camera distance
    /// from the Earth surface. When enabled, the camera uses three zones:
    /// - Near ground: near = 1.0, far = 1e6
    /// - Mid altitude: near = 100.0, far = 1e8
    /// - Far/Space: near = 1000.0, far = 1e9
    ///
    /// Default: `true`
    #[wasm_bindgen(js_name = autoAdjustNearFar)]
    pub auto_adjust_near_far: Option<bool>,
    /// Minimum distance from the Earth's center (in meters) that zooming,
    /// moving and tilting can bring the camera to. While a terrain layer with
    /// a source exists, this distance is lowered by the depth at which the
    /// terrain exaggeration draws ground 11,034 m below the ellipsoid (deeper
    /// than the Challenger Deep; 11,034 m without exaggeration), so the
    /// camera can reach every sea floor. Otherwise, when the exaggeration
    /// moves sea level below the ellipsoid, it is lowered by the same amount.
    ///
    /// Default: `WGS84_B_64` (Earth's semi-minor axis, ~6,356,752 meters)
    #[wasm_bindgen(js_name = minimumZoomDistance)]
    pub minimum_zoom_distance: Option<FloatType>,
    /// The maximum distance (in meters) the camera can zoom out from the Earth surface.
    ///
    /// Default: `WGS84_B_64 * 10.0` (~63,567,523 meters)
    #[wasm_bindgen(js_name = maximumZoomDistance)]
    pub maximum_zoom_distance: Option<FloatType>,
    /// Multiplier for mouse drag rotation speed.
    ///
    /// Default: `2.0`
    #[wasm_bindgen(js_name = spinSpeed)]
    pub spin_speed: Option<FloatType>,
    /// Multiplier for scroll wheel and pinch zoom speed. Outside follow mode,
    /// one input moves the camera at most half way to the surface at the
    /// center of the view, and zooming out at most doubles that distance.
    /// Zooming in stops at the near plane distance from that surface. Where
    /// nothing is measured at the center of the view (the sky, or a hole
    /// while tiles load), that surface is the loaded terrain under the
    /// camera, taken as level, or the ellipsoid where no terrain is loaded
    /// there; when the view misses it, the distance is straight down to it,
    /// and a zoom-in, which then moves the camera away from it, moves at
    /// least as far as from 10 m above it. A zoom-out looking past that
    /// surface backs the camera down toward it, so it scales with the
    /// distance straight down when that is nearer than a surface measured
    /// ahead.
    /// Below that surface, one input moves the camera at least as far as it
    /// would 10 m from it, and a zoom-out moves it back as far as a zoom-in
    /// moves it on, unless a surface is measured nearer ahead: then the
    /// distance to that surface scales the step. With
    /// `enableCollisionDetection` set to `false`, this changes near the
    /// surface and below it.
    ///
    /// Default: `0.6`
    #[wasm_bindgen(js_name = zoomSpeed)]
    pub zoom_speed: Option<FloatType>,
    /// Duration (in milliseconds) for spin inertia animation after releasing mouse drag.
    ///
    /// Default: `500.0`
    #[wasm_bindgen(js_name = spinDuration)]
    pub spin_duration: Option<f32>,
    /// Duration (in milliseconds) over which one scroll wheel or pinch input
    /// moves the camera. It does not change how far the camera moves. `0` or
    /// less moves it at once.
    ///
    /// Default: `100.0`
    #[wasm_bindgen(js_name = zoomDuration)]
    pub zoom_duration: Option<f32>,
    /// Duration (in milliseconds) for translation inertia animation.
    ///
    /// Default: `500.0`
    #[wasm_bindgen(js_name = translateDuration)]
    pub translate_duration: Option<f32>,
    /// Whether mouse drag and touch swipe rotation (spin) are enabled.
    ///
    /// Default: `true`
    #[wasm_bindgen(js_name = enableSpin)]
    pub enable_spin: Option<bool>,
    /// Whether scroll wheel and pinch/spread touch zoom are enabled.
    ///
    /// Default: `true`
    #[wasm_bindgen(js_name = enableZoom)]
    pub enable_zoom: Option<bool>,
    /// Whether tilt interactions (Ctrl+left drag, right-click drag, double-swipe, or rotate gestures) are enabled.
    ///
    /// Default: `true`
    #[wasm_bindgen(js_name = enableTilt)]
    pub enable_tilt: Option<bool>,
    /// Whether the camera is kept above the ground. With `true`, the camera
    /// stays at least the near plane distance (1 m below about 29 km at the
    /// equator, 36 km at latitude 35° and 50 km at the poles) above the
    /// loaded terrain at its longitude and latitude: where a drag, its
    /// inertia, a flight, follow mode, `setCamera`, `lookAt`, `flyTo`,
    /// `moveCamera` or `rotateAroundAxis` would take it lower, it is lifted
    /// straight up, keeping its orientation. The lift lasts only while the
    /// ground needs it: a drag rides over a ridge and comes back down, follow
    /// mode keeps its offset, and a camera placed too low settles down to the
    /// height asked for once finer terrain lowers the ground. Outside follow
    /// mode, a wheel or pinch zoom, a new drag (also during the inertia of
    /// the last one) and `moveCamera` start from the camera shown. Only
    /// terrain counts, not 3D Tiles or models; without a terrain layer,
    /// or in free look, the camera is not lifted. In follow mode, switching
    /// it off puts the camera back at its offset. Scroll wheel and pinch zoom
    /// stop at the near plane distance from the surface at the center of the
    /// view. With `false`, the camera is never lifted, and wheel and pinch
    /// zoom pass terrain and models and go on below the surface, down to
    /// `minimumZoomDistance`: within about 10 m of the surface on the view
    /// ray, ahead of the camera or behind it, one input moves the camera as
    /// far as it would 10 m away. Below a surface it passed, zoom in either
    /// direction scales with the distance back to that surface (at least
    /// 10 m), so each step grows gradually with the depth and a zoom-out
    /// moves back the same way; a zoom-in scales with a surface measured
    /// ahead instead when that one is nearer. Tilts there turn about a point
    /// as far ahead, and drags scale with that distance. That surface stops
    /// counting once it lies off the line of the view by more than 10% of
    /// the distance back to it (within 10 m of it, 0.5 m plus 5% of that
    /// distance), as after a tilt or twist of more than about 3° or a drag
    /// that moves the camera that far sideways, and once a method such as
    /// `flyTo`, `moveCamera` or `rotateAroundAxis` moves the camera. Then the
    /// distance to a model ahead, or to the loaded terrain under the camera
    /// (the ellipsoid where none is loaded there), sets the step instead.
    ///
    /// Default: `true`
    #[wasm_bindgen(js_name = enableCollisionDetection)]
    pub enable_collision_detection: Option<bool>,
}

#[wasm_bindgen]
impl CameraControlUpdateEvent {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
}

impl From<CameraControlUpdateEvent> for navara_camera::CameraControlUpdateEvent {
    fn from(e: CameraControlUpdateEvent) -> Self {
        Self {
            auto_adjust_near_far: e.auto_adjust_near_far,
            minimum_zoom_distance: e.minimum_zoom_distance,
            maximum_zoom_distance: e.maximum_zoom_distance,
            spin_speed: e.spin_speed,
            zoom_speed: e.zoom_speed,
            spin_duration: e.spin_duration,
            zoom_duration: e.zoom_duration,
            translate_duration: e.translate_duration,
            enable_spin: e.enable_spin,
            enable_zoom: e.enable_zoom,
            enable_tilt: e.enable_tilt,
            enable_collision_detection: e.enable_collision_detection,
        }
    }
}

#[cfg(test)]
mod test {
    use super::CameraControlUpdateEvent;

    /// `enableCollisionDetection` set from JS reaches the camera event as
    /// set, and an unset one stays unset.
    #[test]
    fn camera_control_update_carries_collision_detection() {
        for enabled in [Some(true), Some(false), None] {
            let event = CameraControlUpdateEvent {
                enable_collision_detection: enabled,
                ..Default::default()
            };
            let event = navara_camera::CameraControlUpdateEvent::from(event);
            assert_eq!(event.enable_collision_detection, enabled);
        }
    }
}
