use std::f64::{self, consts::PI};

use bevy_ecs::{
    change_detection::DetectChanges,
    entity::Entity,
    message::MessageReader,
    query::{Added, Changed, Or, With},
    system::{Commands, Query, Res, ResMut},
    world::Ref,
};
use bevy_input::{
    ButtonInput,
    keyboard::KeyCode,
    mouse::{MouseButton, MouseMotion, MouseWheel},
};
use navara_core::{
    Angle, CRS, Ellipsoid, Ray, WGS84_64, ease_out_circ, east_north_up_to_fixed_frame, vec3_to_xyz,
    xyz_to_vec3,
};
use navara_event_store::EventStore;
use navara_frame::FrameManager;
use navara_math::{EPSILON3, EPSILON6, EqualEpsilon, FloatType, Mat3, Quat, Transform, Vec2, Vec3};
use navara_window::Window;

use crate::{
    CamDirType, CameraController, CameraDirection, CameraEvent, CameraFlight, CameraInertia,
    CameraOrientation, CameraStatus, CameraStatusType, StartFlyResult,
    fit_bounds::{ActiveFit, FitBoundsTargets, current_orientation},
    follow::handle_follow,
    helpers::{
        get_heading, get_pick_ray_from_camera, get_pitch, get_roll, ray_ellipsoid_intersect,
    },
};

use super::{CameraFrustum, CameraMarker, Orbit};
use navara_input::{TouchControl, TouchList};

pub fn startup(mut commands: Commands) {
    let orbit = Orbit::default();

    let transform = Transform::default();

    commands.spawn((
        CameraMarker,
        orbit.clone(),
        transform,
        CameraFrustum::new(
            &transform,
            100.,
            1e8,
            // Default vertical fov.
            Angle::new(50.).rad().val(),
            1.,
        ),
        CameraController::default(),
        CameraInertia::default(),
        CameraFlight::default(),
        CameraStatus::default(),
    ));
}

const FRAME_JUMP_LIMIT: f32 = (1000.0 / 60.0) * 2.0;

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn update(
    window: Res<Window>,
    mut query: Query<
        (
            Ref<CameraMarker>,
            &mut Transform,
            &mut CameraController,
            &mut CameraInertia,
            &CameraFrustum,
            &mut Orbit,
            &mut CameraFlight,
            &mut CameraStatus,
        ),
        With<CameraMarker>,
    >,
    mb: Res<ButtonInput<MouseButton>>,
    mut mm: MessageReader<MouseMotion>,
    mut mw: MessageReader<MouseWheel>,
    mut tc: MessageReader<TouchControl>,
    mut ce: MessageReader<CameraEvent>,
    keys: Res<ButtonInput<KeyCode>>,
    frame: Res<FrameManager>,
    mut fit_targets: ResMut<FitBoundsTargets>,
    touches: Option<Res<TouchList>>,
) {
    let fingers_held = touches.is_some_and(|touches| touches.touches.len() >= 2);
    let updated_at = frame.updated_at();
    let last_updated_at = frame.last_updated_at();
    let duration = ((updated_at - last_updated_at) as f32).min(FRAME_JUMP_LIMIT);
    for (
        marker,
        mut transform,
        mut controller,
        mut inertia,
        frustum,
        mut orbit,
        mut flight,
        mut cam_st,
    ) in query.iter_mut()
    {
        if !controller.enabled {
            continue;
        }

        let is_cam_moving = is_camera_moving(&inertia, &controller);
        if cam_st.initialized {
            cam_st.status.clear();
        }

        // Handle camera events in order, processing all events this frame, not just the last.
        // If setCamera and moveCamera fire in the same frame, both must be applied sequentially.
        // Events run before the flight advances so a FlyTo issued mid-flight
        // interrupts the current flight instead of being swallowed.
        for ce in ce.read() {
            let ce = match *ce {
                CameraEvent::FitBounds {
                    padding,
                    heading,
                    pitch,
                    duration,
                    max_height,
                    easing,
                    id,
                } => {
                    let (current_heading, current_pitch) = current_orientation(&transform);
                    let fit = ActiveFit {
                        id,
                        positions: fit_targets.take(id),
                        padding,
                        heading: heading.unwrap_or(current_heading),
                        pitch: pitch.unwrap_or(current_pitch),
                    };
                    let Some(pose) = fit.solve(&window, frustum) else {
                        flight.ended.push(navara_event_store::CameraFlightEnded {
                            id,
                            completed: false,
                        });
                        continue;
                    };
                    let fly_to = fit.fly_to(&pose, duration, max_height, easing);
                    flight.fit = Some(fit);
                    fly_to
                }
                ce => ce,
            };
            process_camera_event(
                &window,
                &ce,
                &mut transform,
                &mut orbit,
                &mut inertia,
                frustum,
                &mut flight,
                &mut cam_st,
                &mut controller,
                is_cam_moving,
            );
        }

        // A fit lands on the canvas it is shown in: re-solve it when the
        // canvas resizes before its flight ends.
        if window.is_changed() {
            let refit = flight
                .fit
                .as_ref()
                .filter(|fit| flight.current_id() == Some(fit.id))
                .and_then(|fit| fit.solve(&window, frustum));
            if let Some(pose) = refit {
                flight.retarget(pose.position);
            }
        }

        // flying
        if let Some((position, orientation)) = flight.update(duration as FloatType) {
            apply_camera_change(
                &window,
                frustum,
                &mut transform,
                &mut orbit,
                &Some(position),
                &Some(orientation),
                None,
            );

            if flight.is_flying() {
                cam_st.status.push(CameraStatusType::Moving);
            } else {
                cam_st.status.push(CameraStatusType::MoveEnd);

                orbit.fixed_rotation_axis = None;
                orbit.fixed_rotation_pivot = None;
            };

            // Avoid manual camera operations during flight.
            continue;
        }

        if controller.enable_follow {
            handle_follow(
                &mut transform,
                &mut orbit,
                &mut controller,
                &mb,
                &mut mm,
                &mut mw,
            );
            orbit.tilt_pivot_distance = None;
            continue;
        }

        let is_ctrl = keys.pressed(KeyCode::ControlLeft) || keys.pressed(KeyCode::ControlRight);
        let _is_shift = keys.pressed(KeyCode::ShiftLeft) || keys.pressed(KeyCode::ShiftRight);

        let touch_control = tc.read().last().map(|ev| ev.to_owned());

        // Handle rotations and movements
        handle_orbit_spin(
            &transform,
            &mut orbit,
            &mut controller,
            &mut inertia,
            &mb,
            &mut mm,
            &touch_control,
            is_ctrl,
            is_cam_moving,
            &mut cam_st,
        );

        handle_zoom(
            &transform,
            &mut orbit,
            &controller,
            frustum,
            &mut inertia,
            &mut mw,
            &touch_control,
            is_ctrl,
            is_cam_moving,
            &mut cam_st,
        );

        handle_tilt(
            &window,
            &mut orbit,
            &mut inertia,
            &mut controller,
            &mb,
            &mut mm,
            &touch_control,
            fingers_held,
            is_ctrl,
            &transform,
            frustum,
            is_cam_moving,
            &mut cam_st,
        );

        // Apply inertia
        apply_inertia(
            &mut orbit,
            &mut inertia,
            &mut controller,
            &transform,
            duration,
        );

        // Only commit when camera actually needs update (from inertia/controls) or newly added.
        // Do NOT commit on window resize, as that would reset roll via look_to().
        if needs_update(&inertia, &controller) || marker.is_added() {
            commit(&mut transform, &mut orbit);

            orbit.fixed_rotation_axis = None;
            orbit.fixed_rotation_pivot = None;
        }

        if inertia.translate_time < controller.translate_duration {
            apply_camera_translate(&mut transform, &mut inertia, &controller);

            orbit.fixed_rotation_axis = None;
            orbit.fixed_rotation_pivot = None;
            orbit.tilt_pivot_distance = None;
        }

        after_inertia(&mut inertia, duration, &mut controller, &mut cam_st);

        if !cam_st.initialized {
            cam_st.initialized = true;
            // Set initial camera move status if camera status is empty.
            if cam_st.status.is_empty() {
                cam_st.status.push(CameraStatusType::MoveEnd);
            }
        }
    }
}

/// Drains flight terminal records into the `EventStore` so they reach JS
/// through `readEvents()` even on frames where the transform did not change.
pub fn sync_flight_events(
    mut events: ResMut<EventStore>,
    mut query: Query<&mut CameraFlight, With<CameraMarker>>,
) {
    for mut flight in query.iter_mut() {
        if !flight.ended.is_empty() {
            events.camera_flight_ended.append(&mut flight.ended);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn process_camera_event(
    window: &Window,
    ce: &CameraEvent,
    transform: &mut Transform,
    orbit: &mut Orbit,
    inertia: &mut CameraInertia,
    frustum: &CameraFrustum,
    flight: &mut CameraFlight,
    cam_st: &mut CameraStatus,
    controller: &mut CameraController,
    is_cam_moving: bool,
) {
    match ce {
        CameraEvent::FitBounds { .. } => {
            unreachable!("`update` turns a FitBounds into a FlyTo before processing it")
        }
        CameraEvent::Change {
            position,
            orientation,
            distance,
        } => {
            // Setting the camera cancels an in-progress flight.
            flight.cancel();
            apply_camera_change(
                window,
                frustum,
                transform,
                orbit,
                position,
                orientation,
                *distance,
            );

            // stop camera movement when changing position or orientation
            inertia.stop_all(controller);
            cam_st.status.push(CameraStatusType::Change);
            if is_cam_moving {
                cam_st.status.push(CameraStatusType::MoveEnd);
            }

            orbit.fixed_rotation_axis = None;
            orbit.fixed_rotation_pivot = None;
        }
        CameraEvent::Translate { amount, direction } => {
            // Ignored while a flight owns the camera.
            if flight.is_active() {
                return;
            }
            if handle_camera_translate(transform, orbit, inertia, amount, direction)
                && !is_cam_moving
            {
                cam_st.status.push(CameraStatusType::MoveStart);
            }
        }
        CameraEvent::FlyTo {
            position,
            orientation,
            duration,
            max_height,
            distance,
            easing,
            id,
        } => {
            let Some(pos) = position else {
                // Nothing to fly to, but the caller holds a pending promise
                // for this id. Settle it as not completed.
                flight.ended.push(navara_event_store::CameraFlightEnded {
                    id: *id,
                    completed: false,
                });
                return;
            };
            {
                let orient = orientation.unwrap_or(CameraOrientation::default());

                // When distance is specified, convert the target geographic point + orientation + distance
                // into the camera's own geographic position, then use that for flight interpolation.
                let effective_pos = if let Some(dist) = distance {
                    let heading = -orient.get_heading();
                    let pitch = orient.get_pitch() + 90.0;
                    let roll = orient.get_roll();

                    let ground_point = Vec3::new(pos.x, pos.y, 0.0);
                    let ellipsoid_surface = CRS::Geographic.to_vec3(WGS84_64, ground_point, 0.0);
                    // Geodetic surface normal, matching `apply_camera_change`.
                    let target_dir = xyz_to_vec3(
                        WGS84_64.geodetic_surface_normal_from_vec3(vec3_to_xyz(ellipsoid_surface)),
                    )
                    .normalize_or_zero();
                    let world_quat = calculate_world_quat(target_dir, heading);
                    let (world_forward, _) =
                        apply_orientation_changes(world_quat, Vec3::Y, Vec3::Z, pitch, roll);
                    // Use full position (including altitude) as the target point
                    let target = CRS::Geographic.to_vec3(WGS84_64, *pos, 0.0);
                    let camera_world = target - world_forward * dist.max(1.0);
                    let lle = CRS::Geocentric.to_lle(WGS84_64, camera_world, 0.0);
                    let lle_deg = lle.deg();
                    Vec3::new(lle_deg.lng.val(), lle_deg.lat.val(), lle_deg.height.val())
                } else {
                    *pos
                };

                match flight.fly_to(
                    *id,
                    transform,
                    frustum,
                    controller,
                    &effective_pos,
                    &orient,
                    duration,
                    max_height,
                    *easing,
                ) {
                    StartFlyResult::Started => {
                        // Start the flight animation and stop current inertia
                        inertia.stop_all(controller);
                        if is_cam_moving {
                            cam_st.status.push(CameraStatusType::Moving);
                        } else {
                            cam_st.status.push(CameraStatusType::MoveStart);
                        }
                    }
                    StartFlyResult::Instant => {
                        // duration <= 0: jump straight to the end pose. Report
                        // it as `Change`, exactly like `setCamera`, so an
                        // instant flight raises the same events as any other
                        // instantaneous camera change.
                        apply_camera_change(
                            window,
                            frustum,
                            transform,
                            orbit,
                            &Some(effective_pos),
                            &Some(orient),
                            None,
                        );
                        inertia.stop_all(controller);
                        cam_st.status.push(CameraStatusType::Change);

                        orbit.fixed_rotation_axis = None;
                        orbit.fixed_rotation_pivot = None;
                    }
                    StartFlyResult::NoOp => {}
                }
            }
        }
        CameraEvent::LookAt { target, offset } => {
            // Looking at a target cancels an in-progress flight.
            flight.cancel();
            apply_look_at(transform, orbit, target, offset);

            // stop camera movement when looking at a target
            inertia.stop_all(controller);
            cam_st.status.push(CameraStatusType::LookAt);
            if is_cam_moving {
                cam_st.status.push(CameraStatusType::MoveEnd);
            }

            orbit.fixed_rotation_axis = None;
            orbit.fixed_rotation_pivot = None;
            orbit.tilt_pivot_distance = None;
        }
        CameraEvent::RotateAroundAxis { axis, angle } => {
            // Ignored while a flight owns the camera.
            if flight.is_active() {
                return;
            }
            // don't rotate if the camera is moving
            if !is_cam_moving {
                rotate_around_axis(window, transform, orbit, frustum, axis, angle);
                orbit.tilt_pivot_distance = None;
                cam_st.status.push(CameraStatusType::Rotate);
            }
        }
        CameraEvent::Follow {
            enabled,
            target,
            offset,
        } => {
            // Ignored while a flight owns the camera.
            if flight.is_active() {
                return;
            }
            controller.enable_follow = *enabled;
            controller.free_look = false;

            if controller.enable_follow {
                controller.follow_target_pre = controller.follow_target_cur;
                controller.follow_target_cur = *target;
            } else {
                controller.follow_target_pre = None;
                controller.follow_target_cur = None;
            }

            controller.follow_offset = *offset;
        }
        CameraEvent::FollowFreeLook { enabled, target } => {
            // Ignored while a flight owns the camera.
            if flight.is_active() {
                return;
            }
            let was_free_look = controller.free_look;
            controller.enable_follow = *enabled;
            controller.free_look = *enabled;
            controller.follow_offset = None;

            if *enabled {
                if !was_free_look {
                    // Entry transition: snap pre = cur so handle_follow_move
                    // doesn't translate the camera by the (potentially huge)
                    // delta from the previous mode's target.
                    controller.follow_target_pre = *target;
                    controller.follow_target_cur = *target;
                } else {
                    controller.follow_target_pre = controller.follow_target_cur;
                    controller.follow_target_cur = *target;
                }
            } else {
                controller.follow_target_pre = None;
                controller.follow_target_cur = None;
            }
        }
    }
}

fn is_camera_moving(inertia: &CameraInertia, controller: &CameraController) -> bool {
    inertia.spin_time < controller.spin_duration
        || inertia.zoom_time < controller.zoom_inertia_duration()
        || inertia.translate_time < controller.translate_duration
}

pub(crate) fn commit(transform: &mut Transform, orbit: &mut Orbit) {
    let quat = orbit.horizon_quat * orbit.vertical_quat;
    let rotated_local_up = quat * orbit.local_up;
    let rotated_local_forward = quat * orbit.local_forward;

    let world_position = orbit.world_position();
    let world_up = orbit.world_quat * rotated_local_up;
    let world_forward = orbit.world_quat * rotated_local_forward;

    transform.translation = world_position;
    transform.look_to(world_forward, world_up);
}

#[allow(clippy::too_many_arguments)]
fn handle_orbit_spin(
    transform: &Transform,
    orbit: &mut Orbit,
    controller: &mut CameraController,
    inertia: &mut CameraInertia,
    mb: &Res<ButtonInput<MouseButton>>,
    mm: &mut MessageReader<MouseMotion>,
    touch_control: &Option<TouchControl>,
    is_ctrl: bool,
    is_cam_moving: bool,
    cam_st: &mut CameraStatus,
) {
    let touch_spin = touch_control
        .as_ref()
        .is_some_and(|tc| tc.gesture == navara_input::TouchGesture::Swipe);

    if !controller.enable_spin
        || ((!mb.pressed(MouseButton::Left) || is_ctrl || mb.pressed(MouseButton::Right))
            && !touch_spin)
    {
        return;
    }

    if mm.is_empty() && !touch_spin {
        return;
    }

    let world = orbit.get_default_world_quat();
    orbit.set_quat(transform, world, Vec3::ZERO, false);

    let effective_distance = controller
        .terrain_hit_distance
        .unwrap_or_else(|| surface_distance(transform, WGS84_64).meters());

    let ratio = effective_distance.abs() / controller.minimum_zoom_distance;

    let Some(spin) = rotate(mm, touch_control, controller, ratio, ratio) else {
        return;
    };
    // The spin turns the camera about the globe's center, so a tilt gesture
    // still held (two fingers) takes a new point, as after a translation.
    orbit.tilt_pivot_distance = None;

    if !is_cam_moving {
        cam_st.status.push(CameraStatusType::MoveStart);
    }

    inertia.spin(spin);
}

fn get_fixed_rotation_axis_and_pivot(
    window: &Window,
    transform: &Transform,
    frustum: &CameraFrustum,
    orbit: &mut Orbit,
) -> (Vec3, Vec3) {
    // Use fixed axis and pivot if they exist, otherwise calculate new ones
    if let (Some(fixed_axis), Some(fixed_pivot)) =
        (orbit.fixed_rotation_axis, orbit.fixed_rotation_pivot)
    {
        (fixed_axis, fixed_pivot)
    } else {
        // Calculate new fixed axis and pivot based on screen center intersection
        let center_2d = Vec2::new(window.raw_width() / 2., window.raw_height() / 2.);
        let ray = get_pick_ray_from_camera(window, transform, frustum, center_2d);
        if let Some(t) = pivot_distance(transform, WGS84_64) {
            let hit = ray.get_point(t);
            let n_xyz = WGS84_64.geodetic_surface_normal_from_vec3(vec3_to_xyz(hit));
            let n = xyz_to_vec3(n_xyz).normalize_or_zero();

            // Store the surface point as fixed pivot for all future rotations
            orbit.fixed_rotation_axis = Some(n);
            orbit.fixed_rotation_pivot = Some(hit);

            (n, hit)
        } else {
            // No intersection found, use rotation axis through Earth's core with camera up direction
            let axis = transform.up(); // Camera up direction (screen up)
            let pivot = Vec3::ZERO; // Earth's core as pivot

            orbit.fixed_rotation_axis = Some(axis);
            orbit.fixed_rotation_pivot = Some(pivot);

            (axis, pivot)
        }
    }
}

/// Compute the signed angle (in radians) to rotate `v_from` onto `v_to` around a given `axis`.
///
/// The angle is positive if the rotation from `v_from` to `v_to` follows the right-hand rule
/// around `axis`, and negative otherwise. Both input vectors and the axis are normalized
/// internally. The result is in the range [-π, π].
fn signed_angle_around(v_from: Vec3, v_to: Vec3, axis: Vec3) -> f64 {
    let from_n = v_from.normalize_or_zero();
    let to_n = v_to.normalize_or_zero();
    let ax_n = axis.normalize_or_zero();
    let s = from_n.cross(to_n).dot(ax_n);
    let c = from_n.dot(to_n).clamp(-1.0, 1.0);
    s.atan2(c)
}

fn rotate_around_axis(
    window: &Window,
    transform: &mut Transform,
    orbit: &mut Orbit,
    frustum: &CameraFrustum,
    axis: &Option<Vec3>,
    angle: &FloatType,
) {
    if angle.abs() < EPSILON6 {
        return;
    }

    // If a rotation axis is specified, rotate around that axis with the Vec3::ZERO as the pivot.
    if let Some(axis) = axis {
        let a = axis.normalize_or_zero();
        if a.length_squared() < EPSILON6 {
            return;
        }

        let rotation = Quat::from_axis_angle(a, *angle);

        transform.translation = rotation * transform.translation;
        transform.rotation = (rotation * transform.rotation).normalize();

        return;
    }

    // If no rotation axis is specified, obtain the intersection of the screen center and the ground surface as the pivot,
    // and use the surface normal at the intersection point as the rotation axis.
    let (axis, pivot_point) = get_fixed_rotation_axis_and_pivot(window, transform, frustum, orbit);
    if axis.length_squared() < EPSILON6 {
        return;
    }

    let rotation = Quat::from_axis_angle(axis, *angle);
    let old_pos = transform.translation;
    let offset = old_pos - pivot_point;

    // Check if camera is nearly on the rotation axis (singular case)
    let is_singular =
        offset.length_squared() < EPSILON6 || axis.dot(offset.normalize_or_zero()).abs() > 0.9999;

    // Update position
    transform.translation = pivot_point + rotation * offset;

    if is_singular {
        // Singular case: just rotate orientation
        transform.rotation = (rotation * transform.rotation).normalize();
    } else {
        // Normal case: look at pivot point while preserving roll
        let old_forward = (pivot_point - old_pos).normalize_or_zero();
        let old_up = transform.up();

        // Project `axis` onto the plane orthogonal to `old_forward` and normalize it.
        // (i.e. the component of `axis` perpendicular to the viewing direction,
        //      used as a stable reference "up" vector relative to the forward direction)
        let up_ref = (axis - old_forward * old_forward.dot(axis)).normalize_or_zero();
        let roll = if up_ref.length_squared() > EPSILON6 {
            signed_angle_around(up_ref, old_up, old_forward)
        } else {
            0.0
        };

        // Look at pivot with roll compensation
        let new_forward = (pivot_point - transform.translation).normalize_or_zero();
        transform.look_to(new_forward, axis);

        if roll.abs() > EPSILON6 {
            let roll_rotation = Quat::from_axis_angle(new_forward, roll);
            transform.rotation = (roll_rotation * transform.rotation).normalize();
        }
    }

    orbit.tilt_quat = transform.rotation;
}

fn get_tilt_quat_by_ray(
    window: &Window,
    transform: &Transform,
    frustum: &CameraFrustum,
    ellipsoid: Ellipsoid<f64>,
    terrain_hit_distance: Option<f64>,
    kept: &mut Option<f64>,
) -> (Vec3, Quat) {
    let center_2d = Vec2::new(window.raw_width() / 2., window.raw_height() / 2.);
    let ray = get_pick_ray_from_camera(window, transform, frustum, center_2d);
    // A drag turns around the point it took at its start, which stays on the
    // view ray at that distance: measured again, from below the surface (or
    // once the drag took the camera there) it would move.
    // Without a measured distance, the distance zoom scales with: to the
    // ellipsoid ahead, from below as far as the surface is behind or the
    // camera is deep, and when the view ray misses the globe, as far as the
    // surface is straight down.
    let distance = *kept.get_or_insert_with(|| {
        terrain_hit_distance.unwrap_or_else(|| surface_distance(transform, ellipsoid).meters())
    });
    let center = ray.get_point(distance);

    let enu_transform = east_north_up_to_fixed_frame(center, ellipsoid);

    (center, Quat::from_mat4(&enu_transform))
}

// ref: https://github.com/CesiumGS/cesium/blob/0e9a425b475cd3cfdd90f35e9cdbdda453e448d8/packages/engine/Source/Scene/ScreenSpaceCameraController.js#L2462
#[allow(clippy::too_many_arguments)]
fn handle_tilt(
    window: &Window,
    orbit: &mut Orbit,
    inertia: &mut CameraInertia,
    controller: &mut CameraController,
    mb: &Res<ButtonInput<MouseButton>>,
    mm: &mut MessageReader<MouseMotion>,
    touch_control: &Option<TouchControl>,
    fingers_held: bool,
    is_ctrl: bool,
    transform: &Transform,
    frustum: &CameraFrustum,
    is_cam_moving: bool,
    cam_st: &mut CameraStatus,
) {
    let ellipsoid = WGS84_64;

    let touch_tilt = touch_control.as_ref().is_some_and(|tc| {
        matches!(
            tc.gesture,
            navara_input::TouchGesture::DoubleSwipe | navara_input::TouchGesture::Rotate
        )
    });

    let mouse_held = (is_ctrl && mb.pressed(MouseButton::Left)) || mb.pressed(MouseButton::Right);
    // A drag or a two-finger gesture goes on through frames that bring no
    // movement (touch gestures come only past a threshold); once it ends,
    // the next one takes its own pivot.
    if !mouse_held && !fingers_held {
        orbit.tilt_pivot_distance = None;
    }

    if !controller.enable_tilt || ((!mouse_held || mm.is_empty()) && !touch_tilt) {
        return;
    }

    if orbit.default_world_quat.is_none() {
        orbit.default_world_quat = Some(orbit.world_quat);
    }

    let (center, enu_quat) = get_tilt_quat_by_ray(
        window,
        transform,
        frustum,
        ellipsoid,
        controller.terrain_hit_distance,
        &mut orbit.tilt_pivot_distance,
    );

    orbit.set_quat(transform, enu_quat, center, true);

    let Some(spin) = rotate(mm, touch_control, controller, 1., 1.) else {
        return;
    };

    if !is_cam_moving {
        cam_st.status.push(CameraStatusType::MoveStart);
    }

    inertia.spin(spin);
}

fn rotate(
    mm: &mut MessageReader<MouseMotion>,
    touch_control: &Option<TouchControl>,
    controller: &CameraController,
    ratio_x: f64,
    ratio_y: f64,
) -> Option<Vec3> {
    // Use just the latest motion
    let screen_delta = if let Some(ev) = mm.read().last() {
        Vec3::new(ev.delta.x as f64, ev.delta.y as f64, 0.0)
    } else if let Some(touch) = touch_control {
        Vec3::new(touch.delta.x, touch.delta.y, 0.0)
    } else {
        return None;
    };

    let pan_delta = Vec2::new(screen_delta.x * ratio_x, screen_delta.y * ratio_y);

    Some(Vec3::new(-pan_delta.x, -pan_delta.y, 0.0) * controller.spin_speed)
}

// Ref: https://github.com/NASA-AMMOS/3DTilesRendererJS/blob/2933415dd04f969c902a976df8c85f132409bae7/src/three/controls/GlobeControls.js#L408
#[allow(clippy::too_many_arguments)]
fn handle_zoom(
    transform: &Transform,
    orbit: &mut Orbit,
    controller: &CameraController,
    frustum: &CameraFrustum,
    inertia: &mut CameraInertia,
    mw: &mut MessageReader<MouseWheel>,
    touch_control: &Option<TouchControl>,
    is_ctrl: bool,
    is_cam_moving: bool,
    cam_st: &mut CameraStatus,
) {
    let touch_zoom = touch_control.as_ref().is_some_and(|tc| {
        matches!(
            tc.gesture,
            navara_input::TouchGesture::Pinch | navara_input::TouchGesture::Spread
        )
    });

    if !controller.enable_zoom || (mw.is_empty() && !touch_zoom) || is_ctrl {
        return;
    }

    let zoom = if let Some(ev) = mw.read().last() {
        ev.y
    } else if let Some(touch) = touch_control {
        touch.delta.x as f32
    } else {
        return;
    };

    let world = orbit.get_default_world_quat();
    orbit.set_quat(transform, world, Vec3::ZERO, false);

    let ellipsoid = surface_distance(transform, WGS84_64);
    let surface = match controller.terrain_hit_distance {
        Some(distance) => SurfaceDistance::Ahead(distance.max(0.)),
        None => ellipsoid,
    };
    let zoom = zoom as f64;
    let zoom_in = zoom * controller.zoom_speed < 0.;
    // Without collision detection zoom passes the surface: the distance
    // counts as at least its minimum, so the near-plane clearance stops
    // nothing. A zoom-out along a view ray that misses the globe (looking up,
    // toward the sky or a facade) keeps the distance as it is, so it moves
    // the camera back and down no further than with collision detection.
    let floored = zoom_in || !matches!(ellipsoid, SurfaceDistance::Down(_));
    let least = if !controller.enable_collision_detection && floored {
        PASS_THROUGH_MIN_DISTANCE
    } else {
        0.
    };
    let mut distance = surface.meters();
    if let SurfaceDistance::Ahead(_) | SurfaceDistance::Down(_) = surface
        && zoom_in
    {
        distance -= zoom_in_clearance(frustum);
    }
    let mut step = zoom_step(zoom, controller.zoom_speed, distance.max(least));
    // A zoom-out from under the surface first passes it, to as far above it
    // as the camera was below. Without collision detection it moves back as
    // far as a zoom-in moves on.
    if let SurfaceDistance::Behind(distance) = surface
        && step > 0.
        && controller.enable_collision_detection
    {
        step += 2. * distance;
    }

    if !is_cam_moving {
        cam_st.status.push(CameraStatusType::MoveStart);
    }

    inertia.zoom(step);
}

/// How near to the surface ahead a zoom-in may bring the camera: the near
/// plane, so the surface at the center of the view is never clipped.
fn zoom_in_clearance(frustum: &CameraFrustum) -> f64 {
    frustum.near
}

/// Largest fraction of the distance to the surface that one zoom input moves
/// the camera toward it, and away from it: the distance at most halves or
/// doubles, as MapLibre's `maxScalePerFrame` of 2 bounds one scroll step.
const ZOOM_IN_LIMIT: f64 = 0.5;
const ZOOM_OUT_LIMIT: f64 = 1.;

/// Without [`CameraController::enable_collision_detection`], the least
/// distance a zoom input scales with, so that near a surface the camera
/// moves on in steps of a fixed size and passes it instead of halving its
/// distance.
const PASS_THROUGH_MIN_DISTANCE: f64 = 10.;

/// A zoom input of this `|delta| * zoom_speed` (a wheel `deltaY` of 100 at the
/// default speed) moves the camera by [`ZOOM_REFERENCE_FRACTION`] of the
/// distance to the surface, either way.
const ZOOM_REFERENCE_INPUT: f64 = 60.;
const ZOOM_REFERENCE_FRACTION: f64 = 0.286_053_845_286;

/// Signed distance one zoom input of `delta` (a wheel `deltaY` or a pinch
/// step; negative zooms in) moves the camera back along its view ray, toward
/// a surface `distance` ahead when negative.
///
/// The fraction of `distance` grows linearly for small inputs and saturates
/// at the limit, with the sigmoid of MapLibre's scroll zoom
/// (`2 / (1 + exp(-x)) = 1 + tanh(x / 2)`).
// Ref: https://github.com/maplibre/maplibre-gl-js/blob/v6.20.0/src/ui/handler/scroll_zoom.ts#L315
fn zoom_step(delta: f64, zoom_speed: f64, distance: f64) -> f64 {
    let input = delta * zoom_speed;
    let limit = if input < 0. {
        ZOOM_IN_LIMIT
    } else {
        ZOOM_OUT_LIMIT
    };
    let rate = (ZOOM_REFERENCE_FRACTION / limit).atanh() / ZOOM_REFERENCE_INPUT;
    limit * (input * rate).tanh() * distance
}

/// Distance from the camera to the ellipsoid surface that zoom and drag
/// rotation scale with.
#[derive(Clone, Copy)]
enum SurfaceDistance {
    /// To the surface ahead along the view ray.
    Ahead(f64),
    /// Straight down to the surface, when the view ray misses the globe.
    Down(f64),
    /// The depth of a camera below the surface that does not look down.
    Depth(f64),
    /// From below the surface, back along the view ray to where the ray comes
    /// out through it: the distance its mirror image above would look at.
    Behind(f64),
}

impl SurfaceDistance {
    fn meters(self) -> f64 {
        match self {
            Self::Ahead(distance)
            | Self::Down(distance)
            | Self::Depth(distance)
            | Self::Behind(distance) => distance,
        }
    }
}

/// Distance along the view ray of the camera at `transform` to the point
/// rotation turns around: where the ray meets the ellipsoid, or from below
/// it, where the ray meets it again only on the far side of the globe, the
/// distance zoom scales with. `None` when the ray misses the globe.
fn pivot_distance(transform: &Transform, ellipsoid: Ellipsoid<f64>) -> Option<f64> {
    match surface_distance(transform, ellipsoid) {
        SurfaceDistance::Ahead(distance)
        | SurfaceDistance::Behind(distance)
        | SurfaceDistance::Depth(distance) => Some(distance),
        SurfaceDistance::Down(_) => None,
    }
}

/// Below the ellipsoid, the view ray behind the camera counts as coming out
/// through the surface within this many times the depth (when it rises about
/// 6 degrees or more), so one zoom input moves the camera at most 30 times
/// its depth.
const MAX_EXIT_PER_DEPTH: f64 = 10.;

fn surface_distance(transform: &Transform, ellipsoid: Ellipsoid<f64>) -> SurfaceDistance {
    let camera_pos = transform.transform_point(Vec3::ZERO);
    let camera_forward = transform.forward();

    // From inside the ellipsoid every ray meets the surface on its way out,
    // the view ray possibly on the far side of the globe.
    let height = CRS::Geocentric
        .to_lle(ellipsoid, camera_pos, 0.)
        .height
        .val();
    if height < 0. {
        let depth = -height;
        let behind = Ray {
            origin: camera_pos,
            direction: -camera_forward,
        };
        return match ray_ellipsoid_intersect(&behind, ellipsoid) {
            Some(exit) if exit <= MAX_EXIT_PER_DEPTH * depth => SurfaceDistance::Behind(exit),
            _ => SurfaceDistance::Depth(depth),
        };
    }

    let ray = Ray {
        origin: camera_pos,
        direction: camera_forward,
    };

    if let Some(distance) = ray_ellipsoid_intersect(&ray, ellipsoid) {
        return SurfaceDistance::Ahead(distance);
    }

    // If we can't find the intersection point with the camera's forward direction,
    // it means the camera's forward vector is out of ellipsoid surface.
    // In that case, we can simply use the camera's position as the direction as workaround.
    let ray = Ray {
        origin: camera_pos,
        direction: -camera_pos.normalize(),
    };

    SurfaceDistance::Down(ray_ellipsoid_intersect(&ray, ellipsoid).unwrap_or(0.))
}

fn apply_inertia(
    orbit: &mut Orbit,
    inertia: &mut CameraInertia,
    controller: &mut CameraController,
    transform: &Transform,
    duration: f32,
) {
    let turned = (orbit.horizon_quat, orbit.vertical_quat);
    apply_spin(orbit, inertia, controller, transform);
    // A tilt turns the camera around a point other than the globe center, so
    // it can take the camera below the floor, which it stops at as zoom does:
    // its pitch turn goes back, and its heading turn too only when that alone
    // still sinks.
    let sinks = |orbit: &Orbit| {
        orbit.is_tilting
            && controller.sinks_below_floor(transform.translation, orbit.world_position())
    };
    if sinks(orbit) {
        orbit.vertical_quat = turned.1;
        if sinks(orbit) {
            orbit.horizon_quat = turned.0;
        }
    }
    apply_zoom(orbit, inertia, controller, duration);
}

const MAX_SPIN_ANGLE: f64 = PI / 30.;

fn apply_spin(
    orbit: &mut Orbit,
    inertia: &mut CameraInertia,
    controller: &CameraController,
    transform: &Transform,
) {
    let t = inertia.spin_time / controller.spin_duration;
    if t > 1.0 {
        return;
    }

    let mut next = inertia.spin * (1.0 - ease_out_circ(t) as f64);

    next.y = next.y.clamp(-MAX_SPIN_ANGLE, MAX_SPIN_ANGLE);

    orbit.horizon_quat *= Quat::from_axis_angle(orbit.horizontal_rotation_axis, next.x);

    let vertical_delta = Quat::from_axis_angle(orbit.vertical_rotation_axis, next.y);

    let inverse = orbit.world_quat.inverse();

    let local_camera_forward = inverse * transform.forward();

    let next_vert_quat = orbit.vertical_quat * vertical_delta;
    let next_up = next_vert_quat * Vec3::Z;
    let next_forward = next_vert_quat * local_camera_forward;
    let next_align = next_forward.dot(next_up);

    // Restrict the vertical rotation near the poles.
    if orbit.is_tilting && next_align.abs() > 0.995 {
        let y = inertia.spin.y;
        let is_vertical_rotation_skipped =
            (next_align < 0. && y < 0.) || (next_align > 0. && y > 0.);
        if is_vertical_rotation_skipped {
            return;
        }
    }
    orbit.vertical_quat = next_vert_quat;
}

/// Moves the camera by the part of the zoom input's distance the eased
/// progress reaches by the end of this frame, so the input ends at the same
/// place at any frame rate.
fn apply_zoom(
    orbit: &mut Orbit,
    inertia: &mut CameraInertia,
    controller: &mut CameraController,
    duration: f32,
) {
    let zoom_duration = controller.zoom_inertia_duration();
    if inertia.zoom_time >= zoom_duration {
        return;
    }
    let t = ((inertia.zoom_time + duration) / zoom_duration).min(1.);
    // A duration raised during the input must not take the camera back.
    let progress = (ease_out_circ(t) as f64).max(inertia.zoom_progress);
    let step = inertia.zoom * (progress - inertia.zoom_progress);
    inertia.zoom_progress = progress;
    // The zoom's pivot is the globe center, so these lengths are radii. A
    // step's sign says nothing about them: a camera that looks up rises when
    // zooming in and sinks when zooming out.
    let next = orbit.local_position - orbit.local_forward * step;
    let (from, to) = (orbit.local_position, next);
    if to.length() >= controller.maximum_zoom_distance && to.length() > from.length() {
        return;
    }
    if controller.sinks_below_floor(from, to) {
        return;
    }
    orbit.local_position = next;
    // The surface the distance was measured to, and the point a tilt gesture
    // in progress turns around, stay on the view ray the camera moves along,
    // until a zoom without collision detection passes them.
    let left = |distance: f64| Some(distance + step).filter(|left| *left >= 0.);
    controller.terrain_hit_distance = controller.terrain_hit_distance.and_then(left);
    orbit.tilt_pivot_distance = orbit.tilt_pivot_distance.and_then(left);
}

fn needs_update(inertia: &CameraInertia, controller: &CameraController) -> bool {
    inertia.spin_time < controller.spin_duration
        || inertia.zoom_time < controller.zoom_inertia_duration()
}

fn after_inertia(
    inertia: &mut CameraInertia,
    duration: f32,
    controller: &mut CameraController,
    cam_st: &mut CameraStatus,
) {
    if inertia.spin_time < controller.spin_duration {
        inertia.spin_time += duration;

        if inertia.spin_time < controller.spin_duration {
            if !cam_st.status.contains(&CameraStatusType::MoveStart) {
                cam_st.status.push(CameraStatusType::Moving);
            }
        } else {
            cam_st.status.push(CameraStatusType::MoveEnd);
        }
    }
    if inertia.zoom_time < controller.zoom_inertia_duration() {
        inertia.zoom_time += duration;

        if inertia.zoom_time < controller.zoom_inertia_duration() {
            if !cam_st.status.contains(&CameraStatusType::MoveStart) {
                cam_st.status.push(CameraStatusType::Moving);
            }
        } else {
            cam_st.status.push(CameraStatusType::MoveEnd);
        }
    }
    if inertia.translate_time < controller.translate_duration {
        inertia.translate_time += duration;

        if inertia.translate_time < controller.translate_duration {
            if !cam_st.status.contains(&CameraStatusType::MoveStart) {
                cam_st.status.push(CameraStatusType::Moving);
            }
        } else {
            cam_st.status.push(CameraStatusType::MoveEnd);
        }
    }
}

/// Applies a camera change based on geographic position, heading, and pitch.
///
/// - `cc.position.xy`: longitude & latitude
/// - `cc.position.z`: camera height above the ground point (along normal)
/// - `cc.heading`: rotation around the local up axis (degrees)
/// - `cc.pitch`: tilt around the camera's right axis (degrees)
pub(crate) fn apply_camera_change(
    window: &Window,
    frustum: &CameraFrustum,
    transform: &mut Transform,
    orbit: &mut Orbit,
    position: &Option<Vec3>,
    orientation: &Option<CameraOrientation>,
    distance: Option<FloatType>,
) {
    let orient = orientation.unwrap_or_default();

    // Heading is inverted because positive rotation should be clockwise
    let heading = if orient.heading.is_some() {
        -orient.get_heading()
    } else {
        -get_heading(transform)
    };

    // Pitch is adjusted by +90° because we want -90° to point straight down
    let pitch = if orient.pitch.is_some() {
        orient.get_pitch() + 90.0
    } else {
        get_pitch(transform) + 90.0
    };

    let roll = if orient.roll.is_some() {
        orient.get_roll()
    } else {
        get_roll(transform)
    };

    // Reset orbit to default state before applying changes
    *orbit = Orbit::default();

    // Calculate new world position and target direction
    // This differs based on whether we have a new position or are using existing one
    // The frame axis must be the *geodetic* surface normal: the extraction
    // side (`CRS::Geocentric::to_lle`, `get_heading`/`get_pitch` via the ENU
    // frame) is geodetic, so building the frame from the geocentric direction
    // makes apply(extract(transform)) land up to ~0.2 deg / 0.33% of the
    // altitude away from the original pose (visible as a jump when a flight
    // starts from the current camera pose).
    let (world_position, target_dir) = if let Some(pos) = position {
        // Create ground point (ignoring altitude for now)
        let ground_point = Vec3::new(pos.x, pos.y, 0.0);
        // Convert geographic coordinates to world-space position
        let pivot = CRS::Geographic.to_vec3(WGS84_64, ground_point, 0.0);
        let target_dir =
            xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_vec3(vec3_to_xyz(pivot)))
                .normalize_or_zero();

        let world_quat = calculate_world_quat(target_dir, heading);

        let world_position = if let Some(dist) = distance {
            // Distance-based: place camera `dist` meters from the target along the reverse forward direction.
            // Use the full position (including altitude) as the target point so that elevated
            // targets (e.g. a mountain summit at pos.z > 0) are correctly framed.
            let target = CRS::Geographic.to_vec3(WGS84_64, *pos, 0.0);
            let (world_forward, _) = apply_orientation_changes(
                world_quat,
                orbit.local_forward,
                orbit.local_up,
                pitch,
                roll,
            );
            target - world_forward * dist.max(1.0)
        } else {
            // Altitude-based: place camera `altitude` meters above the ground
            // point along the geodetic surface normal (the exact inverse of
            // the geocentric→geodetic conversion used when reading the pose
            // back).
            let altitude = pos.z.max(1.0);
            CRS::Geographic.to_vec3(WGS84_64, Vec3::new(pos.x, pos.y, altitude), 0.0)
        };

        (world_position, target_dir)
    } else {
        // When no position provided, use existing transform position
        let mut position = transform.translation;
        if position == Vec3::ZERO {
            position = orbit.local_position; // Fallback to orbit's default position
        }
        let target_dir =
            xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_vec3(vec3_to_xyz(position)))
                .normalize_or_zero();
        (position, target_dir)
    };

    // Calculate orientation quaternion based on target direction
    let world_quat = calculate_world_quat(target_dir, heading);

    // Apply pitch and roll rotations to forward and up vectors
    let (world_forward, world_up) =
        apply_orientation_changes(world_quat, orbit.local_forward, orbit.local_up, pitch, roll);

    // Update transform with new position and orientation
    transform.translation = world_position;
    transform.look_to(world_forward, world_up);

    let (center, enu_quat) =
        get_tilt_quat_by_ray(window, transform, frustum, WGS84_64, None, &mut None);

    // Update orbit state with new quaternion
    orbit.set_quat(transform, enu_quat, center, true);
}

/// Calculates the world rotation quaternion based on target direction and heading
/// Handles special case when looking directly up/down (Z-axis)
pub(crate) fn calculate_world_quat(target_dir: Vec3, heading: f64) -> Quat {
    // Calculate right vector - special case when looking straight up/down
    let right = if target_dir.abs_diff_eq(Vec3::Z, EPSILON3)
        || target_dir.abs_diff_eq(-Vec3::Z, EPSILON3)
    {
        Vec3::X // Default right vector when looking straight up/down
    } else {
        target_dir.cross(Vec3::Z).normalize_or_zero() // Standard right vector
    };

    // Calculate up vector from right and target direction
    let up = right.cross(target_dir).normalize_or_zero();

    // Create rotation matrix from coordinate system axes
    let rot_mat = Mat3::from_cols(right, target_dir, up);

    // Default camera orientation (looking down negative Y axis)
    let default_quat = Quat::from_mat3(&Mat3::from_cols(Vec3::NEG_X, Vec3::NEG_Y, Vec3::Z));

    // Create heading rotation around target direction
    let heading_quat = Quat::from_axis_angle(target_dir, heading.to_radians());

    // Combine rotations: heading × local rotation × default orientation
    heading_quat * Quat::from_mat3(&rot_mat) * default_quat
}

/// Applies pitch and roll rotations to orientation vectors
/// Returns modified forward and up vectors
pub(crate) fn apply_orientation_changes(
    world_quat: Quat,
    local_forward: Vec3,
    local_up: Vec3,
    pitch: f64,
    roll: f64,
) -> (Vec3, Vec3) {
    // Transform local vectors to world space
    let mut world_up = world_quat * local_up;
    let mut world_forward = world_quat * local_forward;

    // Calculate camera right vector for pitch rotation
    let camera_right = world_forward.cross(world_up).normalize_or_zero();

    // Apply pitch rotation (tilt up/down around right axis)
    let pitch_quat = Quat::from_axis_angle(camera_right, pitch.to_radians());
    world_forward = pitch_quat * world_forward;
    world_up = pitch_quat * world_up;

    // Apply roll rotation (tilt side-to-side around forward axis)
    let roll_quat = Quat::from_axis_angle(world_forward, roll.to_radians());
    world_up = roll_quat * world_up;

    (world_forward, world_up)
}

fn handle_camera_translate(
    transform: &mut Transform,
    orbit: &mut Orbit,
    inertia: &mut CameraInertia,
    amount: &f64,
    direction: &CamDirType,
) -> bool {
    if *amount < EPSILON6 {
        return false;
    }

    // Get the camera's local forward, right, and up directions
    let forward = transform.forward();
    let right = transform.right();
    let up = transform.up();

    // Determine the movement direction vector based on the input direction
    let dir_vec = match direction {
        CamDirType::Standard(CameraDirection::Forward) => forward,
        CamDirType::Standard(CameraDirection::Backward) => -forward,
        CamDirType::Standard(CameraDirection::Right) => right,
        CamDirType::Standard(CameraDirection::Left) => -right,
        CamDirType::Standard(CameraDirection::Up) => up,
        CamDirType::Standard(CameraDirection::Down) => -up,
        CamDirType::Custom(dir) => dir.normalize_or_zero(),
    };

    // Move the camera by the specified amount in the chosen direction
    inertia.translate(dir_vec * amount);

    // Reapply the orbit rotation to maintain a consistent view orientation
    let world = orbit.get_default_world_quat();
    orbit.set_quat(transform, world, Vec3::ZERO, false);

    true
}

fn apply_camera_translate(
    transform: &mut Transform,
    inertia: &mut CameraInertia,
    controller: &CameraController,
) {
    let t = inertia.translate_time / controller.translate_duration;
    if t > 1. {
        return;
    }
    let next_trans = inertia.translate * (1. - ease_out_circ(t) as f64);
    let next = transform.translation + next_trans;
    let length = next.length();
    if length >= controller.maximum_zoom_distance {
        return;
    }
    if controller.sinks_below_floor(transform.translation, next) {
        return;
    }
    transform.translation = next;
}

// TODO: Always spin around `target`. It should be reset by `look_at(center)`.
pub(crate) fn apply_look_at(
    transform: &mut Transform,
    orbit: &mut Orbit,
    target: &Vec3,
    offset: &Vec3,
) {
    let ellipsoid = WGS84_64;
    let world_target = CRS::Geographic.to_vec3(ellipsoid, *target, 0.0);

    let enu_transform = east_north_up_to_fixed_frame(world_target, ellipsoid);
    let offset_world = (enu_transform * offset.extend(0.0)).truncate();

    let camera_position = world_target + offset_world;

    let forward = (world_target - camera_position).normalize();
    let mut up = (enu_transform * Vec3::Z.extend(0.0)).truncate().normalize();

    // Handle edge case where forward and up vectors are colinear (or nearly so)
    if forward
        .dot(up)
        .clamp(-1.0, 1.0)
        .abs()
        .equal_diff_epsilon(1.0, EPSILON6)
    {
        up = (enu_transform * Vec3::Y.extend(0.0)).truncate().normalize();
    }

    transform.translation = camera_position;
    transform.look_to(forward, up);

    orbit.set_quat(
        transform,
        Quat::from_mat4(&enu_transform),
        world_target,
        true,
    );
}

#[allow(clippy::type_complexity)]
pub fn update_frustum(
    mut events: ResMut<EventStore>,
    mut query: Query<
        (Entity, &mut CameraFrustum, &Transform, &CameraController),
        Or<(Added<Transform>, Changed<Transform>)>,
    >,
) {
    for (e, mut frustum, transform, controller) in query.iter_mut() {
        if controller.auto_adjust_near_far {
            let distance = transform.translation.length();
            if frustum.adjust_near_far(distance) {
                events.camera_frustum_updated = Some(e);
            }
        }

        frustum.update_sse_denominator();
        frustum.update_planes(transform);
    }
}

#[cfg(test)]
mod test {
    mod exploration;

    use bevy_ecs::{schedule::IntoScheduleConfigs, world::Mut};

    use super::*;
    use crate::CameraFrustum;

    /// A zoom step that would take the camera below `minimum_zoom_distance`
    /// is refused, unless the exaggeration sank the surface below it.
    #[test]
    fn zoom_reaches_terrain_sunk_below_the_minimum_distance() {
        let start = navara_core::WGS84_B_64 + 100.;
        let zoom_in = |surface_floor: f64| {
            let mut controller = CameraController {
                surface_floor,
                ..Default::default()
            };
            let mut orbit = Orbit {
                local_position: Vec3::new(start, 0., 0.),
                local_forward: Vec3::NEG_X,
                ..Default::default()
            };
            let mut inertia = CameraInertia::default();
            inertia.zoom(-1000.);
            let duration = controller.zoom_duration;
            apply_zoom(&mut orbit, &mut inertia, &mut controller, duration);
            orbit.local_position.x
        };

        assert_eq!(zoom_in(0.), start);
        assert_eq!(zoom_in(-8000.), start - 1000.);
    }

    /// A camera left below a raised floor can translate outward but not
    /// further in.
    #[test]
    fn translate_moves_out_from_below_the_floor() {
        let start = navara_core::WGS84_B_64 - 1000.;
        let controller = CameraController::default();
        let translate = |by: f64| {
            let mut transform = Transform::from_translation(Vec3::new(start, 0., 0.));
            let mut inertia = CameraInertia::default();
            inertia.translate(Vec3::new(by, 0., 0.));
            apply_camera_translate(&mut transform, &mut inertia, &controller);
            transform.translation.x
        };

        assert_eq!(translate(-100.), start);
        assert_eq!(translate(100.), start + 100.);
    }

    /// A flight's first sample is the reconstruction of the extracted current
    /// pose (transform -> lle + heading/pitch/roll -> apply_camera_change).
    /// The reconstruction must be the inverse of the extraction, or the
    /// camera visibly jumps when a flight starts.
    #[test]
    fn camera_pose_reconstruction_inverts_extraction() {
        let window = Window {
            width: 1600.,
            height: 900.,
            pixel_ratio: 1.,
        };
        let frustum_transform = Transform::default();
        let frustum = CameraFrustum::new(
            &frustum_transform,
            1.,
            1e6,
            Angle::new(50.).rad().val(),
            16. / 9.,
        );

        for (lng, lat, height, heading, pitch) in [
            (139.7671_f64, 35.6812_f64, 1000.0_f64, 0.0_f64, -60.0_f64),
            (139.7671, 35.6812, 1000.0, 45.0, -30.0),
            (-122.4, 37.7, 3200.0, 0.0, -60.0),
            (139.7, 35.6, 300_000.0, 20.0, -85.0),
            (0.0, 0.0, 5000.0, 0.0, -90.0),
        ] {
            // Build the "current" camera pose the same way setCamera does.
            let mut transform = Transform::default();
            let mut orbit = Orbit::default();
            apply_camera_change(
                &window,
                &frustum,
                &mut transform,
                &mut orbit,
                &Some(Vec3::new(lng, lat, height)),
                &Some(CameraOrientation {
                    pitch: Some(pitch),
                    heading: Some(heading),
                    roll: Some(0.0),
                }),
                None,
            );

            // Extract start options exactly like CameraFlight::fly_to.
            let lle = navara_core::CRS::Geocentric
                .to_lle(WGS84_64, transform.translation, 0.0)
                .deg();
            let ext_heading = get_heading(&transform);
            let ext_pitch = get_pitch(&transform);
            let ext_roll = get_roll(&transform);

            // Reconstruct like the per-frame flight apply.
            let mut re_transform = Transform::default();
            let mut re_orbit = Orbit::default();
            apply_camera_change(
                &window,
                &frustum,
                &mut re_transform,
                &mut re_orbit,
                &Some(Vec3::new(lle.lng.val(), lle.lat.val(), lle.height.val())),
                &Some(CameraOrientation {
                    pitch: Some(ext_pitch),
                    heading: Some(ext_heading),
                    roll: Some(ext_roll),
                }),
                None,
            );

            let pos_err = (re_transform.translation - transform.translation).length();
            let fwd_err = re_transform
                .forward()
                .angle_between(transform.forward())
                .to_degrees();
            assert!(
                pos_err < 0.01,
                "pose ({lng}, {lat}, {height}) reconstructed {pos_err} m away"
            );
            assert!(
                fwd_err < 0.05,
                "pose ({lng}, {lat}, {height}) reconstructed {fwd_err} deg off"
            );
        }
    }
    /// Runs one `CameraEvent` through `process_camera_event` against a camera
    /// resting over Tokyo and returns the statuses it reported.
    ///
    /// These statuses are the engine's half of the public `move` / `moveend`
    /// contract -- the TypeScript side only translates them -- so the mapping
    /// from each camera operation to its status needs covering here, not just
    /// in the TS tests that inject statuses directly.
    fn statuses_for(ce: &CameraEvent, is_cam_moving: bool) -> Vec<CameraStatusType> {
        let window = Window {
            width: 1600.,
            height: 900.,
            pixel_ratio: 1.,
        };
        let frustum_transform = Transform::default();
        let frustum = CameraFrustum::new(
            &frustum_transform,
            1.,
            1e6,
            Angle::new(50.).rad().val(),
            16. / 9.,
        );

        let mut transform = Transform::default();
        let mut orbit = Orbit::default();
        let mut inertia = CameraInertia::default();
        let mut flight = CameraFlight::default();
        let mut cam_st = CameraStatus::default();
        let mut controller = CameraController::default();

        // Put the camera somewhere real first; a flight extracts its start pose
        // from the transform, and the origin is degenerate.
        apply_camera_change(
            &window,
            &frustum,
            &mut transform,
            &mut orbit,
            &Some(Vec3::new(139.7671, 35.6812, 1000.0)),
            &Some(CameraOrientation::default()),
            None,
        );

        process_camera_event(
            &window,
            ce,
            &mut transform,
            &mut orbit,
            &mut inertia,
            &frustum,
            &mut flight,
            &mut cam_st,
            &mut controller,
            is_cam_moving,
        );

        cam_st.status
    }

    fn fly_to(duration: Option<FloatType>) -> CameraEvent {
        CameraEvent::FlyTo {
            position: Some(Vec3::new(135.5023, 34.6937, 2000.0)),
            orientation: Some(CameraOrientation::default()),
            duration,
            max_height: None,
            distance: None,
            easing: None,
            id: 1,
        }
    }

    #[test]
    fn set_camera_reports_change() {
        assert_eq!(
            statuses_for(
                &CameraEvent::Change {
                    position: Some(Vec3::new(135.5023, 34.6937, 2000.0)),
                    orientation: Some(CameraOrientation::default()),
                    distance: None,
                },
                false,
            ),
            vec![CameraStatusType::Change],
        );
    }

    /// A zero-duration flight jumps straight to the end pose, so it must report
    /// `Change` exactly like `setCamera` -- reporting `MoveEnd` instead would
    /// silently drop the `move` event for `flyTo({ duration: 0 })`.
    #[test]
    fn zero_duration_flight_reports_change_like_set_camera() {
        assert_eq!(
            statuses_for(&fly_to(Some(0.)), false),
            vec![CameraStatusType::Change],
        );
    }

    #[test]
    fn animated_flight_opens_a_movement() {
        assert_eq!(
            statuses_for(&fly_to(Some(1500.)), false),
            vec![CameraStatusType::MoveStart],
        );
        // Already moving: the movement is continuing, not opening.
        assert_eq!(
            statuses_for(&fly_to(Some(1500.)), true),
            vec![CameraStatusType::Moving],
        );
    }

    #[test]
    fn look_at_and_rotate_report_their_own_status() {
        assert_eq!(
            statuses_for(
                &CameraEvent::LookAt {
                    target: Vec3::new(139.7454, 35.6586, 0.0),
                    offset: Vec3::new(0.0, -2000.0, 1500.0),
                },
                false,
            ),
            vec![CameraStatusType::LookAt],
        );
        assert_eq!(
            statuses_for(
                &CameraEvent::RotateAroundAxis {
                    axis: None,
                    angle: 0.1,
                },
                false,
            ),
            vec![CameraStatusType::Rotate],
        );
    }

    /// WGS84 radii (EPSG:7030), kept apart from the engine's constants so
    /// the distances below do not share code with the zoom they check.
    const WGS84_A: f64 = 6_378_137.0;
    const WGS84_B: f64 = 6_356_752.314_245_179;

    /// Distances along `origin + t * dir` (`dir` a unit vector) at which the
    /// line meets the WGS84 ellipsoid, nearer first; `None` when it misses.
    fn line_ellipsoid_crossings(origin: Vec3, dir: Vec3) -> Option<(f64, f64)> {
        line_raised_ellipsoid_crossings(origin, dir, 0.)
    }

    /// [`line_ellipsoid_crossings`] for the ellipsoid with its radii grown by
    /// `height`, a surface about `height` meters above the WGS84 one.
    fn line_raised_ellipsoid_crossings(origin: Vec3, dir: Vec3, height: f64) -> Option<(f64, f64)> {
        let radii = Vec3::new(WGS84_A + height, WGS84_A + height, WGS84_B + height);
        let (o, d) = (origin / radii, dir / radii);
        let (a, b, c) = (d.dot(d), 2. * o.dot(d), o.dot(o) - 1.);
        let discriminant = b * b - 4. * a * c;
        (discriminant >= 0.).then(|| {
            let root = discriminant.sqrt();
            ((-b - root) / (2. * a), (-b + root) / (2. * a))
        })
    }

    /// [`line_ellipsoid_crossings`] of a line that meets the ellipsoid.
    fn line_ellipsoid_roots(origin: Vec3, dir: Vec3) -> (f64, f64) {
        line_ellipsoid_crossings(origin, dir).expect("the line misses the ellipsoid")
    }

    /// Distance along the view ray of `camera` to the ellipsoid ahead, when
    /// the ray meets it from above.
    fn view_ray_hit(camera: &Transform) -> Option<f64> {
        line_ellipsoid_crossings(camera.translation, camera.forward())
            .map(|(near, _)| near)
            .filter(|near| *near > 0.)
    }

    /// Distance from `camera` straight down to the ellipsoid, from above it.
    fn distance_down(camera: &Transform) -> f64 {
        let (near, _) = line_ellipsoid_roots(camera.translation, -camera.translation.normalize());
        assert!(near > 0., "the camera is not above the surface");
        near
    }

    /// Distance along the view ray from the camera to the ellipsoid surface
    /// it looks at.
    fn distance_along_view(camera: &Transform) -> f64 {
        let (near, _) = line_ellipsoid_roots(camera.translation, camera.forward());
        assert!(near > 0., "the camera is not above the surface it looks at");
        near
    }

    /// The camera system driven frame by frame, as `ThreeView` drives it.
    struct ZoomRig {
        app: bevy_app::App,
        now: f64,
    }

    impl ZoomRig {
        /// The initial camera of the `styling/geojson-large-draped-polygon`
        /// example, `height` meters above Tokyo Bay.
        fn over_tokyo_bay(height: f64) -> Self {
            Self::over_tokyo_bay_at(height, -41.)
        }

        /// The same place and heading at `pitch`.
        fn over_tokyo_bay_at(height: f64, pitch: f64) -> Self {
            Self::with_camera(CameraEvent::Change {
                position: Some(Vec3::new(139.841, 35.5718, height)),
                orientation: Some(CameraOrientation {
                    heading: Some(-70.),
                    pitch: Some(pitch),
                    roll: Some(0.),
                }),
                distance: None,
            })
        }

        /// The same place, from `depth` meters below the ellipsoid at
        /// `pitch` (a camera `distance` from a target under the surface).
        fn under_tokyo_bay(depth: f64, pitch: f64) -> Self {
            let distance = 1000.;
            let target_height = -depth + distance * pitch.to_radians().sin();
            Self::with_camera(CameraEvent::Change {
                position: Some(Vec3::new(139.841, 35.5718, target_height)),
                orientation: Some(CameraOrientation {
                    heading: Some(-70.),
                    pitch: Some(pitch),
                    roll: Some(0.),
                }),
                distance: Some(distance),
            })
        }

        fn with_camera(camera: CameraEvent) -> Self {
            let mut app = bevy_app::App::new();
            app.insert_resource(Window {
                width: 1280.,
                height: 720.,
                pixel_ratio: 1.,
            })
            .init_resource::<FrameManager>()
            .init_resource::<EventStore>()
            .init_resource::<ButtonInput<MouseButton>>()
            .init_resource::<ButtonInput<KeyCode>>()
            .init_resource::<FitBoundsTargets>()
            .add_message::<MouseMotion>()
            .add_message::<MouseWheel>()
            .add_message::<TouchControl>()
            .add_message::<CameraEvent>()
            .add_systems(bevy_app::Startup, startup)
            .add_systems(bevy_app::Update, (update, update_frustum).chain());
            let mut rig = Self { app, now: 0. };
            rig.frame(1000. / 60.);
            rig.app.world_mut().write_message(camera);
            rig.frame(1000. / 60.);
            rig
        }

        fn frame(&mut self, dt: f64) {
            self.now += dt;
            self.app
                .world_mut()
                .resource_mut::<FrameManager>()
                .set_updated_at(self.now);
            self.app.update();
        }

        fn camera(&mut self) -> Transform {
            let mut cameras = self.app.world_mut().query::<(&Transform, &CameraMarker)>();
            *cameras.single(self.app.world()).expect("one camera").0
        }

        fn controller(&mut self) -> Mut<'_, CameraController> {
            let mut controllers = self.app.world_mut().query::<&mut CameraController>();
            controllers
                .single_mut(self.app.world_mut())
                .expect("one camera")
        }

        /// The distance the frontend sends with the next wheel event, mouse
        /// down or touch start; `current` when measured at the present pose.
        fn set_terrain_distance(&mut self, distance: Option<f64>, current: bool) {
            let camera = self.camera();
            self.controller()
                .set_terrain_distance(distance, current, &camera);
        }

        fn near(&mut self) -> f64 {
            let mut frustums = self.app.world_mut().query::<&CameraFrustum>();
            frustums.single(self.app.world()).expect("one camera").near
        }

        fn touch(&mut self, gesture: navara_input::TouchGesture, delta: navara_math::Vec2) {
            self.app
                .world_mut()
                .write_message(TouchControl { gesture, delta });
            self.frame(1000. / 60.);
        }

        fn statuses(&mut self) -> Vec<CameraStatusType> {
            let mut statuses = self.app.world_mut().query::<&CameraStatus>();
            statuses
                .single(self.app.world())
                .expect("one camera")
                .status
                .clone()
        }

        fn send_wheel(&mut self, delta_y: f32) {
            self.app.world_mut().write_message(MouseWheel {
                unit: bevy_input::mouse::MouseScrollUnit::Pixel,
                x: 0.,
                y: delta_y,
                window: Entity::PLACEHOLDER,
                phase: bevy_input::touch::TouchPhase::Moved,
            });
        }

        /// Plays one wheel event of `delta_y` at `fps` until its inertia has
        /// ended, and returns the camera before and after.
        fn wheel(&mut self, delta_y: f32, fps: f64) -> (Transform, Transform) {
            let before = self.camera();
            self.send_wheel(delta_y);
            // Three times the default 100 ms inertia.
            for _ in 0..(0.3 * fps).ceil() as usize {
                self.frame(1000. / fps);
            }
            (before, self.camera())
        }

        /// Drags with the left button by `dx` pixels in one frame and returns
        /// the rotation the drag starts.
        fn drag(&mut self, dx: f32) -> Vec3 {
            self.app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>()
                .press(MouseButton::Left);
            self.app.world_mut().write_message(MouseMotion {
                delta: [dx, 0.].into(),
            });
            self.frame(1000. / 60.);
            let mut inertias = self.app.world_mut().query::<&CameraInertia>();
            inertias.single(self.app.world()).expect("one camera").spin
        }

        /// Tilts with a right-button drag of `dy` pixels a frame for `frames`
        /// frames, lets the inertia end and returns how far the camera moved.
        fn tilt(&mut self, dy: f32, frames: usize) -> f64 {
            let before = self.camera().translation;
            self.app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>()
                .press(MouseButton::Right);
            for _ in 0..frames {
                self.app.world_mut().write_message(MouseMotion {
                    delta: [0., dy].into(),
                });
                self.frame(1000. / 60.);
            }
            self.app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>()
                .release(MouseButton::Right);
            // The default 500 ms spin inertia.
            for _ in 0..40 {
                self.frame(1000. / 60.);
            }
            (self.camera().translation - before).length()
        }

        /// Rotates the camera around the point at the center of the view
        /// (`rotateAroundAxis` without an axis) and returns how far it moved.
        fn rotate_around_center(&mut self, angle: f64) -> f64 {
            let before = self.camera().translation;
            self.app
                .world_mut()
                .write_message(CameraEvent::RotateAroundAxis { axis: None, angle });
            self.frame(1000. / 60.);
            (self.camera().translation - before).length()
        }
    }

    /// Whether `point` lies outside the WGS84 ellipsoid.
    fn above_ellipsoid(point: Vec3) -> bool {
        let p = point / Vec3::new(WGS84_A, WGS84_A, WGS84_B);
        p.dot(p) > 1.
    }

    /// How far the camera moved along its view ray, toward what it looks at.
    fn moved_forward(before: &Transform, after: &Transform) -> f64 {
        (after.translation - before.translation).dot(before.forward())
    }

    /// One wheel event, however large its delta, moves the camera at most
    /// half way to the surface its view ray hits, as MapLibre scales the
    /// distance by at most `maxScalePerFrame` = 2 per step; the largest
    /// deltas come within 1% of that bound.
    ///
    /// standard: maplibre-gl-js v6.20.0 src/ui/handler/scroll_zoom.ts:315
    /// ref: https://github.com/maplibre/maplibre-gl-js/blob/v6.20.0/src/ui/handler/scroll_zoom.ts#L315
    #[test]
    fn one_wheel_zoom_in_stops_half_way_to_the_surface() {
        for delta_y in [-100., -300., -500., -1000., -10_000., -1e7] {
            let mut rig = ZoomRig::over_tokyo_bay(9500.);
            let (before, after) = rig.wheel(delta_y, 60.);
            let distance = distance_along_view(&before);
            let moved = moved_forward(&before, &after);
            assert!(
                moved > 0. && moved <= distance / 2. + 1e-6,
                "deltaY {delta_y}: moved {moved} m toward a surface {distance} m away"
            );
            assert!(distance_along_view(&after) >= distance / 2. - 1e-6);
            if delta_y <= -10_000. {
                assert!(
                    moved >= 0.99 * distance / 2.,
                    "deltaY {delta_y}: moved only {moved} m toward a surface {distance} m away"
                );
            }
        }
    }

    /// The same bound holds for the terrain distance the frontend measured
    /// in front of the camera.
    ///
    /// standard: maplibre-gl-js v6.20.0 src/ui/handler/scroll_zoom.ts:315
    /// ref: https://github.com/maplibre/maplibre-gl-js/blob/v6.20.0/src/ui/handler/scroll_zoom.ts#L315
    #[test]
    fn one_wheel_zoom_in_stops_half_way_to_the_terrain() {
        for delta_y in [-1000., -10_000.] {
            let mut rig = ZoomRig::over_tokyo_bay(9500.);
            let terrain = 0.6 * distance_along_view(&rig.camera());
            rig.set_terrain_distance(Some(terrain), true);
            let (before, after) = rig.wheel(delta_y, 60.);
            let moved = moved_forward(&before, &after);
            assert!(
                moved > 0. && moved <= terrain / 2. + 1e-6,
                "deltaY {delta_y}: moved {moved} m toward terrain {terrain} m away"
            );
        }
    }

    /// One wheel event at most doubles the distance to the surface; the
    /// largest deltas come within 1% of that bound.
    ///
    /// standard: maplibre-gl-js v6.20.0 src/ui/handler/scroll_zoom.ts:315-319
    /// ref: https://github.com/maplibre/maplibre-gl-js/blob/v6.20.0/src/ui/handler/scroll_zoom.ts#L315-L319
    #[test]
    fn one_wheel_zoom_out_at_most_doubles_the_distance() {
        for delta_y in [100., 1000., 10_000., 1e7] {
            let mut rig = ZoomRig::over_tokyo_bay(9500.);
            let (before, after) = rig.wheel(delta_y, 60.);
            let distance = distance_along_view(&before);
            let moved = -moved_forward(&before, &after);
            assert!(
                moved > 0. && moved <= distance + 1e-6,
                "deltaY {delta_y}: moved {moved} m back from a surface {distance} m away"
            );
            if delta_y >= 10_000. {
                assert!(
                    moved >= 0.99 * distance,
                    "deltaY {delta_y}: moved only {moved} m back from a surface {distance} m away"
                );
            }
        }
    }

    /// Where one wheel event leaves the camera does not depend on how many
    /// frames its inertia is drawn in.
    #[test]
    fn one_wheel_zoom_ends_at_the_same_place_at_any_frame_rate() {
        for delta_y in [-100., 100., -1000.] {
            let end = |fps: f64| {
                let mut rig = ZoomRig::over_tokyo_bay(9500.);
                rig.wheel(delta_y, fps).1.translation
            };
            let at_60 = end(60.);
            for fps in [30., 120., 144.] {
                let apart = (end(fps) - at_60).length();
                assert!(
                    apart < 1e-3,
                    "deltaY {delta_y}: {fps} fps ends {apart} m from 60 fps"
                );
            }
        }
    }

    /// A wheel event of +-100 at 60 fps and the default `zoomSpeed` moves the
    /// camera the fraction of the distance to the surface it moved before
    /// the step was bounded. That step (1134ecc1) was
    /// `deltaY * zoomSpeed * 0.0025 * distance`, moved again on every frame
    /// of the 100 ms inertia scaled by `1 - ease_out_circ(t)`.
    #[test]
    fn a_wheel_notch_moves_as_far_as_before_the_bound() {
        let ease_out_circ = |t: f64| (1. - (t - 1.) * (t - 1.)).sqrt();
        let frame = 1000. / 60.;
        let before_the_bound: f64 = (0..)
            .map(|k| k as f64 * frame / 100.)
            .take_while(|t| *t < 1.)
            .map(|t| (1. - ease_out_circ(t)) * 100. * 0.6 * 0.0025)
            .sum();
        for delta_y in [-100., 100.] {
            let mut rig = ZoomRig::over_tokyo_bay(9500.);
            let (before, after) = rig.wheel(delta_y, 60.);
            let fraction = moved_forward(&before, &after).abs() / distance_along_view(&before);
            assert!(
                (fraction / before_the_bound - 1.).abs() < 1e-4,
                "deltaY {delta_y}: moved {fraction} of the distance, {before_the_bound} before"
            );
        }
    }

    /// From below the ellipsoid, one zoom-out of any size brings a camera
    /// that looks down out through the surface, moving at most three times
    /// the distance back along its view ray to the surface; a zoom-in moves
    /// it at most half that distance on.
    #[test]
    fn one_zoom_out_brings_the_camera_up_from_below_the_surface() {
        for depth in [2000., 1.] {
            for delta_y in [1., 100., 10_000.] {
                let mut rig = ZoomRig::under_tokyo_bay(depth, -41.);
                let before = rig.camera();
                let (behind, ahead) = line_ellipsoid_roots(before.translation, before.forward());
                assert!(behind < 0. && ahead > 0., "the camera is not below");
                let (_, after) = rig.wheel(delta_y, 60.);
                let moved = -moved_forward(&before, &after);
                assert!(
                    above_ellipsoid(after.translation) && moved <= -3. * behind + 1e-6,
                    "{depth} m below, deltaY {delta_y}: moved {moved} m back, the surface is {} m behind",
                    -behind
                );
            }
            let mut rig = ZoomRig::under_tokyo_bay(depth, -41.);
            let (before, after) = rig.wheel(-10_000., 60.);
            let (behind, _) = line_ellipsoid_roots(before.translation, before.forward());
            let moved = moved_forward(&before, &after);
            assert!(
                moved > 0. && moved <= -behind / 2. + 1e-6,
                "{depth} m below, zoom-in moved {moved} m on"
            );
        }
    }

    /// From below the ellipsoid looking level or up, the view ray behind
    /// the camera does not come out near it: one zoom input moves the camera
    /// at most its depth.
    #[test]
    fn zoom_from_below_looking_up_moves_at_most_the_depth() {
        for pitch in [0., 20.] {
            for delta_y in [10_000., -10_000.] {
                let depth = 2000.;
                let mut rig = ZoomRig::under_tokyo_bay(depth, pitch);
                let (before, after) = rig.wheel(delta_y, 60.);
                let moved = (after.translation - before.translation).length();
                assert!(
                    moved > 0. && moved <= depth,
                    "pitch {pitch}, deltaY {delta_y}: moved {moved} m from {depth} m below"
                );
            }
        }
    }

    /// A drag from below the ellipsoid turns the camera by the same angle as
    /// the same drag from its mirror image above the surface.
    #[test]
    fn a_drag_from_below_the_surface_turns_like_its_mirror_above() {
        let above = ZoomRig::over_tokyo_bay(2000.).drag(20.).x;
        let below = ZoomRig::under_tokyo_bay(2000., -41.).drag(20.).x;
        assert!(
            above != 0. && (below / above - 1.).abs() < 0.01,
            "a drag turns the camera {below} rad from below, {above} rad from above"
        );
    }

    /// A tilt drag turns the camera around the point it took at its start,
    /// above the ellipsoid or below it, either way and over many frames: the
    /// camera stays at the same distance from that point. Below the
    /// ellipsoid the point is at the distance zoom scales with, not where the
    /// view ray leaves the globe on its far side, so a drag toward straight
    /// down moves the camera as far as from its mirror image above.
    #[test]
    fn a_tilt_from_below_the_surface_turns_around_a_fixed_point() {
        for depth in [30., 2000.] {
            type Start = fn(f64) -> ZoomRig;
            type Measure = fn(&Transform) -> f64;
            let starts: [(&str, Start, Measure); 2] = [
                ("above", ZoomRig::over_tokyo_bay, distance_along_view),
                (
                    "below",
                    |d| ZoomRig::under_tokyo_bay(d, -41.),
                    distance_behind,
                ),
            ];
            for (name, start, pivot_distance) in starts {
                for dy in [5., -5.] {
                    let mut rig = start(depth);
                    let camera = rig.camera();
                    let radius = pivot_distance(&camera);
                    let pivot = camera.translation + camera.forward() * radius;
                    rig.app
                        .world_mut()
                        .resource_mut::<ButtonInput<MouseButton>>()
                        .press(MouseButton::Right);
                    for frame in 1..=60 {
                        rig.app.world_mut().write_message(MouseMotion {
                            delta: [0., dy].into(),
                        });
                        rig.frame(1000. / 60.);
                        let off = (rig.camera().translation - pivot).length() / radius - 1.;
                        assert!(
                            off.abs() < 1e-6,
                            "{depth} m {name}, dy {dy}, frame {frame}: {off} of the radius off the pivot sphere"
                        );
                    }
                }
            }
            let above = ZoomRig::over_tokyo_bay(depth).tilt(5., 60);
            let below = ZoomRig::under_tokyo_bay(depth, -41.).tilt(5., 60);
            assert!(
                above > 0. && (below / above - 1.).abs() < 0.01,
                "{depth} m: a tilt moved the camera {below} m from below, {above} m from above"
            );
        }
    }

    /// A tilt drag after a zoom turns around the point at its own distance,
    /// not at the distance the drag before it kept.
    #[test]
    fn a_new_tilt_drag_takes_its_own_pivot() {
        let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
        rig.tilt(5., 10);
        rig.wheel(-100., 60.);
        let camera = rig.camera();
        let radius = distance_behind(&camera);
        let pivot = camera.translation + camera.forward() * radius;
        let moved = rig.tilt(-5., 10);
        let off = (rig.camera().translation - pivot).length() / radius - 1.;
        assert!(
            moved > 0. && off.abs() < 1e-6,
            "moved {moved} m, {off} of the radius off the new pivot sphere"
        );
    }

    /// Ctrl with the left button held tilts the camera; Ctrl alone, with the
    /// mouse moving and no button held, leaves the camera where it is.
    #[test]
    fn ctrl_tilts_only_with_the_left_button() {
        let mut rig = ZoomRig::over_tokyo_bay(9500.);
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::ControlLeft);
        let mouse = |rig: &mut ZoomRig, left: bool| {
            if left {
                rig.app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>()
                    .press(MouseButton::Left);
            }
            for _ in 0..10 {
                rig.app.world_mut().write_message(MouseMotion {
                    delta: [0., 5.].into(),
                });
                rig.frame(1000. / 60.);
            }
            rig.app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>()
                .release(MouseButton::Left);
            // The default 500 ms spin inertia.
            for _ in 0..40 {
                rig.frame(1000. / 60.);
            }
            rig.camera()
        };
        let start = rig.camera();
        let unheld = mouse(&mut rig, false);
        assert!(
            unheld.translation == start.translation && unheld.rotation == start.rotation,
            "Ctrl alone moved the camera {} m",
            (unheld.translation - start.translation).length()
        );
        let tilted = mouse(&mut rig, true);
        let pitch = get_pitch(&tilted) - get_pitch(&start);
        assert!(
            pitch.abs() > 1e-3,
            "Ctrl with the left button tilted {pitch}"
        );
    }

    /// How far `point` lies off the view ray of `camera`, as a fraction of
    /// `reference`: the point's distance when the gesture took it, so the
    /// rounding of the camera pose counts alike near the point and far
    /// from it.
    fn off_view_ray(camera: &Transform, point: Vec3, reference: f64) -> f64 {
        let to_point = point - camera.translation;
        let along = to_point.dot(camera.forward());
        (to_point - camera.forward() * along).length() / reference
    }

    /// A two-finger tilt turns around the point it took at its start through
    /// frames that bring no gesture (touch gestures come only past a
    /// threshold) and through a pinch frame, which zooms along the view ray:
    /// that point stays on the view ray.
    #[test]
    fn a_touch_tilt_keeps_its_pivot_through_frames_without_a_gesture() {
        for depth in [30., 2000.] {
            let mut rig = ZoomRig::under_tokyo_bay(depth, -41.);
            rig.app.add_plugins(navara_input::InputPlugin);
            let camera = rig.camera();
            let radius = distance_behind(&camera);
            let pivot = camera.translation + camera.forward() * radius;
            let pitch = get_pitch(&camera);
            let mut fingers = [Vec2::new(600., 400.), Vec2::new(700., 400.)];
            let touch = |rig: &mut ZoomRig, state, fingers: &[Vec2; 2]| {
                for (id, position) in fingers.iter().enumerate() {
                    rig.app.world_mut().write_message(navara_input::TouchInput {
                        state,
                        position: *position,
                        id: id as i32,
                    });
                }
            };
            touch(&mut rig, navara_input::TouchState::Start, &fingers);
            rig.frame(1000. / 60.);
            for frame in 1..=30 {
                if frame == 15 {
                    // Fingers apart: a spread, which zooms in.
                    fingers[0].x -= 10.;
                    fingers[1].x += 10.;
                    touch(&mut rig, navara_input::TouchState::Move, &fingers);
                } else if frame % 2 == 0 {
                    for finger in &mut fingers {
                        finger.y -= 20.;
                    }
                    touch(&mut rig, navara_input::TouchState::Move, &fingers);
                }
                rig.frame(1000. / 60.);
                let off = off_view_ray(&rig.camera(), pivot, radius);
                assert!(
                    off.abs() < 1e-6,
                    "{depth} m, frame {frame}: the pivot is {off} of its distance off the view ray"
                );
            }
            let turned = get_pitch(&rig.camera()) - pitch;
            assert!(
                turned.abs() > 1.,
                "{depth} m: the tilt turned the camera {turned} deg"
            );
        }
    }

    /// A wheel notch during a held tilt drag zooms along the view ray, and
    /// the drag keeps turning around the same point.
    #[test]
    fn a_zoom_during_a_tilt_drag_keeps_its_pivot() {
        let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
        let camera = rig.camera();
        let radius = distance_behind(&camera);
        let pivot = camera.translation + camera.forward() * radius;
        let start = camera.translation;
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(MouseButton::Right);
        for frame in 1..=40 {
            if frame == 10 {
                rig.send_wheel(-100.);
            } else if !(10..=30).contains(&frame) {
                rig.app.world_mut().write_message(MouseMotion {
                    delta: [0., -5.].into(),
                });
            }
            rig.frame(1000. / 60.);
            let off = off_view_ray(&rig.camera(), pivot, radius);
            assert!(
                off.abs() < 1e-6,
                "frame {frame}: the pivot is {off} of its distance off the view ray"
            );
        }
        assert!((rig.camera().translation - start).length() > 100.);
    }

    /// A translation during a held tilt drag moves the camera off the point
    /// the drag kept, so the drag goes on around the point measured from
    /// where the camera ends.
    #[test]
    fn a_translation_during_a_tilt_drag_takes_a_new_pivot() {
        let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(MouseButton::Right);
        for _ in 0..5 {
            rig.app.world_mut().write_message(MouseMotion {
                delta: [0., -5.].into(),
            });
            rig.frame(1000. / 60.);
        }
        rig.app.world_mut().write_message(CameraEvent::Translate {
            amount: 500.,
            direction: CamDirType::Standard(CameraDirection::Forward),
        });
        for _ in 0..40 {
            rig.frame(1000. / 60.);
        }
        let camera = rig.camera();
        let radius = distance_behind(&camera);
        let pivot = camera.translation + camera.forward() * radius;
        for frame in 1..=10 {
            rig.app.world_mut().write_message(MouseMotion {
                delta: [0., -5.].into(),
            });
            rig.frame(1000. / 60.);
            let off = off_view_ray(&rig.camera(), pivot, radius);
            assert!(
                off.abs() < 1e-6,
                "frame {frame}: the new pivot is {off} of its distance off the view ray"
            );
        }
    }

    /// A tilt stops at `minimumZoomDistance` as zoom does: with the floor
    /// 100 m below a camera 2,000 m below the ellipsoid, a drag toward level
    /// never takes the camera under it.
    #[test]
    fn a_tilt_stops_at_the_minimum_distance() {
        let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
        let radius = rig.camera().translation.length();
        rig.controller().minimum_zoom_distance = radius - 100.;
        let floor = rig.controller().minimum_camera_radius();
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(MouseButton::Right);
        for frame in 1..=60 {
            rig.app.world_mut().write_message(MouseMotion {
                delta: [0., -5.].into(),
            });
            rig.frame(1000. / 60.);
            let radius = rig.camera().translation.length();
            assert!(
                radius >= floor,
                "frame {frame}: {} m below the floor",
                floor - radius
            );
        }
    }

    /// At the floor, a tilt drag that also turns the heading keeps that
    /// turn: only its pitch turn, which would take the camera under the
    /// floor, goes back.
    #[test]
    fn a_tilt_at_the_floor_still_turns_the_heading() {
        let mut rig = ZoomRig::under_tokyo_bay(2000., -41.);
        let radius = rig.camera().translation.length();
        rig.controller().minimum_zoom_distance = radius - 100.;
        let floor = rig.controller().minimum_camera_radius();
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(MouseButton::Right);
        let drag = |rig: &mut ZoomRig, dx: f32, frames: usize| {
            for frame in 1..=frames {
                rig.app.world_mut().write_message(MouseMotion {
                    delta: [dx, -5.].into(),
                });
                rig.frame(1000. / 60.);
                let radius = rig.camera().translation.length();
                assert!(
                    radius >= floor,
                    "frame {frame}: {} m below the floor",
                    floor - radius
                );
            }
        };
        // Toward level until the floor stops the pitch.
        drag(&mut rig, 0., 60);
        let at_floor = rig.camera();
        drag(&mut rig, 0., 5);
        let pitched = get_pitch(&rig.camera()) - get_pitch(&at_floor);
        assert!(
            pitched.abs() < 1e-9,
            "the floor let the pitch turn {pitched} deg"
        );
        let at_floor = rig.camera();
        drag(&mut rig, 10., 10);
        let turned = get_heading(&rig.camera()) - get_heading(&at_floor);
        assert!(
            turned.abs() > 1.,
            "the heading turned {turned} deg at the floor"
        );
    }

    /// A tilt drag that starts looking above the horizon turns around the
    /// point it took at its start, as far along the view ray as the surface
    /// is straight down, for the whole drag.
    #[test]
    fn a_tilt_looking_above_the_horizon_keeps_its_pivot() {
        let mut rig = ZoomRig::over_tokyo_bay_at(2000., 10.);
        let camera = rig.camera();
        assert!(view_ray_hit(&camera).is_none());
        let radius = distance_down(&camera);
        let pivot = camera.translation + camera.forward() * radius;
        rig.app
            .world_mut()
            .resource_mut::<ButtonInput<MouseButton>>()
            .press(MouseButton::Right);
        for frame in 1..=8 {
            rig.app.world_mut().write_message(MouseMotion {
                delta: [0., 5.].into(),
            });
            rig.frame(1000. / 60.);
            let camera = rig.camera();
            let off_sphere = (camera.translation - pivot).length() / radius - 1.;
            let off_ray = off_view_ray(&camera, pivot, radius);
            assert!(
                off_sphere.abs() < 1e-6 && off_ray < 1e-6,
                "frame {frame}: {off_sphere} of the distance off the sphere around the pivot, {off_ray} off the view ray"
            );
        }
        let moved = (rig.camera().translation - camera.translation).length();
        assert!(moved > 10., "the tilt moved the camera {moved} m");
    }

    /// A camera event that moves the camera during a held tilt drag
    /// (`lookAt`, `rotateAroundAxis` with an axis, a follow that looks at
    /// its target) makes the drag go on around the point measured from
    /// where the camera ends, as a translation does.
    #[test]
    fn a_camera_event_during_a_tilt_drag_makes_it_take_a_new_pivot() {
        let target = Vec3::new(139.85, 35.58, 0.);
        let offset = Vec3::new(0., -3000., 1500.);
        let events: [(&str, Vec<CameraEvent>); 3] = [
            ("lookAt", vec![CameraEvent::LookAt { target, offset }]),
            (
                "rotateAroundAxis",
                vec![CameraEvent::RotateAroundAxis {
                    axis: Some(Vec3::X),
                    angle: 0.01,
                }],
            ),
            (
                "follow",
                vec![
                    CameraEvent::Follow {
                        enabled: true,
                        target: Some(target),
                        offset: Some(offset),
                    },
                    CameraEvent::Follow {
                        enabled: false,
                        target: None,
                        offset: None,
                    },
                ],
            ),
        ];
        let mut failures = vec![];
        for (name, events) in events {
            let mut rig = ZoomRig::over_tokyo_bay(2000.);
            rig.app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>()
                .press(MouseButton::Right);
            for _ in 0..5 {
                rig.app.world_mut().write_message(MouseMotion {
                    delta: [0., 5.].into(),
                });
                rig.frame(1000. / 60.);
            }
            // The button stays held while the spin inertia runs out, as
            // `rotateAroundAxis` waits for the camera to stop.
            for _ in 0..40 {
                rig.frame(1000. / 60.);
            }
            let before = rig.camera();
            for event in events {
                rig.app.world_mut().write_message(event);
                rig.frame(1000. / 60.);
            }
            let camera = rig.camera();
            assert!(
                (camera.translation - before.translation).length() > 1.,
                "{name}: the event did not move the camera"
            );
            let expected = distance_along_view(&camera);
            rig.app.world_mut().write_message(MouseMotion {
                delta: [0., 5.].into(),
            });
            rig.frame(1000. / 60.);
            let mut orbits = rig.app.world_mut().query::<&Orbit>();
            let pivot = orbits.single(rig.app.world()).expect("one camera").pivot;
            let distance = (pivot - camera.translation).length();
            if (distance / expected - 1.).abs() >= 1e-6 {
                failures.push(format!(
                    "{name}: the drag turns around a point {distance} m away, not the {expected} m measured after the event"
                ));
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }

    /// `rotateAroundAxis` without an axis turns a camera below the ellipsoid
    /// around the same point as its mirror image above.
    #[test]
    fn a_rotation_from_below_the_surface_moves_like_its_mirror_above() {
        for depth in [30., 2000.] {
            let above = ZoomRig::over_tokyo_bay(depth).rotate_around_center(0.01);
            let below = ZoomRig::under_tokyo_bay(depth, -41.).rotate_around_center(0.01);
            assert!(
                above > 0. && (below / above - 1.).abs() < 0.05,
                "{depth} m: a rotation moved the camera {below} m from below, {above} m from above"
            );
        }
    }

    /// A pinch frame after frame, with the terrain distance measured once at
    /// the touch start, never takes the camera through the surface; 1134ecc1
    /// crossed it after 223 frames of this pinch.
    ///
    /// standard: maplibre-gl-js v6.20.0 src/ui/handler/scroll_zoom.ts:315
    /// ref: https://github.com/maplibre/maplibre-gl-js/blob/v6.20.0/src/ui/handler/scroll_zoom.ts#L315
    #[test]
    fn a_long_pinch_never_reaches_the_surface() {
        let mut rig = ZoomRig::over_tokyo_bay(9500.);
        let start = distance_along_view(&rig.camera());
        rig.set_terrain_distance(Some(start), true);
        for frame in 1..=1200 {
            rig.app.world_mut().write_message(TouchControl {
                gesture: navara_input::TouchGesture::Spread,
                delta: navara_math::Vec2::splat(-3.),
            });
            rig.frame(1000. / 60.);
            let camera = rig.camera();
            assert!(
                above_ellipsoid(camera.translation),
                "frame {frame}: the camera went through the surface"
            );
            let left = distance_along_view(&camera);
            if frame == 223 {
                assert!(left > 0.25 * start, "frame 223: {left} m of {start} m left");
            }
        }
    }

    /// Raising `zoomDuration` while an input still moves the camera never
    /// takes it back, and the input still ends where it would have.
    #[test]
    fn a_longer_zoom_duration_during_a_zoom_never_moves_the_camera_back() {
        let unchanged = ZoomRig::over_tokyo_bay(9500.).wheel(-100., 60.).1;
        let mut rig = ZoomRig::over_tokyo_bay(9500.);
        let start = rig.camera();
        rig.send_wheel(-100.);
        let mut last = 0.;
        for frame in 0..120 {
            if frame == 3 {
                rig.controller().zoom_duration = 1000.;
            }
            rig.frame(1000. / 60.);
            let moved = moved_forward(&start, &rig.camera());
            assert!(
                moved >= last - 1e-6,
                "frame {frame}: moved back from {last} m to {moved} m"
            );
            last = moved;
        }
        let apart = (rig.camera().translation - unchanged.translation).length();
        assert!(apart < 1e-3, "ends {apart} m from an unchanged duration");
    }

    /// A `zoomDuration` of 0 or less moves the whole input in its first
    /// frame, which opens and ends the movement.
    #[test]
    fn a_zoom_duration_of_zero_or_less_zooms_at_once() {
        let eased = ZoomRig::over_tokyo_bay(9500.).wheel(-100., 60.).1;
        for zoom_duration in [0., -5.] {
            let mut rig = ZoomRig::over_tokyo_bay(9500.);
            rig.controller().zoom_duration = zoom_duration;
            rig.send_wheel(-100.);
            rig.frame(1000. / 60.);
            let apart = (rig.camera().translation - eased.translation).length();
            assert!(
                apart < 1e-3,
                "zoomDuration {zoom_duration}: {apart} m short"
            );
            assert_eq!(
                rig.statuses(),
                vec![CameraStatusType::MoveStart, CameraStatusType::MoveEnd],
                "zoomDuration {zoom_duration}"
            );
            let after = rig.camera();
            rig.frame(1000. / 60.);
            assert_eq!(rig.camera().translation, after.translation);
            assert!(rig.statuses().is_empty(), "zoomDuration {zoom_duration}");
        }
    }

    /// Sixty wheel inputs, one per frame, each carrying a terrain distance
    /// the frontend measured 0 to 3 frames before it (or only once, before
    /// the first input), never take the camera through the surface at the
    /// center of the view.
    #[test]
    fn a_wheel_stream_with_old_terrain_samples_never_reaches_the_surface() {
        for fps in [30., 60., 120., 144.] {
            for lag in [Some(0), Some(1), Some(2), Some(3), None] {
                let mut rig = ZoomRig::over_tokyo_bay(9500.);
                let mut measured = vec![distance_along_view(&rig.camera())];
                for frame in 1..=60 {
                    let sample = match lag {
                        Some(lag) => measured[measured.len().saturating_sub(1 + lag)],
                        None => measured[0],
                    };
                    rig.set_terrain_distance(Some(sample), lag == Some(0));
                    rig.send_wheel(-100.);
                    rig.frame(1000. / fps);
                    let camera = rig.camera();
                    let (ahead, _) = line_ellipsoid_roots(camera.translation, camera.forward());
                    assert!(
                        ahead > 0.,
                        "{fps} fps, samples {lag:?} frames old: frame {frame} passed the surface"
                    );
                    measured.push(ahead);
                }
            }
        }
    }

    /// After a tiny drag (a hundred-thousandth of the canvas height, which
    /// moves the camera about a meter) or a translation, the point the kept
    /// distance reached is off the view ray, so an older sample counts in full
    /// instead of being bounded by the kept distance.
    #[test]
    fn an_older_sample_counts_in_full_once_the_camera_turned_or_moved() {
        let turns: [fn(&mut ZoomRig); 2] = [
            |rig| {
                rig.drag(1e-5);
                rig.app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>()
                    .release(MouseButton::Left);
            },
            |rig| {
                rig.app.world_mut().write_message(CameraEvent::Translate {
                    amount: 500.,
                    direction: CamDirType::Standard(CameraDirection::Right),
                });
            },
        ];
        for (index, turn) in turns.into_iter().enumerate() {
            let mut rig = ZoomRig::over_tokyo_bay(9500.);
            // A hill in front of the surface, which the camera zooms toward.
            let hill = 0.5 * distance_along_view(&rig.camera());
            rig.set_terrain_distance(Some(hill), true);
            rig.wheel(-100., 60.);
            let before_turn = rig.camera().translation;
            turn(&mut rig);
            for _ in 0..60 {
                rig.frame(1000. / 60.);
            }
            let turned = (rig.camera().translation - before_turn).length();
            let ground = distance_along_view(&rig.camera());
            let near = rig.near();
            rig.set_terrain_distance(Some(ground), false);
            let (before, after) = rig.wheel(-100., 60.);
            let fraction = moved_forward(&before, &after) / (ground - near);
            assert!(
                (fraction - ZOOM_REFERENCE_FRACTION).abs() < 1e-6,
                "move {index} ({turned} m): moved {fraction} of an older sample"
            );
        }
    }

    /// A surface that recedes (an object leaves the center of the view) is
    /// followed: a sample measured at the present pose replaces the kept one.
    #[test]
    fn a_current_sample_beyond_the_kept_distance_is_followed() {
        let mut rig = ZoomRig::over_tokyo_bay(9500.);
        let start = distance_along_view(&rig.camera());
        rig.set_terrain_distance(Some(0.5 * start), true);
        for _ in 0..120 {
            let ground = distance_along_view(&rig.camera());
            rig.set_terrain_distance(Some(ground), true);
            rig.send_wheel(-100.);
            rig.frame(1000. / 60.);
        }
        let left = distance_along_view(&rig.camera());
        assert!(left < 0.01 * start, "zoom stopped {left} m from the ground");
    }

    /// A pinch with a rotate frame in it keeps the distance it zooms with,
    /// and never reaches the surface.
    #[test]
    fn a_pinch_with_a_rotate_frame_never_reaches_the_surface() {
        use navara_input::TouchGesture::{Rotate, Spread};
        let mut rig = ZoomRig::over_tokyo_bay(9500.);
        let start = distance_along_view(&rig.camera());
        rig.set_terrain_distance(Some(start), true);
        for frame in 0..1260 {
            if frame == 60 {
                rig.touch(Rotate, navara_math::Vec2::new(0.01, 0.));
            } else {
                rig.touch(Spread, navara_math::Vec2::splat(-3.));
            }
            let camera = rig.camera();
            let (ahead, _) = line_ellipsoid_roots(camera.translation, camera.forward());
            assert!(
                ahead > 0.,
                "frame {frame}: the camera went through the surface"
            );
        }
    }

    /// A drag followed at once by a zoom. The frontend measures again once
    /// the camera turned, so the zoom gets a sample of the present pose: a
    /// wheel input and a long pinch on it stay above the surface. A sample
    /// measured before the drag, sent as older, still keeps one wheel input
    /// above it.
    #[test]
    fn a_zoom_right_after_a_drag_stays_above_the_surface() {
        for delta in [[0f32, 0.04], [0., -0.04], [0.04, 0.]] {
            for (pinch, measured_again) in [(false, true), (true, true), (false, false)] {
                let mut rig = ZoomRig::over_tokyo_bay(9500.);
                let measured = distance_along_view(&rig.camera());
                rig.set_terrain_distance(Some(measured), true);
                rig.app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>()
                    .press(MouseButton::Left);
                for _ in 0..4 {
                    rig.app.world_mut().write_message(MouseMotion {
                        delta: delta.into(),
                    });
                    rig.frame(1000. / 60.);
                }
                rig.app
                    .world_mut()
                    .resource_mut::<ButtonInput<MouseButton>>()
                    .release(MouseButton::Left);
                for _ in 0..6 {
                    rig.frame(1000. / 60.);
                }
                if measured_again {
                    let present = distance_along_view(&rig.camera());
                    rig.set_terrain_distance(Some(present), true);
                } else {
                    rig.set_terrain_distance(Some(measured), false);
                }
                let frames = if pinch {
                    1200
                } else {
                    rig.send_wheel(-1000.);
                    30
                };
                for frame in 0..frames {
                    if pinch {
                        rig.touch(
                            navara_input::TouchGesture::Spread,
                            navara_math::Vec2::splat(-3.),
                        );
                    } else {
                        rig.frame(1000. / 60.);
                    }
                    let camera = rig.camera();
                    let (ahead, _) = line_ellipsoid_roots(camera.translation, camera.forward());
                    assert!(
                        ahead > 0.,
                        "drag {delta:?}, pinch {pinch}, measured again {measured_again}: frame {frame} passed the surface"
                    );
                }
            }
        }
    }

    /// A zoom-in keeps the camera at least the near plane away from the
    /// surface at the center of the view, so the center is never clipped.
    #[test]
    fn zoom_in_stops_at_the_near_plane() {
        let mut rig = ZoomRig::over_tokyo_bay(9500.);
        let near = rig.near();
        for input in 1..=200 {
            let ground = distance_along_view(&rig.camera());
            rig.set_terrain_distance(Some(ground), true);
            rig.send_wheel(-1000.);
            rig.frame(1000. / 60.);
            let left = distance_along_view(&rig.camera());
            assert!(
                left >= near - 1e-6,
                "input {input}: {left} m from the surface"
            );
        }
    }

    /// A slow pinch, whose deltas are smaller than the zoom speed, stops at
    /// the near plane as a fast one does.
    #[test]
    fn a_slow_pinch_stops_at_the_near_plane() {
        let mut rig = ZoomRig::over_tokyo_bay(1.5);
        let near = rig.near();
        let start = distance_along_view(&rig.camera());
        rig.set_terrain_distance(Some(start), true);
        let delta: f64 = -0.5;
        assert!(delta.abs() < rig.controller().zoom_speed);
        for frame in 1..=4000 {
            rig.touch(
                navara_input::TouchGesture::Spread,
                navara_math::Vec2::splat(delta),
            );
            let left = distance_along_view(&rig.camera());
            assert!(
                left >= near - 1e-6,
                "frame {frame}: {left} m from the surface"
            );
        }
        let left = distance_along_view(&rig.camera());
        assert!(left < (start + near) / 2., "{left} m of {start} m left");
    }

    /// A camera just above the floor that looks up and zooms out backs down
    /// toward it, and never ends below it.
    #[test]
    fn a_zoom_out_looking_up_never_sinks_below_the_floor() {
        // About 200 m above the floor of radius WGS84_B at this latitude.
        let mut rig = ZoomRig::under_tokyo_bay(14_000., 20.);
        let floor = rig.controller().minimum_camera_radius();
        assert!(rig.camera().translation.length() > floor);
        rig.send_wheel(10_000.);
        for frame in 0..30 {
            rig.frame(1000. / 60.);
            let radius = rig.camera().translation.length();
            assert!(
                radius > floor,
                "frame {frame}: {} m below the floor",
                floor - radius
            );
        }
    }

    /// A camera left below the floor can still zoom away from the globe
    /// center: zooming in while it looks up, by steps that each end below the
    /// floor, and zooming out while it looks down.
    #[test]
    fn a_camera_below_the_floor_can_zoom_up() {
        for (pitch, delta_y) in [(20., -10.), (-41., 100.)] {
            // About 800 m below the floor of radius WGS84_B at this latitude.
            let mut rig = ZoomRig::under_tokyo_bay(15_000., pitch);
            let floor = rig.controller().minimum_camera_radius();
            let before = rig.camera().translation.length();
            assert!(before < floor, "the camera is not below the floor");
            rig.send_wheel(delta_y);
            rig.frame(1000. / 60.);
            let first = rig.camera().translation.length();
            assert!(
                first > before + 10.,
                "pitch {pitch}, deltaY {delta_y}: the first frame moved the camera up {} m",
                first - before
            );
            if delta_y < 0. {
                assert!(
                    first < floor,
                    "the first frame already left the floor behind"
                );
            }
        }
    }

    /// The near-plane clearance applies to a surface ahead of a camera above
    /// it, not to the depth of a camera below the surface: from 0.5 m below,
    /// looking up, a zoom-in still moves the camera.
    #[test]
    fn a_zoom_in_from_just_below_the_surface_moves() {
        let mut rig = ZoomRig::under_tokyo_bay(0.5, 20.);
        let (before, after) = rig.wheel(-100., 60.);
        let moved = moved_forward(&before, &after);
        // About 28% of the depth.
        assert!(moved > 0.05, "a zoom-in from 0.5 m below moved {moved} m");
    }

    /// A zoom stops at `maximum_zoom_distance` whichever way the camera
    /// looks, and still moves a camera beyond it back toward the globe.
    #[test]
    fn zoom_stops_at_the_maximum_distance_in_either_direction() {
        let max = CameraController::default().maximum_zoom_distance;
        let zoom = |start: f64, local_forward: Vec3, zoom: f64| {
            let mut controller = CameraController::default();
            let mut orbit = Orbit {
                local_position: Vec3::new(start, 0., 0.),
                local_forward,
                ..Default::default()
            };
            let mut inertia = CameraInertia::default();
            inertia.zoom(zoom);
            let duration = controller.zoom_duration;
            apply_zoom(&mut orbit, &mut inertia, &mut controller, duration);
            orbit.local_position.x
        };
        // Looking away from the globe, a zoom-in moves the camera out.
        assert_eq!(zoom(max - 100., Vec3::X, -1000.), max - 100.);
        // Looking at the globe, a zoom-out moves it out.
        assert_eq!(zoom(max - 100., Vec3::NEG_X, 1000.), max - 100.);
        // Beyond the maximum, a zoom-in toward the globe still moves it back.
        assert_eq!(zoom(max + 100., Vec3::NEG_X, -1000.), max - 900.);
        assert_eq!(zoom(max + 2000., Vec3::NEG_X, -1000.), max + 1000.);
    }

    fn without_collision(mut rig: ZoomRig) -> ZoomRig {
        rig.controller().enable_collision_detection = false;
        rig
    }

    /// Distance from below the ellipsoid back along the view ray to where
    /// the ray comes out through the surface.
    fn distance_behind(camera: &Transform) -> f64 {
        let (behind, ahead) = line_ellipsoid_roots(camera.translation, camera.forward());
        assert!(
            behind < 0. && ahead > 0.,
            "the camera is not below the surface"
        );
        -behind
    }

    /// The distance a zoom-in notch scales with: to the surface the view ray
    /// hits less the near-plane clearance, or from below the surface back
    /// along the ray to it.
    fn notch_distance(rig: &mut ZoomRig) -> f64 {
        let camera = rig.camera();
        if above_ellipsoid(camera.translation) {
            distance_along_view(&camera) - rig.near()
        } else {
            distance_behind(&camera)
        }
    }

    fn assert_notch(moved: f64, distance: f64, context: &str) {
        let expected = ZOOM_REFERENCE_FRACTION * distance.max(PASS_THROUGH_MIN_DISTANCE);
        assert!(
            (moved - expected).abs() < 1e-6 * expected.max(1.),
            "{context}: moved {moved} m, expected {expected} m for a distance of {distance} m"
        );
    }

    /// Farther than the minimum distance from the surface, zoom without
    /// collision detection moves the camera exactly as zoom with it does.
    #[test]
    fn zoom_without_collision_moves_as_with_it_far_from_the_surface() {
        for terrain in [None, Some(0.6)] {
            for delta_y in [-100., 100., -1000., -1e7, 1e7] {
                let end = |collision: bool| {
                    let mut rig = ZoomRig::over_tokyo_bay(9500.);
                    rig.controller().enable_collision_detection = collision;
                    if let Some(share) = terrain {
                        let distance = share * distance_along_view(&rig.camera());
                        rig.set_terrain_distance(Some(distance), true);
                    }
                    rig.wheel(delta_y, 60.).1.translation
                };
                let apart = (end(true) - end(false)).length();
                assert!(
                    apart < 1e-3,
                    "terrain {terrain:?}, deltaY {delta_y}: ends {apart} m from the default"
                );
            }
        }
    }

    /// From 100 m above the ellipsoid at pitch -41, wheel notches of -100
    /// pass the surface on the 12th notch, each moving the camera 28.6% of
    /// the distance to the surface less the near plane (1 m) or of 10 m,
    /// whichever is larger (152.4 m along the view ray shrinks to 11.2 m in 8
    /// notches, then by 2.86 m per notch: 8.3, 5.4, 2.6, -0.3). With
    /// collision detection, 30 notches stay above it.
    #[test]
    fn zoom_without_collision_passes_the_surface_in_twelve_notches() {
        let mut rig = without_collision(ZoomRig::over_tokyo_bay(100.));
        for notch in 1..=14 {
            let before = rig.camera();
            let distance = notch_distance(&mut rig);
            let (_, after) = rig.wheel(-100., 60.);
            assert_notch(
                moved_forward(&before, &after),
                distance,
                &format!("notch {notch}"),
            );
            assert_eq!(
                above_ellipsoid(after.translation),
                notch < 12,
                "notch {notch}: {distance} m to the surface before it"
            );
        }

        let mut rig = ZoomRig::over_tokyo_bay(100.);
        for notch in 1..=30 {
            let (_, after) = rig.wheel(-100., 60.);
            assert!(
                above_ellipsoid(after.translation),
                "notch {notch} passed the surface with collision detection"
            );
        }
    }

    /// Within 10 m of the surface, above or below it, one input moves the
    /// camera as far as it would 10 m away: 2.86 m for +-100, at most 5 m in
    /// and 10 m out.
    #[test]
    fn zoom_without_collision_steps_as_from_ten_meters_near_the_surface() {
        type Start = fn() -> ZoomRig;
        let starts: [(&str, Start); 2] = [
            ("5 m above", || ZoomRig::over_tokyo_bay(5.)),
            ("3 m below", || ZoomRig::under_tokyo_bay(3., -41.)),
        ];
        for (name, start) in starts {
            for delta_y in [-100., 100.] {
                let mut rig = without_collision(start());
                let distance = notch_distance(&mut rig);
                assert!(distance < PASS_THROUGH_MIN_DISTANCE);
                let (before, after) = rig.wheel(delta_y, 60.);
                assert_notch(
                    moved_forward(&before, &after).abs(),
                    distance,
                    &format!("{name}, deltaY {delta_y}"),
                );
            }
            for (delta_y, limit) in [(-1e7, 5.), (1e7, 10.)] {
                let mut rig = without_collision(start());
                let (before, after) = rig.wheel(delta_y, 60.);
                let moved = moved_forward(&before, &after).abs();
                assert!(
                    moved <= limit + 1e-6 && moved >= 0.99 * limit,
                    "{name}, deltaY {delta_y}: moved {moved} m"
                );
            }
        }
    }

    /// Without collision detection, a zoom-in looking above the horizon from near
    /// the surface below moves as from 10 m above it, as a zoom-in near the
    /// surface on the view ray does, instead of the near plane stopping it.
    #[test]
    fn zoom_in_without_collision_looking_up_near_the_surface_moves_as_from_ten_meters() {
        for height in [1., 5.] {
            let mut rig = without_collision(ZoomRig::over_tokyo_bay_at(height, 20.));
            assert!(view_ray_hit(&rig.camera()).is_none());
            let (before, after) = rig.wheel(-100., 60.);
            assert_notch(
                moved_forward(&before, &after),
                distance_down(&before) - rig.near(),
                &format!("{height} m above, looking up"),
            );
        }
    }

    /// Without collision detection, backing away from a model the camera stopped
    /// right in front of moves 2.86 m a notch of +100 until it is 10 m away,
    /// so 4 notches leave the model 11.6 m ahead (without the floor, 0.2 m
    /// would take 16 notches).
    #[test]
    fn zoom_without_collision_backs_away_from_a_model_close_ahead() {
        let mut rig = without_collision(ZoomRig::over_tokyo_bay(100.));
        let model = 0.2;
        rig.set_terrain_distance(Some(model), true);
        let start = rig.camera();
        for _ in 0..4 {
            rig.wheel(100., 60.);
        }
        let away = model - moved_forward(&start, &rig.camera());
        assert!(
            (away - (model + 4. * ZOOM_REFERENCE_FRACTION * PASS_THROUGH_MIN_DISTANCE)).abs()
                < 1e-6,
            "4 notches left the model {away} m ahead"
        );
    }

    /// Below the surface, a zoom-in scales with a model measured ahead, else
    /// with the distance back along the view ray to the surface, else (looking
    /// level or up) with the depth; each counts as at least 10 m.
    #[test]
    fn zoom_in_without_collision_from_below_scales_with_what_lies_ahead_or_behind() {
        for depth in [2000., 2.] {
            let mut rig = without_collision(ZoomRig::under_tokyo_bay(depth, -41.));
            let behind = distance_behind(&rig.camera());
            let (before, after) = rig.wheel(-100., 60.);
            assert_notch(
                moved_forward(&before, &after),
                behind,
                &format!("{depth} m below, looking down"),
            );
        }
        for model in [50., 4.] {
            let mut rig = without_collision(ZoomRig::under_tokyo_bay(2000., -41.));
            rig.set_terrain_distance(Some(model), true);
            let near = rig.near();
            let (before, after) = rig.wheel(-100., 60.);
            assert_notch(
                moved_forward(&before, &after),
                model - near,
                &format!("a model {model} m ahead"),
            );
        }
        for (depth, pitch) in [(2000., 20.), (3., 0.)] {
            let mut rig = without_collision(ZoomRig::under_tokyo_bay(depth, pitch));
            let (before, after) = rig.wheel(-100., 60.);
            let moved = moved_forward(&before, &after);
            let expected = ZOOM_REFERENCE_FRACTION * f64::max(depth, PASS_THROUGH_MIN_DISTANCE);
            // The rig places the camera within about 0.1 m of `depth`.
            assert!(
                (moved / expected - 1.).abs() < 1e-3,
                "{depth} m below at pitch {pitch}: moved {moved} m, expected {expected} m"
            );
        }
    }

    /// From below the surface, a zoom-out moves the camera back as far as a
    /// zoom-in would move it on: a small input leaves it below, and notches
    /// of +100 from 30 m below along the view ray come out on the 7th
    /// (30 m shrinks by 0.714 per notch to 7.8 m, then by 2.86 m: 4.9, 2.1,
    /// -0.8).
    #[test]
    fn zoom_out_without_collision_from_below_is_continuous() {
        let start = || {
            without_collision(ZoomRig::under_tokyo_bay(
                30. * 41_f64.to_radians().sin(),
                -41.,
            ))
        };
        let mut rig = start();
        let behind = distance_behind(&rig.camera());
        let (before, after) = rig.wheel(1., 60.);
        let moved = -moved_forward(&before, &after);
        assert!(
            moved > 0. && moved < 0.01 * behind && !above_ellipsoid(after.translation),
            "deltaY 1 moved {moved} m back from {behind} m below the surface"
        );

        let mut rig = start();
        for notch in 1..=7 {
            let before = rig.camera();
            let distance = distance_behind(&before);
            let (_, after) = rig.wheel(100., 60.);
            assert_notch(
                -moved_forward(&before, &after),
                distance,
                &format!("notch {notch}"),
            );
            assert_eq!(
                above_ellipsoid(after.translation),
                notch == 7,
                "notch {notch}: {distance} m below the surface before it"
            );
        }
    }

    /// Once a zoom carries the camera past the surface the frontend
    /// measured, that distance no longer counts: the next input scales with
    /// the ellipsoid ahead. The frontend measures once before the first input
    /// (a pinch), or serves that measurement with each wheel input as not
    /// current while the camera is in front of it and no distance once the
    /// camera passed it (`TerrainDistanceCache`).
    #[test]
    fn zoom_without_collision_drops_a_measured_surface_it_passed() {
        for served in [false, true] {
            let mut rig = without_collision(ZoomRig::over_tokyo_bay(100.));
            // A model 13 m ahead, passed on the 5th notch (13 m less the near
            // plane shrinks to 9.6 m, then by 2.86 m a notch: 6.7, 3.9, 1.0,
            // -1.9).
            let model = 13.;
            rig.set_terrain_distance(Some(model), true);
            let start = rig.camera();
            let serve = |rig: &mut ZoomRig| {
                let ahead = moved_forward(&start, &rig.camera()) < model;
                rig.set_terrain_distance(ahead.then_some(model), false);
            };
            for notch in 1..=5 {
                if served && notch > 1 {
                    serve(&mut rig);
                }
                rig.wheel(-100., 60.);
            }
            let before = rig.camera();
            assert!(
                moved_forward(&start, &before) > model,
                "the model is not passed"
            );
            if served {
                serve(&mut rig);
            }
            let ground = notch_distance(&mut rig);
            let (_, after) = rig.wheel(-100., 60.);
            assert_notch(
                moved_forward(&before, &after),
                ground,
                &format!("served {served}, past the model"),
            );
        }
    }

    /// Without collision detection, a zoom-out that moves the camera away from the
    /// surface keeps the distance as it is: looking up from 5 m above (the
    /// view ray misses the globe), notches of +100 lower the camera by less
    /// each time and never take it below the surface.
    #[test]
    fn zoom_out_without_collision_looking_up_stays_above() {
        let mut rig = without_collision(ZoomRig::with_camera(CameraEvent::Change {
            position: Some(Vec3::new(139.841, 35.5718, 5.)),
            orientation: Some(CameraOrientation {
                heading: Some(-70.),
                pitch: Some(20.),
                roll: Some(0.),
            }),
            distance: None,
        }));
        for notch in 1..=20 {
            let (before, after) = rig.wheel(100., 60.);
            assert!(
                moved_forward(&before, &after) < 0.,
                "notch {notch} did not move back"
            );
            assert!(
                above_ellipsoid(after.translation),
                "notch {notch} took the camera below the surface"
            );
        }
    }

    /// A zoom-out looking above the horizon moves the camera back as far
    /// without collision detection as with it, also when the frontend
    /// measured a surface ahead (a facade): the distance it scales with is
    /// not raised to 10 m there.
    #[test]
    fn zoom_out_looking_up_moves_alike_with_and_without_collision() {
        let mut failures = vec![];
        for sample in [None, Some(3.), Some(30.)] {
            for delta_y in [100., 1e7] {
                let end = |collision: bool| {
                    let mut rig = ZoomRig::over_tokyo_bay_at(1., 20.);
                    rig.controller().enable_collision_detection = collision;
                    rig.set_terrain_distance(sample, true);
                    rig.wheel(delta_y, 60.).1.translation
                };
                let apart = (end(true) - end(false)).length();
                if apart > 1e-9 {
                    failures.push(format!(
                        "sample {sample:?}, deltaY {delta_y}: {apart} m from where it ends with collision detection"
                    ));
                }
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }

    /// Zoom without collision detection still stops at `minimumZoomDistance`, zooming in
    /// while looking down and zooming out while looking up alike.
    #[test]
    fn zoom_without_collision_stops_at_the_minimum_distance() {
        for (pitch, delta_y) in [(-41., -10_000.), (20., 10_000.)] {
            let mut rig = without_collision(ZoomRig::under_tokyo_bay(2000., pitch));
            let start = rig.camera().translation.length();
            let floor = rig.controller().minimum_camera_radius();
            for notch in 1..=40 {
                let (_, after) = rig.wheel(delta_y, 60.);
                let radius = after.translation.length();
                assert!(
                    radius >= floor,
                    "pitch {pitch}, notch {notch}: {} m below the floor",
                    floor - radius
                );
            }
            let deepest = start - rig.camera().translation.length();
            assert!(
                deepest > 5000.,
                "pitch {pitch}: went only {deepest} m deeper"
            );
        }
    }

    /// Where a series of wheel events near the surface leaves the camera does
    /// not depend on how many frames their inertia is drawn in.
    #[test]
    fn zoom_without_collision_ends_at_the_same_place_at_any_frame_rate() {
        let end = |fps: f64| {
            let mut rig = without_collision(ZoomRig::over_tokyo_bay(5.));
            for delta_y in [-100., -100., -1000., 100., -100., -100.] {
                rig.wheel(delta_y, fps);
            }
            rig.camera().translation
        };
        let at_60 = end(60.);
        for fps in [30., 120., 144.] {
            let apart = (end(fps) - at_60).length();
            assert!(apart < 1e-3, "{fps} fps ends {apart} m from 60 fps");
        }
    }
}
