//! Collision detection with the ground: the camera is kept at least the near
//! plane distance above the loaded terrain at its longitude and latitude.
//!
//! The camera shown is the pose the frame's step asked for, lifted straight
//! up the geodetic normal by [`CameraController::lift`]. The lift is taken
//! off before the step ([`remove_lift`]) and taken again after it from the
//! ground measured under the new pose ([`apply_lift`]), so drags, inertia,
//! flights, follow mode and auto-rotation move the pose they asked for and
//! never fight the lift: a drag rides over a ridge and comes back down, and a
//! camera a programmatic move left too low settles down to the height asked
//! for once finer terrain lowers the ground.

use bevy_ecs::{
    change_detection::DetectChangesMut, message::MessageReader, query::With, schedule::SystemSet,
    system::Query,
};
use navara_core::{WGS84_64, vec3_to_xyz, xyz_to_vec3};
use navara_math::{FloatType, Transform, Vec3};

use crate::{
    CameraController, CameraEvent, CameraFrustum, CameraGround, CameraMarker, CameraStatus,
    CameraStatusType, LiftFrame, Orbit,
};

/// The camera's systems in `Update`, in this order.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub enum CameraSet {
    /// Input, camera events, flights and follow mode move the pose the
    /// camera is asked for.
    Update,
    /// The ground under that pose is measured into [`CameraGround`].
    Ground,
    /// The camera is lifted above the ground, and its frustum follows.
    Lift,
}

/// Takes the lift off the camera before the frame's step, so the step moves
/// the pose asked for. An input that carries a terrain sample (see
/// [`CameraController::set_terrain_sample`]), a `moveCamera`
/// ([`CameraEvent::Translate`]) waiting for this frame and collision
/// detection switched off commit the lift instead, outside follow mode
/// (whose target and offset set the pose): the camera shown becomes the
/// pose asked for, and the orbit that inertia rebuilds the camera from moves
/// with it, so a spin or zoom still coasting goes on from the camera shown.
/// Neither marks the `Transform` changed.
pub fn remove_lift(
    mut cameras: Query<(&mut Transform, &mut CameraController, &mut Orbit), With<CameraMarker>>,
    mut events: MessageReader<CameraEvent>,
) {
    let translates = events
        .read()
        .any(|event| matches!(event, CameraEvent::Translate { .. }));
    for (mut transform, mut controller, mut orbit) in &mut cameras {
        let controller = controller.bypass_change_detection();
        let commits = std::mem::take(&mut controller.commit_lift)
            || translates
            || !controller.enable_collision_detection;
        let shown = *transform;
        // The pose the last frame lifted, as it was: taking the lift off by
        // arithmetic would leave rounding that a drag lifted for many frames
        // adds up.
        let asked = match controller.lift_frame.take() {
            Some(last) if last.shown == shown && last.lift == controller.lift => last.asked,
            _ => Transform {
                translation: lift_along_normal(shown.translation, -controller.lift),
                ..shown
            },
        };
        if commits && !controller.enable_follow && controller.lift != 0. {
            let lifted = shown.translation - asked.translation;
            let turned = orbit.world_quat * (orbit.horizon_quat * orbit.vertical_quat);
            orbit.local_position += turned.inverse() * lifted;
            controller.committed_lift += controller.lift;
            controller.lift = 0.;
            controller.lift_frame = Some(LiftFrame {
                shown,
                asked: shown,
                lift: 0.,
            });
            continue;
        }
        if controller.lift != 0. {
            *transform.bypass_change_detection() = asked;
        }
        controller.lift_frame = Some(LiftFrame {
            shown,
            asked,
            lift: controller.lift,
        });
    }
}

/// Lifts the pose the frame's step asked for to the near plane distance above
/// [`CameraGround`], or leaves it where it is above that. A camera that
/// nothing moved and whose lift stayed is left as the frame found it, its
/// `Transform` not marked changed; a frame whose only move is a change of the
/// lift (finer terrain landing under a still camera) reports
/// [`CameraStatusType::Change`], except in follow mode, which reports none.
#[allow(clippy::type_complexity)]
pub fn apply_lift(
    mut cameras: Query<
        (
            &mut Transform,
            &mut CameraController,
            &CameraGround,
            &CameraFrustum,
            &mut CameraStatus,
        ),
        With<CameraMarker>,
    >,
) {
    for (mut transform, mut controller, ground, frustum, mut status) in &mut cameras {
        let controller = controller.bypass_change_detection();
        let asked = *transform;
        let mut clearance = collision_clearance(controller, frustum, &asked);
        let mut lift = lift_needed(controller, ground, &asked, clearance);
        // The near plane grows with the distance from the globe's center: a
        // camera lifted across a threshold gets a larger one, which it must
        // clear in turn (two thresholds at most).
        for _ in 0..2 {
            let shown = Transform {
                translation: lift_along_normal(asked.translation, lift),
                ..asked
            };
            let wider = collision_clearance(controller, frustum, &shown);
            if wider <= clearance {
                break;
            }
            clearance = wider;
            lift = lift_needed(controller, ground, &asked, clearance);
        }
        let frame = controller.lift_frame.take();
        controller.lift = lift;
        let unmoved = frame.is_some_and(|frame| frame.asked == asked);
        match frame {
            Some(frame) if unmoved && frame.lift == lift => {
                if lift != 0. {
                    *transform.bypass_change_detection() = frame.shown;
                }
            }
            _ => {
                if lift != 0. {
                    transform.translation = lift_along_normal(asked.translation, lift);
                } else if frame.is_some_and(|frame| frame.lift != 0.) {
                    // Back down to the pose asked for, which `remove_lift`
                    // put in place without marking it.
                    transform.set_changed();
                }
                // Follow mode moves the camera without reporting it.
                if unmoved && status.status.is_empty() && !controller.enable_follow {
                    status.status.push(CameraStatusType::Change);
                }
            }
        }
        controller.lift_frame = Some(LiftFrame {
            shown: *transform,
            asked,
            lift,
        });
    }
}

/// The near plane distance `update_frustum` sets for a camera at `camera`,
/// which collision detection keeps it above the ground by. The one the last
/// frame left can belong to a pose far away (a `setCamera` from space).
pub fn collision_clearance(
    controller: &CameraController,
    frustum: &CameraFrustum,
    camera: &Transform,
) -> FloatType {
    if controller.auto_adjust_near_far {
        CameraFrustum::auto_near_far(camera.translation.length()).0
    } else {
        frustum.near
    }
}

/// Whether the camera is lifted above the ground: with collision detection,
/// outside follow mode's free look, which puts the camera at its target.
pub(crate) fn lifts(controller: &CameraController) -> bool {
    controller.enable_collision_detection && !(controller.enable_follow && controller.free_look)
}

/// How far `asked` must rise to stand `clearance` above the ground: 0 above
/// it (within [`LIFT_TOLERANCE`]), where the ground is unknown, and where
/// the camera is not lifted ([`lifts`]).
fn lift_needed(
    controller: &CameraController,
    ground: &CameraGround,
    asked: &Transform,
    clearance: FloatType,
) -> FloatType {
    if !lifts(controller) {
        return 0.;
    }
    let Some(ground) = ground.height else {
        return 0.;
    };
    let height = vec3_to_xyz(asked.translation).to_lle(WGS84_64).height.val();
    let lift = ground + clearance - height;
    if lift > LIFT_TOLERANCE { lift } else { 0. }
}

/// The smallest lift made (meters): a camera committed at the clearance can
/// come back from its round trip through geodetic coordinates a hair below
/// it, which would otherwise lift it again and report a change.
const LIFT_TOLERANCE: FloatType = 1e-6;

/// `translation` moved by `lift` meters up the geodetic normal at it: its
/// longitude and latitude stay, and its height grows by `lift`.
pub(crate) fn lift_along_normal(translation: Vec3, lift: FloatType) -> Vec3 {
    if lift == 0. {
        return translation;
    }
    let lle = vec3_to_xyz(translation).to_lle(WGS84_64);
    translation + xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_lle(lle)) * lift
}
