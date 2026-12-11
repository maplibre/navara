use navara_core::Angle;
use navara_event_store::EventStore;
use navara_math::Transform;
use navara_window::WindowResizeEvent;

use crate::{
    CameraControlUpdateEvent, CameraController, CameraEvent, CameraFrustum, CameraSet,
    FitBoundsTargets, FlightIdAllocator, FrustumEvent, apply_lift, remove_lift,
};

use super::CameraMarker;
use bevy_app::{PostUpdate, Startup, Update};
use bevy_ecs::{
    entity::Entity,
    message::MessageReader,
    query::{Added, Changed, Or},
    schedule::IntoScheduleConfigs,
    system::{Query, ResMut},
};

#[derive(Debug)]
pub struct CameraPlugin;

impl bevy_app::Plugin for CameraPlugin {
    fn build(&self, app: &mut bevy_app::App) {
        app.add_systems(Startup, super::system::startup)
            .init_resource::<FlightIdAllocator>()
            .add_message::<CameraEvent>()
            .init_resource::<FitBoundsTargets>()
            .add_message::<FrustumEvent>()
            .add_message::<CameraControlUpdateEvent>()
            .configure_sets(
                Update,
                (CameraSet::Update, CameraSet::Ground, CameraSet::Lift).chain(),
            )
            .add_systems(
                Update,
                (
                    handle_resize,
                    handle_frustum_setting,
                    handle_camera_control_update,
                    remove_lift,
                    super::system::update,
                    super::system::sync_flight_events,
                )
                    .chain()
                    .in_set(CameraSet::Update),
            )
            .add_systems(
                Update,
                (apply_lift, super::system::update_frustum)
                    .chain()
                    .in_set(CameraSet::Lift),
            )
            .add_systems(PostUpdate, commit);
    }
}

// fn startup(mut commands: Commands) {
//     let translation = Vec3::new(-1000.0, 0.0, 0.0);
//     commands.spawn(CameraBundle {
//         marker: CameraMerker,
//         transform: Transform::from_translation(translation),
//     });
// }

#[allow(clippy::type_complexity)]
pub(crate) fn commit(
    mut events: ResMut<EventStore>,
    query: Query<(Entity, &CameraMarker), Or<(Added<Transform>, Changed<Transform>)>>,
) {
    let Some((e, _)) = query.iter().last() else {
        return;
    };
    events.camera_transform_updated = Some(e);
}

fn handle_resize(
    mut events: ResMut<EventStore>,
    mut camera: Query<(Entity, &CameraMarker, &mut CameraFrustum, &Transform)>,
    mut ev: MessageReader<WindowResizeEvent>,
) {
    for w in ev.read() {
        for (e, _, mut frustum, transform) in &mut camera {
            frustum.aspect_ratio = w.width / w.height;
            frustum.update_sse_denominator();
            frustum.update_planes(transform);

            // Emit camera frustum updated event when aspect ratio changes
            events.camera_frustum_updated = Some(e);
        }
    }
}

fn handle_frustum_setting(
    mut events: ResMut<EventStore>,
    mut camera: Query<(Entity, &CameraMarker, &mut CameraFrustum, &Transform)>,
    mut ev: MessageReader<FrustumEvent>,
) {
    for event in ev.read() {
        for (e, _, mut frustum, transform) in &mut camera {
            if let Some(fov) = event
                .fov
                .filter(|&fov| CameraFrustum::is_valid_fov_deg(fov))
            {
                frustum.fov = Angle::new(fov).rad().val();
            }

            if let Some(near) = event.near {
                frustum.near = near;
            }

            if let Some(far) = event.far {
                frustum.far = far;
            }

            frustum.update_sse_denominator();
            frustum.update_planes(transform);

            events.camera_frustum_updated = Some(e);
        }
    }
}

fn handle_camera_control_update(
    mut camera: Query<(&CameraMarker, &mut CameraController)>,
    mut ev: MessageReader<CameraControlUpdateEvent>,
) {
    for event in ev.read() {
        for (_, mut controller) in &mut camera {
            if let Some(auto_adjust) = event.auto_adjust_near_far {
                controller.auto_adjust_near_far = auto_adjust;
            }
            if let Some(min_zoom) = event.minimum_zoom_distance {
                controller.minimum_zoom_distance = min_zoom;
            }
            if let Some(max_zoom) = event.maximum_zoom_distance {
                controller.maximum_zoom_distance = max_zoom;
            }
            if let Some(spin_speed) = event.spin_speed {
                controller.spin_speed = spin_speed;
            }
            if let Some(zoom_speed) = event.zoom_speed {
                controller.zoom_speed = zoom_speed;
            }
            if let Some(spin_duration) = event.spin_duration {
                controller.spin_duration = spin_duration;
            }
            if let Some(zoom_duration) = event.zoom_duration {
                controller.zoom_duration = zoom_duration;
            }
            if let Some(translate_duration) = event.translate_duration {
                controller.translate_duration = translate_duration;
            }
            if let Some(enable_spin) = event.enable_spin {
                controller.enable_spin = enable_spin;
            }
            if let Some(enable_zoom) = event.enable_zoom {
                controller.enable_zoom = enable_zoom;
            }
            if let Some(enable_tilt) = event.enable_tilt {
                controller.enable_tilt = enable_tilt;
            }
            if let Some(enable_collision_detection) = event.enable_collision_detection {
                controller.enable_collision_detection = enable_collision_detection;
            }
        }
    }
}

#[cfg(test)]
mod test {
    use bevy_app::{App, Update};
    use navara_event_store::EventStore;
    use navara_math::{Transform, Vec3};
    use navara_window::WindowResizeEvent;

    use super::{handle_camera_control_update, handle_resize};
    use crate::{CameraControlUpdateEvent, CameraController, CameraFrustum, CameraMarker};

    /// `enableCollisionDetection` reaches the camera controller, and an
    /// update that leaves it out keeps it.
    #[test]
    fn camera_control_update_sets_collision_detection() {
        let mut app = App::new();
        app.add_message::<CameraControlUpdateEvent>()
            .add_systems(Update, handle_camera_control_update);
        let camera = app
            .world_mut()
            .spawn((CameraMarker, CameraController::default()))
            .id();
        let mut update = |enable_collision_detection: Option<bool>| {
            app.world_mut().write_message(CameraControlUpdateEvent {
                enable_collision_detection,
                ..Default::default()
            });
            app.update();
            app.world()
                .get::<CameraController>(camera)
                .unwrap()
                .enable_collision_detection
        };

        assert!(!update(Some(false)));
        assert!(!update(None));
        assert!(update(Some(true)));
    }

    #[test]
    fn it_should_widen_the_frustum_planes_on_a_resize() {
        let mut app = App::new();
        app.init_resource::<EventStore>()
            .add_message::<WindowResizeEvent>()
            .add_systems(Update, handle_resize);
        let transform = Transform::from_xyz(0., 0., -10.).looking_at(Vec3::ZERO, Vec3::Y);
        let camera = app
            .world_mut()
            .spawn((
                CameraMarker,
                transform,
                CameraFrustum::new(&transform, 0.1, 1000., 1., 1.),
            ))
            .id();

        app.world_mut().write_message(WindowResizeEvent {
            width: 2.,
            height: 1.,
            pixel_ratio: 1.,
        });
        app.update();

        let frustum = app.world().get::<CameraFrustum>(camera).unwrap();
        let expected = CameraFrustum::new(&transform, 0.1, 1000., 1., 2.);
        assert_eq!(frustum.planes, expected.planes);
    }
}
