use bevy_ecs::prelude::*;
use navara_buffer_store::BufferStore;
use navara_camera::CameraMarker;
use navara_core::{CRS, Extent, LngLat, Radians, Ray, WGS84_64, ray_ellipsoid};
use navara_event_store::EventStore;
use navara_math::{FloatType, Transform, Vec3};
use navara_tile_component::{
    TerrainExaggeration, TerrainTileQuadtree, TileHandle, TileMeshMarker,
    TileTerrainDataRequesterQuery, compute_terrain_height_by_tile_handle,
    terrain_tile_with_mesh_at,
};

use super::system::landed_terrain_extents;

/// Where the view ray meets the drawn surface.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SurfaceHit {
    /// Distance (meters) from the camera.
    pub distance: FloatType,
    /// Latitude (radians) of the point the distance is measured to.
    pub latitude: FloatType,
}

/// The drawn surface at the center of the view, measured by
/// [`measure_view_surface`].
#[derive(Resource, Default, Debug)]
pub struct ViewSurface {
    /// `None` where the view ray meets no surface.
    pub hit: Option<SurfaceHit>,
    /// The camera pose and the exaggeration [`Self::hit`] was measured for.
    measured: Option<(Transform, TerrainExaggeration)>,
    /// Bounds of the points the measurement read the ground at.
    read_extent: Option<Extent<FloatType, Radians>>,
    /// The terrain tiles the measurement read.
    read_tiles: Vec<TileHandle>,
}

/// Growth of the distance between two samples of the march along the view
/// ray, from where the ray enters the highest ground the terrain can draw.
const MARCH_STEP: FloatType = 1.25;
/// Halvings of the step the ray crossed the ground in.
const BISECTIONS: usize = 10;
/// The nearest the first sample lies past where the march starts (meters).
const FIRST_SAMPLE: FloatType = 1.;

/// Measures [`ViewSurface`]: where the view ray of the camera first meets the
/// drawn surface, as the loaded terrain draws it (exaggerated), and the
/// ellipsoid, at the drawn sea level, where no terrain tile has its own mesh.
///
/// From below the drawn ground under it, the camera is its depth from that
/// ground, whichever way it looks. Otherwise the march samples the view ray
/// at distances growing by [`MARCH_STEP`], from where it enters the highest
/// ground the terrain can draw to where it falls below the lowest, and halves
/// the step it crossed the ground in [`BISECTIONS`] times. A sample reads a
/// tile's heights (decoding them into its cache) only where the ray lies
/// within the tile's height range; above or below it, the range answers.
///
/// It measures again only when the camera moved, the exaggeration changed, a
/// terrain tile landed over a point the last measurement read, or a tile it
/// read lost its mesh, so a still view costs no height read. Filling a tile's
/// height cache changes nothing drawn, so neither the quadtree nor the buffer
/// store is marked changed.
#[allow(clippy::too_many_arguments)]
pub fn measure_view_surface(
    mut surface: ResMut<ViewSurface>,
    mut qt: ResMut<TerrainTileQuadtree>,
    mut buf: ResMut<BufferStore>,
    requesters: TileTerrainDataRequesterQuery,
    exaggeration: Res<TerrainExaggeration>,
    events: Res<EventStore>,
    added_meshes: Query<&TileMeshMarker, Added<TileMeshMarker>>,
    meshes: Query<&TileMeshMarker>,
    mut removed_meshes: RemovedComponents<TileMeshMarker>,
    cameras: Query<&Transform, With<CameraMarker>>,
) {
    let Some(camera) = cameras.iter().next() else {
        return;
    };
    let pose = (*camera, *exaggeration);
    let removed = removed_meshes.read().count() > 0;
    let stale = surface.measured != Some(pose)
        || surface.read_extent.is_some_and(|read| {
            landed_terrain_extents(&qt, &events, &added_meshes, &meshes)
                .any(|landed| landed.intersects(read))
        })
        || (removed
            && surface.read_tiles.iter().any(|&handle| {
                !qt.qt
                    .get(handle)
                    .is_some_and(|tile| tile.cached_mesh_handle.is_some() && !tile.upsampled)
            }));
    if !stale {
        return;
    }

    let mut ground = DrawnGround {
        qt: qt.bypass_change_detection(),
        buf: buf.bypass_change_detection(),
        requesters: &requesters,
        exaggeration: *exaggeration,
        points: Vec::new(),
        tiles: Vec::new(),
    };
    let hit = view_surface_hit(camera, &mut ground);
    *surface = ViewSurface {
        hit,
        measured: Some(pose),
        read_extent: (!ground.points.is_empty()).then(|| Extent::from_points(&ground.points)),
        read_tiles: ground.tiles,
    };
}

/// Where the view ray of `camera` first meets the drawn ground (see
/// [`measure_view_surface`]).
fn view_surface_hit(camera: &Transform, ground: &mut DrawnGround) -> Option<SurfaceHit> {
    let ray = Ray {
        origin: camera.transform_point(Vec3::ZERO),
        direction: camera.forward().try_normalize()?,
    };
    let camera_lle = CRS::Geocentric.to_lle(WGS84_64, ray.origin, 0.);
    let height = camera_lle.height.val();
    let nadir = LngLat::new(camera_lle.lat.val(), camera_lle.lng.val());

    // How far below the camera the ground under it lies, at least.
    let clearance = match ground.tile_at(&nadir) {
        Some((_, _, highest)) if height >= highest => height - highest,
        _ => {
            let below = ground.height_at(&nadir);
            if below > height {
                return Some(SurfaceHit {
                    distance: below - height,
                    latitude: camera_lle.lat.val(),
                });
            }
            height - below
        }
    };

    let sea_level = ground.sea_level();
    let highest = ground.exaggeration.max_surface_height().max(sea_level);
    let lowest = ground.exaggeration.min_surface_height().min(sea_level);
    let top = ray_ellipsoid(&ray, WGS84_64.offset(highest));
    if !top.end.is_finite() {
        // The ray passes above the highest ground.
        return None;
    }
    let bottom = ray_ellipsoid(&ray, WGS84_64.offset(lowest));
    let start = top.start;
    let end = if bottom.start > 0. && bottom.start.is_finite() {
        bottom.start
    } else {
        top.end
    };

    // The ray lies above the ground at `near` and below it at `far`.
    let mut near = start;
    let mut step = (clearance - (height - highest).max(0.)).max(FIRST_SAMPLE);
    let mut far;
    loop {
        far = (start + step).min(end);
        if ground.is_above(ray.get_point(far)) {
            break;
        }
        if far >= end {
            // Nothing drawn was met. Without terrain along the ray, that is
            // the ellipsoid's answer as well, unless the steps passed over
            // where the ray dips under it.
            return if ground.tiles.is_empty() {
                sea_level_hit(&ray, sea_level, 0., FloatType::INFINITY)
            } else {
                None
            };
        }
        near = far;
        step *= MARCH_STEP;
    }
    for _ in 0..BISECTIONS {
        let mid = 0.5 * (near + far);
        if ground.is_above(ray.get_point(mid)) {
            far = mid;
        } else {
            near = mid;
        }
    }

    let crossing = ray.get_point(far);
    let crossing = CRS::Geocentric.to_lle(WGS84_64, crossing, 0.);
    if ground
        .tile_at(&LngLat::new(crossing.lat.val(), crossing.lng.val()))
        .is_none()
    {
        // Where no terrain tile is drawn, the drawn surface is the ellipsoid
        // at sea level, which the ray meets in the step it crossed.
        return sea_level_hit(&ray, sea_level, near, far);
    }
    Some(SurfaceHit {
        distance: far,
        latitude: crossing.lat.val(),
    })
}

/// Where `ray` meets the ellipsoid moved to `sea_level`, clamped to
/// `[near, far]`; `None` when it does not meet it ahead.
fn sea_level_hit(
    ray: &Ray,
    sea_level: FloatType,
    near: FloatType,
    far: FloatType,
) -> Option<SurfaceHit> {
    let hit = ray_ellipsoid(ray, WGS84_64.offset(sea_level));
    let distance = if hit.start > 0. { hit.start } else { hit.end };
    if !distance.is_finite() || distance <= 0. {
        return None;
    }
    let distance = distance.clamp(near, far);
    Some(SurfaceHit {
        distance,
        latitude: CRS::Geocentric
            .to_lle(WGS84_64, ray.get_point(distance), 0.)
            .lat
            .val(),
    })
}

/// The drawn ground as the march reads it, recording the points and tiles it
/// read.
struct DrawnGround<'a, 'w, 's, 'q> {
    qt: &'a mut TerrainTileQuadtree,
    buf: &'a mut BufferStore,
    requesters: &'a TileTerrainDataRequesterQuery<'w, 's, 'q>,
    exaggeration: TerrainExaggeration,
    points: Vec<LngLat<FloatType, Radians>>,
    tiles: Vec<TileHandle>,
}

impl DrawnGround<'_, '_, '_, '_> {
    /// The terrain tile drawn at `point`, with the lowest and highest ground
    /// in it; `None` where no terrain tile with its own mesh covers it.
    fn tile_at(
        &mut self,
        point: &LngLat<FloatType, Radians>,
    ) -> Option<(TileHandle, FloatType, FloatType)> {
        self.points.push(*point);
        let handle = terrain_tile_with_mesh_at(self.qt, point)?;
        if !self.tiles.contains(&handle) {
            self.tiles.push(handle);
        }
        let range = self.qt.qt.get(handle)?.terrain_data.as_ref().and_then(|data| {
            Some((data.current_min_height()?, data.current_max_height()?))
        });
        let (lowest, highest) = range.map_or(
            (FloatType::NEG_INFINITY, FloatType::INFINITY),
            |(min, max)| (self.exaggeration.apply(min), self.exaggeration.apply(max)),
        );
        Some((handle, lowest, highest))
    }

    /// Height of the drawn ground at `point`, read from its tile's heights.
    fn height_at(&mut self, point: &LngLat<FloatType, Radians>) -> FloatType {
        match self.tile_at(point) {
            Some((handle, ..)) => self.height_in(handle, point),
            None => self.sea_level(),
        }
    }

    fn height_in(&mut self, handle: TileHandle, point: &LngLat<FloatType, Radians>) -> FloatType {
        compute_terrain_height_by_tile_handle(
            self.qt,
            self.buf,
            self.requesters,
            &self.exaggeration,
            handle,
            point,
        )
    }

    /// Whether the drawn ground lies above `position`. Reads the heights of
    /// the tile there only where `position` lies within its height range.
    fn is_above(&mut self, position: Vec3) -> bool {
        let lle = CRS::Geocentric.to_lle(WGS84_64, position, 0.);
        let point = LngLat::new(lle.lat.val(), lle.lng.val());
        let height = lle.height.val();
        match self.tile_at(&point) {
            None => self.sea_level() > height,
            Some((_, _, highest)) if height >= highest => false,
            Some((_, lowest, _)) if height < lowest => true,
            Some((handle, ..)) => self.height_in(handle, &point) > height,
        }
    }

    /// The surface drawn where no terrain tile has its own mesh: the
    /// ellipsoid, at the sea level the exaggeration moves it to.
    fn sea_level(&self) -> FloatType {
        self.exaggeration.apply(0.)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy_app::{App, Update};
    use martini::Martini;
    use navara_camera::calc_camera_target_and_distance;
    use navara_core::{Ellipsoid, TileRegion, TileXYZ, vec3_to_xyz, xyz_to_vec3};
    use navara_geometry::{
        ReturnedConstructedTerrainMesh, UpsamplableTerrainGeometry, UpsampledTerrainGeometry,
    };
    use navara_mesh::CachedMeshHandle;
    use navara_tile_component::{TerrainConstructContext, TerrainData, TerrainTile};
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    /// Terrain data whose ground (unexaggerated) is `height` of the
    /// longitude in degrees, between `range`, counting the height reads.
    #[derive(Debug, Clone)]
    struct ShapedTerrain {
        height: fn(FloatType) -> FloatType,
        range: (FloatType, FloatType),
        reads: Arc<AtomicUsize>,
    }

    impl TerrainData for ShapedTerrain {
        fn upsample(
            &self,
            _: &[TileRegion],
            _: UpsamplableTerrainGeometry,
        ) -> Option<UpsampledTerrainGeometry> {
            None
        }
        fn construct_terrain_mesh(
            &self,
            _: Ellipsoid<FloatType>,
            _: &TerrainConstructContext,
            _: &[u8],
            _: FloatType,
            _: Option<&mut Martini>,
        ) -> ReturnedConstructedTerrainMesh {
            unimplemented!("the test builds no mesh")
        }
        fn data_requester_entity_id(&self) -> Option<Entity> {
            None
        }
        fn set_data_requester_entity_id(&mut self, _: Option<Entity>) {}
        fn compute_height_at_point(
            &mut self,
            _: &Extent<FloatType, Radians>,
            _: &mut BufferStore,
            _: &TileTerrainDataRequesterQuery,
            point: &LngLat<FloatType, Radians>,
        ) -> Option<FloatType> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            Some((self.height)(point.lng.val().to_degrees()))
        }
        fn current_max_height(&self) -> Option<FloatType> {
            Some(self.range.1)
        }
        fn set_current_max_height(&mut self, _: FloatType) {}
        fn current_min_height(&self) -> Option<FloatType> {
            Some(self.range.0)
        }
        fn set_current_min_height(&mut self, _: FloatType) {}
        fn destroy(&mut self, _: &mut BufferStore) {}
        fn box_clone(&self) -> Box<dyn TerrainData> {
            Box::new(self.clone())
        }
    }

    const FLOOR: FloatType = -1580.;

    fn floor(_: FloatType) -> FloatType {
        FLOOR
    }

    fn trough(_: FloatType) -> FloatType {
        -3600.
    }

    /// Longitude (degrees) of the cliff edge of [`cliff`].
    const CLIFF_EDGE: FloatType = 138.6;

    /// Land 100 m high east of [`CLIFF_EDGE`], a floor 1,500 m below the
    /// ellipsoid west of it.
    fn cliff(lng: FloatType) -> FloatType {
        if lng > CLIFF_EDGE { 100. } else { -1500. }
    }

    const LAT: FloatType = 34.85;

    /// A camera at `lng`, [`LAT`] and `height` meters above the ellipsoid,
    /// looking toward `heading` (degrees clockwise from north) at `pitch`
    /// (degrees, negative down).
    fn camera(lng: FloatType, height: FloatType, heading: FloatType, pitch: FloatType) -> Transform {
        let position = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(lng, LAT, height), 0.);
        let up = xyz_to_vec3(WGS84_64.geodetic_surface_normal_from_vec3(vec3_to_xyz(position)))
            .normalize();
        let east = Vec3::Z.cross(up).normalize();
        let north = up.cross(east);
        let (heading, pitch) = (heading.to_radians(), pitch.to_radians());
        let forward =
            (east * heading.sin() + north * heading.cos()) * pitch.cos() + up * pitch.sin();
        let mut transform = Transform::from_translation(position);
        let hint = if pitch.cos() < 1e-6 { north } else { up };
        transform.look_to(forward, hint);
        transform
    }

    /// The tile app with a camera at `transform` and, with `terrain`, the
    /// root tile drawn with a mesh of that ground. Returns the height reads.
    fn surface_app(
        transform: Transform,
        terrain: Option<(fn(FloatType) -> FloatType, (FloatType, FloatType))>,
    ) -> (App, Arc<AtomicUsize>) {
        let mut app = App::new();
        app.init_resource::<EventStore>()
            .init_resource::<BufferStore>()
            .init_resource::<TerrainExaggeration>();
        let mut qt = TerrainTileQuadtree::new_with_linear_qt();
        qt.qt
            .initialize_zero(&|(x, y, z)| TerrainTile::new(TileXYZ { x, y, z }, 0., 0.));
        let reads = Arc::new(AtomicUsize::new(0));
        if let Some((height, range)) = terrain {
            let root = qt.qt.zero().unwrap().handle();
            let tile = qt.qt.get_mut(root).unwrap();
            tile.terrain_data = Some(Box::new(ShapedTerrain {
                height,
                range,
                reads: reads.clone(),
            }));
            tile.cached_mesh_handle = Some(CachedMeshHandle {
                vertices: 0,
                indices: 0,
                uvs: 0,
                heights: Some(0),
                normals: None,
                watermask: None,
            });
        }
        app.insert_resource(qt);
        app.world_mut().spawn((CameraMarker, transform));
        app.init_resource::<ViewSurface>()
            .add_systems(Update, measure_view_surface);
        (app, reads)
    }

    /// Where the view ray meets the drawn surface: its distance and latitude
    /// (radians).
    fn surface(app: &mut App) -> Option<(FloatType, FloatType)> {
        app.world()
            .resource::<ViewSurface>()
            .hit
            .map(|hit| (hit.distance, hit.latitude))
    }

    fn move_camera(app: &mut App, transform: Transform) {
        *app.world_mut()
            .query_filtered::<&mut Transform, With<CameraMarker>>()
            .single_mut(app.world_mut())
            .unwrap() = transform;
    }

    fn distance(app: &mut App) -> Option<FloatType> {
        app.update();
        surface(app).map(|(distance, _)| distance)
    }

    fn assert_near(actual: Option<FloatType>, expected: FloatType, tolerance: FloatType) {
        let actual = actual.expect("a surface");
        assert!(
            (actual - expected).abs() <= tolerance * expected,
            "{actual} is not within {tolerance} of {expected}"
        );
    }

    /// Over a floor 1,580 m below the ellipsoid, a camera 20 m above the
    /// ellipsoid measures to the floor: 1,600 m looking straight down, and
    /// along the view ray at a pitch.
    #[test]
    fn over_a_deep_floor_the_distance_is_to_the_floor() {
        let (mut app, _) = surface_app(camera(138.6, 20., 0., -90.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600., 1e-4);

        let (mut app, _) = surface_app(camera(138.6, 20., 200., -25.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 5e-3);
    }

    /// Below the ellipsoid the view ray meets the drawn floor ahead or
    /// nothing; it never reaches the far side of the globe.
    #[test]
    fn below_the_ellipsoid_the_distance_never_reaches_the_far_side() {
        for (pitch, expected) in [
            (-90., Some(1600.)),
            (-25., Some(1600. / 25_f64.to_radians().sin())),
            (0., None),
            (30., None),
        ] {
            let (mut app, _) =
                surface_app(camera(138.2, -2000., 0., pitch), Some((trough, (-3600., -3600.))));
            match expected {
                Some(expected) => assert_near(distance(&mut app), expected, 5e-3),
                None => assert_eq!(distance(&mut app), None, "pitch {pitch}"),
            }
        }
    }

    /// Below the ellipsoid with no terrain loaded, the camera is its depth
    /// below the ellipsoid from the surface, whichever way it looks.
    #[test]
    fn below_the_ellipsoid_without_terrain_the_distance_is_the_depth() {
        for pitch in [-90., -25., 0., 30.] {
            let (mut app, _) = surface_app(camera(138.2, -2000., 0., pitch), None);
            assert_near(distance(&mut app), 2000., 1e-6);
        }
    }

    /// Without terrain the surface is the ellipsoid: the distance and the
    /// latitude the zoom is measured with are the ellipsoid's along the view
    /// ray, and a view ray past the horizon meets nothing.
    #[test]
    fn without_terrain_the_surface_is_the_ellipsoid() {
        for transform in [
            camera(138.6, 20., 0., -90.),
            camera(138.6, 5000., 200., -25.),
            camera(138.6, 5000., 200., -2.),
            camera(138.6, 5000., 200., 0.),
            camera(138.6, 5000., 200., 10.),
        ] {
            let (mut app, _) = surface_app(transform, None);
            app.update();
            let expected = calc_camera_target_and_distance(&transform, WGS84_64).map(
                |(point, distance)| {
                    (
                        distance,
                        CRS::Geocentric.to_lle(WGS84_64, point, 0.).lat.val(),
                    )
                },
            );
            assert_eq!(surface(&mut app), expected);
        }
    }

    /// From 50 m above a 100 m cliff, looking out over a floor 1,500 m below
    /// the ellipsoid, the distance is to that floor, not to the ground under
    /// the camera.
    #[test]
    fn from_above_a_cliff_the_distance_is_to_the_floor_beyond_it() {
        // 20 m east of the edge, looking west.
        let lng = CLIFF_EDGE + 20. / (111_320. * LAT.to_radians().cos());
        let (mut app, _) =
            surface_app(camera(lng, 150., 270., -25.), Some((cliff, (-1500., 100.))));
        assert_near(distance(&mut app), 1650. / 25_f64.to_radians().sin(), 5e-3);
    }

    /// Where the view ray stays above or below a tile's height range, the
    /// range answers: over level ground no tile's heights are read.
    #[test]
    fn over_level_ground_no_heights_are_read() {
        let (mut app, reads) =
            surface_app(camera(138.6, 20., 200., -25.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 5e-3);
        assert_eq!(reads.load(Ordering::Relaxed), 0);
    }

    fn cliff_camera(height: FloatType) -> Transform {
        camera(
            CLIFF_EDGE + 20. / (111_320. * LAT.to_radians().cos()),
            height,
            270.,
            -25.,
        )
    }

    /// A still camera reads no heights again; a moved one measures again.
    #[test]
    fn only_a_moved_camera_measures_again() {
        let (mut app, reads) = surface_app(cliff_camera(150.), Some((cliff, (-1500., 100.))));
        app.update();
        let first = reads.load(Ordering::Relaxed);
        assert!(first > 0, "the cliff's heights are read");
        app.update();
        app.update();
        assert_eq!(reads.load(Ordering::Relaxed), first);

        move_camera(&mut app, cliff_camera(250.));
        assert_near(distance(&mut app), 1750. / 25_f64.to_radians().sin(), 5e-3);
        assert!(reads.load(Ordering::Relaxed) > first);
    }

    /// A changed exaggeration moves the drawn floor, and the surface with it.
    #[test]
    fn a_changed_exaggeration_measures_again() {
        let (mut app, _) = surface_app(camera(138.6, 20., 0., -90.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600., 5e-4);
        *app.world_mut().resource_mut::<TerrainExaggeration>() = TerrainExaggeration::new(2., 0.);
        assert_near(distance(&mut app), 3180., 5e-4);
    }

    fn set_root_terrain(app: &mut App, height: fn(FloatType) -> FloatType, level: FloatType) {
        let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
        let root = qt.qt.zero().unwrap().handle();
        qt.qt.get_mut(root).unwrap().terrain_data = Some(Box::new(ShapedTerrain {
            height,
            range: (level, level),
            reads: Arc::default(),
        }));
    }

    fn root_handle(app: &App) -> TileHandle {
        app.world()
            .resource::<TerrainTileQuadtree>()
            .qt
            .zero()
            .unwrap()
            .handle()
    }

    /// A terrain tile landing over the points the measurement read measures
    /// again; heights that change without a tile landing are not read.
    #[test]
    fn a_tile_landing_under_the_view_measures_again() {
        let (mut app, _) = surface_app(camera(138.6, 20., 0., -90.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600., 5e-4);

        set_root_terrain(&mut app, trough, -3600.);
        assert_near(distance(&mut app), 1600., 5e-4);

        let handle = root_handle(&app);
        app.world_mut().spawn(TileMeshMarker {
            handle,
            ready_parent_tile_handle: None,
        });
        assert_near(distance(&mut app), 3620., 5e-4);
    }

    /// A tile the measurement read losing its mesh measures again: without
    /// terrain, to the ellipsoid.
    #[test]
    fn a_read_tile_losing_its_mesh_measures_again() {
        let (mut app, _) = surface_app(camera(138.6, 20., 0., -90.), Some((floor, (FLOOR, FLOOR))));
        let handle = root_handle(&app);
        let mesh = app
            .world_mut()
            .spawn(TileMeshMarker {
                handle,
                ready_parent_tile_handle: None,
            })
            .id();
        assert_near(distance(&mut app), 1600., 5e-4);

        app.world_mut()
            .resource_mut::<TerrainTileQuadtree>()
            .qt
            .get_mut(handle)
            .unwrap()
            .cached_mesh_handle = None;
        app.world_mut().despawn(mesh);
        assert_near(distance(&mut app), 20., 1e-6);
    }
}
