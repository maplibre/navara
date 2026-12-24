/// Without terrain, the zoom draped lines are baked at is the camera's
/// zoom, for the camera poses a frontend sets, through the systems the
/// app runs: views near the poles, across the antimeridian, just below and
/// above the horizon (where both are `None`) and from space. A view nearer
/// the horizon than 15 degrees measures no farther than the camera's height
/// over the sine of that angle, to a point of the view ray nearer the camera
/// than the ellipsoid (at another latitude, which near a pole can lower the
/// zoom), so there the distance is that cap.
#[test]
fn without_terrain_the_surface_zoom_is_the_camera_zoom() {
    let mut app = crate::App::new();
    app.resize(1280., 720., 1.);
    app.update(0.);
    let mut met = 0;
    let mut missed = 0;
    for (lng, lat, height, heading, pitch, capped) in [
        (138.6, 34.85, 20., 0., -90., false),
        (138.6, 34.85, 5000., 200., -25., false),
        (139.7, 35.7, 900., 64., -36., false),
        (0., 60., 2_000_000., 30., -60., false),
        (0., 89.99, 3000., 0., -30., false),
        (45., -89.99, 3000., 180., -10., true),
        (179.99, 10., 8000., 90., -20., false),
        (-179.99, -10., 8000., 270., -20., false),
        // The horizon dips about 2.27 degrees from 5,000 m.
        (138.6, 34.85, 5000., 200., -2.4, true),
        (138.6, 34.85, 5000., 200., -2.2, false),
        (138.6, 34.85, 5000., 200., 10., false),
        (138.6, 34.85, 20_000_000., 30., -90., false),
    ] {
        app.change_camera(
            Some(vec![lng, lat, height]),
            Some(pitch),
            Some(heading),
            Some(0.),
            None,
        );
        app.update(16.);
        let zoom = app.get_zoom_level(Some(512.));
        let surface_zoom = app.get_surface_zoom_level(Some(512.));
        let pose = format!("{lng}, {lat}, {height} m, heading {heading}, pitch {pitch}");
        if capped {
            let cap = height / (std::f64::consts::PI / 12.).sin();
            let distance = app.get_camera_target_distance();
            assert!(
                distance.is_some_and(|distance| (distance - cap).abs() <= 1e-6 * cap),
                "{pose}: distance {distance:?}, cap {cap}"
            );
            assert!(surface_zoom.is_some(), "{pose}");
        } else {
            assert_eq!(surface_zoom, zoom, "{pose}");
        }
        if zoom.is_some() {
            met += 1;
        } else {
            missed += 1;
        }
    }
    assert_eq!((met, missed), (10, 2));
}

/// Without terrain the surface a drag holds is sea level, the ellipsoid: the
/// surface zoom stays the camera's zoom through a mouse drag and its
/// inertia, with the camera and tile plugins running together. It is not
/// settled while the drag holds it, and settles in the frame the motion
/// ends, once the camera comes to rest.
#[test]
fn without_terrain_a_drag_keeps_the_surface_zoom_the_camera_zoom() {
    use navara_input::{ButtonState, Input, MouseButton, MouseButtonInput, MouseMoveInput};
    let mut app = crate::App::new();
    app.resize(1280., 720., 1.);
    app.update(0.);
    app.change_camera(
        Some(vec![138.6, 34.85, 5000.]),
        Some(-25.),
        Some(200.),
        Some(0.),
        None,
    );
    let mut now = 16.;
    app.update(now);
    let moving = |app: &mut crate::App| {
        let world = app.app.world_mut();
        world
            .query::<&navara_camera::CameraController>()
            .single(world)
            .unwrap()
            .gesture_moving
    };
    let button = |state| {
        Input::MouseButton(MouseButtonInput {
            button: MouseButton::Left,
            state,
        })
    };
    app.trigger_event(Input::MouseAnchor(MouseMoveInput { x: 0.9, y: 0.5 }));
    app.trigger_event(button(ButtonState::Pressed));
    let mut frames_moving = 0;
    for frame in 0..90 {
        if frame < 20 {
            app.trigger_event(Input::MouseMove(MouseMoveInput {
                x: 0.9 + 0.005 * frame as f32,
                y: 0.5,
            }));
        } else if frame == 20 {
            app.trigger_event(button(ButtonState::Released));
        }
        now += 16.;
        app.update(now);
        frames_moving += usize::from(moving(&mut app));
        assert_eq!(
            app.get_surface_zoom_level(Some(512.)),
            app.get_zoom_level(Some(512.)),
            "frame {frame}"
        );
        assert_eq!(
            app.surface_zoom_settled(),
            !moving(&mut app),
            "frame {frame}"
        );
    }
    assert!(frames_moving > 20, "{frames_moving} frames held");
    assert!(!moving(&mut app), "held after the camera came to rest");
}
