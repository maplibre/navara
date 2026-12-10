/// Without terrain, the zoom draped lines are baked at is the camera's
/// zoom, for the camera poses a frontend sets, through the systems the
/// app runs: views near the poles, across the antimeridian, just below and
/// above the horizon (where both are `None`) and from space.
#[test]
fn without_terrain_the_surface_zoom_is_the_camera_zoom() {
    let mut app = crate::App::new();
    app.resize(1280., 720., 1.);
    app.update(0.);
    let mut met = 0;
    let mut missed = 0;
    for (lng, lat, height, heading, pitch) in [
        (138.6, 34.85, 20., 0., -90.),
        (138.6, 34.85, 5000., 200., -25.),
        (139.7, 35.7, 900., 64., -36.),
        (0., 60., 2_000_000., 30., -60.),
        (0., 89.99, 3000., 0., -30.),
        (45., -89.99, 3000., 180., -10.),
        (179.99, 10., 8000., 90., -20.),
        (-179.99, -10., 8000., 270., -20.),
        // The horizon dips about 2.27 degrees from 5,000 m.
        (138.6, 34.85, 5000., 200., -2.4),
        (138.6, 34.85, 5000., 200., -2.2),
        (138.6, 34.85, 5000., 200., 10.),
        (138.6, 34.85, 20_000_000., 30., -90.),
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
        assert_eq!(
            app.get_surface_zoom_level(Some(512.)),
            zoom,
            "{lng}, {lat}, {height} m, heading {heading}, pitch {pitch}"
        );
        if zoom.is_some() {
            met += 1;
        } else {
            missed += 1;
        }
    }
    assert_eq!((met, missed), (10, 2));
}
