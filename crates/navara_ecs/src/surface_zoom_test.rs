/// Without terrain, the zoom draped lines are baked at is the camera's
/// zoom, for the camera poses a frontend sets, through the systems the
/// app runs.
#[test]
fn without_terrain_the_surface_zoom_is_the_camera_zoom() {
    let mut app = crate::App::new();
    app.resize(1280., 720., 1.);
    app.update(0.);
    for (lng, lat, height, heading, pitch) in [
        (138.6, 34.85, 20., 0., -90.),
        (138.6, 34.85, 5000., 200., -25.),
        (139.7, 35.7, 900., 64., -36.),
        (0., 60., 2_000_000., 30., -60.),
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
        assert!(zoom.is_some(), "{lng}, {lat}, {height} m");
        assert_eq!(app.get_surface_zoom_level(Some(512.)), zoom);
    }
}
