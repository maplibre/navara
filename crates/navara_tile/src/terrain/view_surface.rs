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
use std::f64::consts::TAU;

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
    read_extent: Option<ReadBounds>,
    /// The terrain tiles the measurement read.
    read_tiles: Vec<TileHandle>,
}

/// Growth of the distance between two samples of the march along the view
/// ray, from where the ray enters the highest ground the terrain can draw.
const MARCH_STEP: FloatType = 1.25;
/// Halvings of the step the ray crossed the ground in, leaving 1/32 of it:
/// far finer than the half zoom level draped lines are baked in steps of.
const BISECTIONS: usize = 5;
/// Most terrain tiles whose heights one measurement reads, which decodes them
/// into the tile's height cache the first time.
const MAX_HEIGHT_READ_TILES: usize = 4;
/// How far (meters) the march reaches above the highest and below the lowest
/// ground the terrain can draw, so that it has room to step where the two
/// coincide (an exaggeration of scale 0 draws all ground at one height).
const SHELL_MARGIN: FloatType = 1.;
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
/// within the tile's height range; above or below it, the range answers. It
/// reads the heights of [`MAX_HEIGHT_READ_TILES`] tiles at most; past them,
/// a ray within a tile's height range counts as meeting the ground there.
///
/// Ground narrower than a step, about a quarter of its distance from the
/// camera, can lie between two samples: the march then measures to the ground
/// behind it (a 1.6 km wide ridge 12 km away is measured as the floor 24 km
/// away, one zoom level off).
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
                .any(|landed| read.overlaps(&landed))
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
        height_tiles: Vec::new(),
    };
    let hit = view_surface_hit(camera, &mut ground);
    *surface = ViewSurface {
        hit,
        measured: Some(pose),
        read_extent: ReadBounds::of(&ground.points),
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
    let highest = ground.exaggeration.max_surface_height().max(sea_level) + SHELL_MARGIN;
    let lowest = ground.exaggeration.min_surface_height().min(sea_level) - SHELL_MARGIN;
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

/// Bounds (radians) of the points a measurement read the ground at, their
/// longitudes unwrapped around the first point, so that points on both sides
/// of the antimeridian stay together (the bounds may then reach past ±π).
#[derive(Clone, Copy, Debug)]
struct ReadBounds {
    west: FloatType,
    south: FloatType,
    east: FloatType,
    north: FloatType,
}

impl ReadBounds {
    fn of(points: &[LngLat<FloatType, Radians>]) -> Option<Self> {
        let first = points.first()?.lng.val();
        let mut bounds = Self {
            west: FloatType::INFINITY,
            south: FloatType::INFINITY,
            east: FloatType::NEG_INFINITY,
            north: FloatType::NEG_INFINITY,
        };
        for point in points {
            let lng = point.lng.val();
            let lng = lng - TAU * ((lng - first) / TAU).round();
            let lat = point.lat.val();
            bounds.west = bounds.west.min(lng);
            bounds.east = bounds.east.max(lng);
            bounds.south = bounds.south.min(lat);
            bounds.north = bounds.north.max(lat);
        }
        Some(bounds)
    }

    /// Whether `extent` (within ±π) overlaps these bounds, edges included.
    fn overlaps(&self, extent: &Extent<FloatType, Radians>) -> bool {
        let overlaps_latitudes =
            extent.south.val() <= self.north && extent.north.val() >= self.south;
        overlaps_latitudes
            && [-TAU, 0., TAU].iter().any(|shift| {
                extent.west.val() + shift <= self.east && extent.east.val() + shift >= self.west
            })
    }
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
    /// The tiles whose heights were read.
    height_tiles: Vec<TileHandle>,
}

impl DrawnGround<'_, '_, '_, '_> {
    /// The terrain tile drawn at `point`, with the lowest and highest ground
    /// in it; `None` where the surface there is flat at sea level: no terrain
    /// tile with its own mesh covers it, or the one that does has no terrain
    /// data (the globe without a terrain layer).
    fn tile_at(
        &mut self,
        point: &LngLat<FloatType, Radians>,
    ) -> Option<(TileHandle, FloatType, FloatType)> {
        self.points.push(*point);
        let handle = terrain_tile_with_mesh_at(self.qt, point)?;
        let data = self.qt.qt.get(handle)?.terrain_data.as_ref()?;
        let range = data.current_min_height().zip(data.current_max_height());
        if !self.tiles.contains(&handle) {
            self.tiles.push(handle);
        }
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
        if !self.height_tiles.contains(&handle) {
            self.height_tiles.push(handle);
        }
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
    /// the tile there only where `position` lies within its height range, and
    /// only while fewer than [`MAX_HEIGHT_READ_TILES`] tiles were read; past
    /// them, the ground counts as above.
    fn is_above(&mut self, position: Vec3) -> bool {
        let lle = CRS::Geocentric.to_lle(WGS84_64, position, 0.);
        let point = LngLat::new(lle.lat.val(), lle.lng.val());
        let height = lle.height.val();
        match self.tile_at(&point) {
            None => self.sea_level() > height,
            Some((_, _, highest)) if height >= highest => false,
            Some((_, lowest, _)) if height < lowest => true,
            Some((handle, ..))
                if !self.height_tiles.contains(&handle)
                    && self.height_tiles.len() >= MAX_HEIGHT_READ_TILES =>
            {
                true
            }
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

    /// A test ground: its height (unexaggerated) by longitude in degrees, and
    /// its range.
    type Ground = (fn(FloatType) -> FloatType, (FloatType, FloatType));

    /// What a fresh measurement reads.
    type MeasurementParams<'w, 's> = (
        ResMut<'w, TerrainTileQuadtree>,
        ResMut<'w, BufferStore>,
        TileTerrainDataRequesterQuery<'w, 's, 'static>,
        Res<'w, TerrainExaggeration>,
        Query<'w, 's, &'static Transform, With<CameraMarker>>,
    );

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
    fn camera(
        lng: FloatType,
        height: FloatType,
        heading: FloatType,
        pitch: FloatType,
    ) -> Transform {
        camera_at(lng, LAT, height, heading, pitch)
    }

    /// A camera at `lng`, `lat` and `height`, looking as [`camera`] does.
    fn camera_at(
        lng: FloatType,
        lat: FloatType,
        height: FloatType,
        heading: FloatType,
        pitch: FloatType,
    ) -> Transform {
        let position = CRS::Geographic.to_vec3(WGS84_64, Vec3::new(lng, lat, height), 0.);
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
        terrain: Option<Ground>,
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
        assert_near(distance(&mut app), 1600., 1e-2);

        let (mut app, _) = surface_app(
            camera(138.6, 20., 200., -25.),
            Some((floor, (FLOOR, FLOOR))),
        );
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 1e-2);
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
            let (mut app, _) = surface_app(
                camera(138.2, -2000., 0., pitch),
                Some((trough, (-3600., -3600.))),
            );
            match expected {
                Some(expected) => assert_near(distance(&mut app), expected, 1e-2),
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
    /// ray, and a view ray past the horizon meets nothing. The globe without a
    /// terrain layer draws tiles with a flat mesh and no terrain data; they
    /// count as the ellipsoid too. The poses include views near the poles,
    /// across the antimeridian, just above and below the horizon, and from
    /// space.
    #[test]
    fn without_terrain_the_surface_is_the_ellipsoid() {
        let poses = [
            (138.6, LAT, 20., 0., -90.),
            (138.6, LAT, 5000., 200., -25.),
            // The horizon dips about 2.27 degrees from 5,000 m.
            (138.6, LAT, 5000., 200., -2.2),
            (138.6, LAT, 5000., 200., -2.4),
            (138.6, LAT, 5000., 200., 0.),
            (138.6, LAT, 5000., 200., 10.),
            (0., 89.99, 3000., 0., -30.),
            (45., -89.99, 3000., 180., -10.),
            (179.99, 10., 8000., 90., -20.),
            (-179.99, -10., 8000., 270., -20.),
            // The horizon dips about 19.8 degrees from 400 km.
            (138.6, LAT, 400_000., 0., -19.9),
            (138.6, LAT, 400_000., 0., -25.),
            (138.6, LAT, 20_000_000., 30., -90.),
        ];
        for flat_tiles in [false, true] {
            for (lng, lat, height, heading, pitch) in poses {
                let transform = camera_at(lng, lat, height, heading, pitch);
                let (mut app, _) = surface_app(transform, None);
                if flat_tiles {
                    let handle = root_handle(&app);
                    app.world_mut()
                        .resource_mut::<TerrainTileQuadtree>()
                        .qt
                        .get_mut(handle)
                        .unwrap()
                        .cached_mesh_handle = Some(flat_mesh());
                }
                app.update();
                let expected = calc_camera_target_and_distance(&transform, WGS84_64).map(
                    |(point, distance)| {
                        (
                            distance,
                            CRS::Geocentric.to_lle(WGS84_64, point, 0.).lat.val(),
                        )
                    },
                );
                assert_eq!(
                    surface(&mut app),
                    expected,
                    "{lng}, {lat}, {height} m, heading {heading}, pitch {pitch}, flat tiles {flat_tiles}"
                );
            }
        }
    }

    /// The mesh of a tile drawn flat, without heights.
    fn flat_mesh() -> CachedMeshHandle {
        CachedMeshHandle {
            vertices: 0,
            indices: 0,
            uvs: 0,
            heights: None,
            normals: None,
            watermask: None,
        }
    }

    /// An exaggeration of scale 0 draws all ground at its relative height:
    /// the distance is to that height.
    #[test]
    fn with_scale_0_the_distance_is_to_the_flat_ground() {
        let (mut app, _) = surface_app(
            camera(138.6, 20., 200., -25.),
            Some((floor, (FLOOR, FLOOR))),
        );
        *app.world_mut().resource_mut::<TerrainExaggeration>() =
            TerrainExaggeration::new(0., -500.);
        assert_near(distance(&mut app), 520. / 25_f64.to_radians().sin(), 1e-2);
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
        assert_near(distance(&mut app), 1650. / 25_f64.to_radians().sin(), 1e-2);
    }

    /// Ocean floor 4,000 m below the ellipsoid with a ridge 1.6 km wide and
    /// 2,000 m high, 10.6 to 12.2 km west of lng 138.6.
    fn ridge(lng: FloatType) -> FloatType {
        let west = (138.6 - lng) * 111_320. * LAT.to_radians().cos();
        if (10_600.0..12_200.0).contains(&west) {
            2000.
        } else {
            -4000.
        }
    }

    /// Known limit: ground narrower than a step of the march can lie between
    /// two samples and is stepped over. From 8,000 m looking west at a pitch
    /// of -30 degrees, the view ray meets the ridge face about 12.2 km away,
    /// and the march measures the floor behind it, 24 km away, one zoom level
    /// off. This pins the current result; a march that finds the ridge
    /// changes it.
    #[test]
    fn known_limit_ground_narrower_than_a_step_is_stepped_over() {
        let (mut app, _) = surface_app(
            camera(138.6, 8000., 270., -30.),
            Some((ridge, (-4000., 2000.))),
        );
        assert_near(
            distance(&mut app),
            12_000. / 30_f64.to_radians().sin(),
            1e-2,
        );
    }

    /// Where the view ray stays above or below a tile's height range, the
    /// range answers: over level ground no tile's heights are read.
    #[test]
    fn over_level_ground_no_heights_are_read() {
        let (mut app, reads) = surface_app(
            camera(138.6, 20., 200., -25.),
            Some((floor, (FLOOR, FLOOR))),
        );
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 1e-2);
        assert_eq!(reads.load(Ordering::Relaxed), 0);
    }

    fn flat_ground(_: FloatType) -> FloatType {
        0.
    }

    /// The WebMercator tile `(x, y)` at level `z` that holds `lng`, `lat`
    /// (degrees).
    fn tile_coords(lng: FloatType, lat: FloatType, z: usize) -> (usize, usize) {
        let n = (1usize << z) as FloatType;
        let x = (lng + 180.) / 360. * n;
        let y = (1. - lat.to_radians().tan().asinh() / std::f64::consts::PI) / 2. * n;
        (x as usize, y as usize)
    }

    /// Adds the tile at `coords` (and its ancestors), drawn with a mesh of
    /// the ground `height` in `range`. Returns its handle and height reads.
    fn add_tile(
        app: &mut App,
        coords: (usize, usize, usize),
        height: fn(FloatType) -> FloatType,
        range: (FloatType, FloatType),
    ) -> (TileHandle, Arc<AtomicUsize>) {
        let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
        let handle = qt
            .qt
            .initialize_leaf(coords, &|(x, y, z)| {
                TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
            })
            .unwrap();
        link_to_parents(&mut qt, coords);
        let tile = qt.qt.get_mut(handle).unwrap();
        let reads = Arc::new(AtomicUsize::new(0));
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
        (handle, reads)
    }

    fn land(app: &mut App, handle: TileHandle) {
        app.world_mut().spawn(TileMeshMarker {
            handle,
            ready_parent_tile_handle: None,
        });
    }

    /// A tile landing across the points the measurement read measures again,
    /// though none of its corners lies among them: looking north, the points
    /// lie on one meridian, from the camera to about 3.5 km north, and the
    /// tile spans that meridian about 2 km north.
    #[test]
    fn a_tile_landing_across_the_read_points_measures_again() {
        let (mut app, _) = surface_app(camera(138.6, 20., 0., -25.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 1e-2);
        // Its range reaches the ray over it, so a measurement reads it.
        let (x, y) = tile_coords(138.6, LAT + 2000. / 111_000., 15);
        let (handle, reads) = add_tile(&mut app, (x, y, 15), floor, (FLOOR, 0.));
        land(&mut app, handle);
        app.update();
        assert!(reads.load(Ordering::Relaxed) > 0);
    }

    /// Points read across the antimeridian stay together: a tile landing on
    /// the far side of the globe does not measure again, one landing across
    /// the antimeridian among the points does.
    #[test]
    fn across_the_antimeridian_only_a_tile_among_the_read_points_measures_again() {
        // Looking east from just west of the antimeridian; the ground there
        // lies within its range, so each measurement reads heights.
        let (mut app, reads) = surface_app(
            camera(179.99, 20., 90., -25.),
            Some((floor, (FLOOR - 100., FLOOR + 100.))),
        );
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 1e-2);
        let first = reads.load(Ordering::Relaxed);
        assert!(first > 0);

        let (x, y) = tile_coords(0., LAT, 14);
        let (far, _) = add_tile(&mut app, (x, y, 14), floor, (FLOOR - 100., FLOOR + 100.));
        land(&mut app, far);
        app.update();
        assert_eq!(reads.load(Ordering::Relaxed), first);

        // The crossing lies about 3.4 km east, across the antimeridian.
        let lng = -180. + 3400. / (111_320. * LAT.to_radians().cos()) - 0.01;
        let (x, y) = tile_coords(lng, LAT, 14);
        let (near, near_reads) =
            add_tile(&mut app, (x, y, 14), floor, (FLOOR - 100., FLOOR + 100.));
        land(&mut app, near);
        app.update();
        assert!(reads.load(Ordering::Relaxed) + near_reads.load(Ordering::Relaxed) > first);
    }

    /// Creates the ancestors of the tile at `coords` and lists each tile
    /// among its parent's children, as the traversal does, so that a descent
    /// from the root reaches it.
    fn link_to_parents(qt: &mut TerrainTileQuadtree, (mut x, mut y, mut z): (usize, usize, usize)) {
        while z > 0 {
            let child = qt.qt.leaf((x, y, z)).unwrap().handle();
            (x, y, z) = (x >> 1, y >> 1, z - 1);
            let parent = match qt.qt.leaf((x, y, z)) {
                Some(leaf) => leaf.handle(),
                None => qt
                    .qt
                    .initialize_leaf((x, y, z), &|(x, y, z)| {
                        TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                    })
                    .unwrap(),
            };
            let children = &mut qt.qt.get_mut(parent).unwrap().children;
            if !children.contains(&child) {
                children.push(child);
            }
        }
    }

    /// Where the view ray runs within the height range of many tiles, the
    /// heights of [`MAX_HEIGHT_READ_TILES`] of them at most are read.
    #[test]
    fn a_measurement_reads_the_heights_of_a_few_tiles_at_most() {
        // Looking east at a grazing pitch over level-14 tiles whose height
        // range reaches above the camera, so that every sample lies within
        // a tile's range; the ray meets the ground about 57 km away, a few
        // dozen tiles on.
        const Z: usize = 14;
        let (mut app, _) = surface_app(camera(138.6, 3000., 90., -3.), None);
        let (x0, y) = tile_coords(138.6, LAT, Z);
        let (x1, _) = tile_coords(139.4, LAT, Z);
        let mut reads = Vec::new();
        for x in x0..=x1 {
            for y in y - 1..=y + 1 {
                reads.push(add_tile(&mut app, (x, y, Z), flat_ground, (0., 5000.)).1);
            }
        }
        assert!(distance(&mut app).is_some());
        let read = reads
            .iter()
            .filter(|count| count.load(Ordering::Relaxed) > 0)
            .count();
        assert!(
            (1..=MAX_HEIGHT_READ_TILES).contains(&read),
            "{read} tiles read"
        );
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
        assert_near(distance(&mut app), 1750. / 25_f64.to_radians().sin(), 1e-2);
        assert!(reads.load(Ordering::Relaxed) > first);
    }

    /// A changed exaggeration moves the drawn floor, and the surface with it.
    #[test]
    fn a_changed_exaggeration_measures_again() {
        let (mut app, _) = surface_app(camera(138.6, 20., 0., -90.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600., 1e-2);
        *app.world_mut().resource_mut::<TerrainExaggeration>() = TerrainExaggeration::new(2., 0.);
        assert_near(distance(&mut app), 3180., 1e-2);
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
        assert_near(distance(&mut app), 1600., 1e-2);

        set_root_terrain(&mut app, trough, -3600.);
        assert_near(distance(&mut app), 1600., 1e-2);

        let handle = root_handle(&app);
        app.world_mut().spawn(TileMeshMarker {
            handle,
            ready_parent_tile_handle: None,
        });
        assert_near(distance(&mut app), 3620., 1e-2);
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
        assert_near(distance(&mut app), 1600., 1e-2);

        app.world_mut()
            .resource_mut::<TerrainTileQuadtree>()
            .qt
            .get_mut(handle)
            .unwrap()
            .cached_mesh_handle = None;
        app.world_mut().despawn(mesh);
        assert_near(distance(&mut app), 20., 1e-6);
    }

    /// A fresh measurement of the world as it stands: the camera, the
    /// exaggeration and the tiles.
    fn fresh_measurement(app: &mut App) -> Option<SurfaceHit> {
        let mut state: bevy_ecs::system::SystemState<MeasurementParams> =
            bevy_ecs::system::SystemState::new(app.world_mut());
        let (mut qt, mut buf, requesters, exaggeration, cameras) =
            state.get_mut(app.world_mut()).unwrap();
        let camera = *cameras.single().unwrap();
        let mut ground = DrawnGround {
            qt: &mut qt,
            buf: &mut buf,
            requesters: &requesters,
            exaggeration: *exaggeration,
            points: Vec::new(),
            tiles: Vec::new(),
            height_tiles: Vec::new(),
        };
        view_surface_hit(&camera, &mut ground)
    }

    fn deep(_: FloatType) -> FloatType {
        -2500.
    }

    fn high(_: FloatType) -> FloatType {
        300.
    }

    /// Keeping the last measurement changes nothing: after any sequence of
    /// camera moves, tiles landing over the view or elsewhere, tiles losing
    /// their mesh, exaggeration changes and frames where nothing happens,
    /// the kept surface equals a fresh measurement. Fixed seed, 300 steps.
    #[test]
    fn the_kept_measurement_equals_a_fresh_one() {
        let mut seed: u64 = 0x5eed_1234_abcd_0001;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (seed >> 11) as FloatType / (1u64 << 53) as FloatType
        };
        let (mut app, _) =
            surface_app(camera(138.6, 200., 0., -30.), Some((cliff, (-1500., 100.))));
        let grounds: [Ground; 3] = [
            (floor, (FLOOR, 0.)),
            (deep, (-2500., -2500.)),
            (high, (0., 300.)),
        ];
        let mut landed: Vec<(TileHandle, Entity)> = Vec::new();
        for step in 0..300 {
            match (next() * 5.) as usize {
                0 => move_camera(
                    &mut app,
                    camera(
                        138.55 + 0.1 * next(),
                        20. + 5000. * next(),
                        360. * next(),
                        -90. + 85. * next(),
                    ),
                ),
                1 => {
                    let lng = 138.55 + 0.1 * next();
                    let lat = LAT - 0.03 + 0.06 * next();
                    let z = 12 + (next() * 4.) as usize;
                    let (x, y) = tile_coords(lng, lat, z);
                    let (height, range) = grounds[(next() * 3.) as usize];
                    let (handle, _) = add_tile(&mut app, (x, y, z), height, range);
                    let marker = app
                        .world_mut()
                        .spawn(TileMeshMarker {
                            handle,
                            ready_parent_tile_handle: None,
                        })
                        .id();
                    landed.push((handle, marker));
                }
                2 if !landed.is_empty() => {
                    let (handle, marker) =
                        landed.swap_remove((next() * landed.len() as FloatType) as usize);
                    app.world_mut()
                        .resource_mut::<TerrainTileQuadtree>()
                        .qt
                        .get_mut(handle)
                        .unwrap()
                        .cached_mesh_handle = None;
                    app.world_mut().despawn(marker);
                }
                3 => {
                    *app.world_mut().resource_mut::<TerrainExaggeration>() =
                        TerrainExaggeration::new(0.5 + 2.5 * next(), -1000. + 2000. * next());
                }
                _ => {}
            }
            app.update();
            let kept = app.world().resource::<ViewSurface>().hit;
            assert_eq!(kept, fresh_measurement(&mut app), "step {step}");
        }
    }
}
